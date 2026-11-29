import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import {
  AGENT_CONTEXT_TYPES,
  AGENT_RUN_EVENT_TYPES,
  AGENT_RUN_STATUSES,
  type AgentContext,
  type AgentContextType,
  type AgentRunEventType,
  type AgentRunStatus,
} from "@/lib/agent-fields"
import { parseAgentContexts } from "@/server/ai/contexts"
import {
  redactAiSecrets,
  redactForAudit,
  redactProviderValues,
  truncateForAudit,
} from "@/server/ai/redact"
import { generateId } from "@/server/db/id"
import {
  agentDraft,
  agentRun,
  agentRunContext,
  agentRunEvent,
  agentRunSkill,
  artifact,
  initiative,
  issue,
  project,
  skill,
  skillVersion,
  team,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import { AppError, NotFoundError, ValidationError } from "@/server/errors"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import type { AppDatabase } from "./types"

const RUN_NOT_FOUND = "errors.agentRun.notFound"
const MAX_PROMPT_LENGTH = 8_000
const MAX_RESULT_LENGTH = 20_000
const MAX_EVENT_LENGTH = 20_000
const MAX_FEEDBACK_NOTE_LENGTH = 2_000

function notFound() {
  return new NotFoundError(RUN_NOT_FOUND)
}

function invalidCursor() {
  return new ValidationError("errors.common.unknown")
}

function encodeCursor(startedAt: Date, id: string) {
  return Buffer.from(`${startedAt.getTime()}:${id}`).toString("base64url")
}

function decodeCursor(value: string) {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8")
    const separator = decoded.indexOf(":")
    const timestamp = Number(decoded.slice(0, separator))
    const id = decoded.slice(separator + 1)
    const startedAt = new Date(timestamp)
    if (
      separator < 1 ||
      !Number.isSafeInteger(timestamp) ||
      !Number.isFinite(startedAt.getTime()) ||
      !id ||
      encodeCursor(startedAt, id) !== value
    ) {
      throw new Error("invalid cursor")
    }
    return { id, startedAt }
  } catch {
    throw invalidCursor()
  }
}

function redactText(value: string, max: number, keys: readonly string[] = []) {
  const redacted = redactForAudit(value)
  const text = redactAiSecrets(
    typeof redacted === "string" ? redacted : "",
    keys,
  )
  return truncateForAudit(text, max)
}

interface RunContextPair {
  id: string | null
  type: AgentContextType
}

function isAgentContextType(value: string): value is AgentContextType {
  return AGENT_CONTEXT_TYPES.some((type) => type === value)
}

function isPersistedAgentContextType(
  value: string,
): value is Exclude<AgentContextType, "none"> {
  return value !== "none" && isAgentContextType(value)
}

// Runs created before agent_run_context existed expose their primary context;
// explicit `none` and malformed legacy pairs expose an empty list.
function legacyRunContexts(
  run: Pick<typeof agentRun.$inferSelect, "contextId" | "contextType">,
): AgentContext[] {
  if (!run.contextId || !isPersistedAgentContextType(run.contextType)) {
    return []
  }
  return [{ id: run.contextId, type: run.contextType }]
}

function toRunContexts(
  run: Pick<typeof agentRun.$inferSelect, "contextId" | "contextType">,
  rows: Array<
    Pick<typeof agentRunContext.$inferSelect, "contextId" | "contextType">
  >,
) {
  const contexts = rows.flatMap((row) =>
    isPersistedAgentContextType(row.contextType)
      ? [{ id: row.contextId, type: row.contextType }]
      : [],
  )
  return contexts.length > 0 ? contexts : legacyRunContexts(run)
}

async function attachRunContexts<
  T extends Pick<
    typeof agentRun.$inferSelect,
    "contextId" | "contextType" | "id"
  >,
>(db: AppDatabase, runs: T[]) {
  if (runs.length === 0) return runs.map((run) => ({ ...run, contexts: [] }))
  const rows = await db
    .select({
      contextId: agentRunContext.contextId,
      contextType: agentRunContext.contextType,
      position: agentRunContext.position,
      runId: agentRunContext.runId,
    })
    .from(agentRunContext)
    .where(
      inArray(
        agentRunContext.runId,
        runs.map((run) => run.id),
      ),
    )
    .orderBy(asc(agentRunContext.position))
  const byRun = new Map<string, typeof rows>()
  for (const row of rows) {
    const existing = byRun.get(row.runId) ?? []
    existing.push(row)
    byRun.set(row.runId, existing)
  }
  return runs.map((run) => ({
    ...run,
    contexts: toRunContexts(run, byRun.get(run.id) ?? []),
  }))
}

async function contextExists(
  db: AppDatabase,
  workspaceId: string,
  contextType: AgentContextType,
  contextId: string | null | undefined,
) {
  if (contextType === "none") return contextId == null
  if (!contextId) return false
  switch (contextType) {
    case "artifact":
      return (
        (
          await db
            .select({ id: artifact.id })
            .from(artifact)
            .where(
              and(
                eq(artifact.id, contextId),
                eq(artifact.workspaceId, workspaceId),
                isNull(artifact.deletedAt),
              ),
            )
            .limit(1)
        ).length > 0
      )
    case "initiative":
      return (
        (
          await db
            .select({ id: initiative.id })
            .from(initiative)
            .where(
              and(
                eq(initiative.id, contextId),
                eq(initiative.workspaceId, workspaceId),
              ),
            )
            .limit(1)
        ).length > 0
      )
    case "issue":
      return (
        (
          await db
            .select({ id: issue.id })
            .from(issue)
            .where(
              and(
                eq(issue.id, contextId),
                eq(issue.workspaceId, workspaceId),
                // A trashed issue is not a valid context for a new run (the
                // refusal it gets is `errors.issue.deleted`, checked before
                // this existence gate in `startAgentRun`).
                isNull(issue.deletedAt),
              ),
            )
            .limit(1)
        ).length > 0
      )
    case "project":
      return (
        (
          await db
            .select({ id: project.id })
            .from(project)
            .where(
              and(
                eq(project.id, contextId),
                and(
                  eq(project.workspaceId, workspaceId),
                  isNull(project.deletedAt),
                ),
              ),
            )
            .limit(1)
        ).length > 0
      )
    default:
      return false
  }
}

export interface StartAgentRunInput {
  contextId?: string | null
  contextType: AgentContextType
  contexts?: AgentContext[]
  maxRunsPerHour?: number
  model: string
  now?: Date
  prompt: string
  provider: string
  skillVersionIds?: string[]
}

export async function startAgentRun(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: StartAgentRunInput,
) {
  const parsedContexts =
    input.contexts === undefined
      ? undefined
      : parseAgentContexts(input.contexts)
  const contextsProvided = parsedContexts !== undefined
  const contextPairs: RunContextPair[] = contextsProvided
    ? parsedContexts.map((context) => ({ id: context.id, type: context.type }))
    : [{ id: input.contextId ?? null, type: input.contextType }]
  if (!contextsProvided && !AGENT_CONTEXT_TYPES.includes(input.contextType)) {
    throw new NotFoundError("errors.agentRun.contextNotFound")
  }

  const primaryContext = contextPairs[0]
  const contextType = primaryContext?.type ?? "none"
  const contextId = primaryContext?.id ?? null
  const now = input.now ?? new Date()
  const id = generateId()
  const run: typeof agentRun.$inferSelect = {
    actorCredentialId: actor.credentialId ?? null,
    actorUserId: actor.userId,
    contextId,
    contextType,
    errorKey: null,
    feedback: null,
    feedbackByUserId: null,
    feedbackNote: null,
    finishedAt: null,
    id,
    inputTokens: null,
    model: input.model,
    outputTokens: null,
    prompt: redactText(input.prompt, MAX_PROMPT_LENGTH),
    provider: input.provider,
    resultText: null,
    reviewStatus: "pending",
    startedAt: now,
    status: "running",
    workspaceId: actor.workspaceId,
  }
  // Valid runs and context-failure audits share the same conditional INSERT.
  // The quota is checked inside SQLite's write, never by a prior count read.
  function reserveRun(row: typeof run, guard?: SQL) {
    if (input.maxRunsPerHour === undefined && guard === undefined) {
      return db.insert(agentRun).values(row)
    }
    const quota =
      input.maxRunsPerHour === undefined
        ? sql`1 = 1`
        : sql`(select count(*) from ${agentRun}
          where ${agentRun.actorUserId} = ${actor.userId}
            and ${agentRun.startedAt} >= ${now.getTime() - 60 * 60 * 1000}
        ) < ${input.maxRunsPerHour}`
    return db.insert(agentRun).select(sql`
      select
        ${row.actorCredentialId}, ${row.actorUserId}, ${row.contextId},
        ${row.contextType}, ${row.errorKey}, ${row.feedback},
        ${row.feedbackByUserId}, ${row.feedbackNote}, ${row.finishedAt?.getTime() ?? null},
        ${row.id}, ${row.inputTokens}, ${row.model}, ${row.outputTokens},
        ${row.prompt}, ${row.provider}, ${row.resultText},
        ${row.reviewStatus}, ${row.startedAt.getTime()}, ${row.status},
        ${row.workspaceId}
      where (${quota}) and (${guard ?? sql`1 = 1`})
    `)
  }
  const runGuard = sql`${agentRun.id} = ${id} and ${agentRun.workspaceId} = ${actor.workspaceId}`
  const contextInserts = () =>
    (contextsProvided ? contextPairs : []).map((context, position) =>
      insertWhen(
        db,
        agentRunContext,
        {
          contextId: context.id,
          contextType: context.type,
          position,
          runId: id,
        },
        agentRun,
        runGuard,
      ),
    )
  const auditContextFailure = async (error: AppError): Promise<never> => {
    await runAtomic(db, [
      reserveRun({
        ...run,
        errorKey: error.key,
        finishedAt: now,
        reviewStatus: "reviewed",
        status: "failed",
      }),
      ...contextInserts(),
    ])
    const [reserved] = await db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(eq(agentRun.id, id))
    if (!reserved) {
      throw new AppError("errors.ai.rateLimited", "RATE_LIMITED", 429)
    }
    throw error
  }

  if (contextsProvided) {
    let valid = true
    for (const context of contextPairs) {
      // Match the legacy refusal for an own trashed issue, at every position.
      if (context.type === "issue" && context.id) {
        const existing = await db.query.issue.findFirst({
          columns: { deletedAt: true },
          where: and(
            eq(issue.id, context.id),
            eq(issue.workspaceId, actor.workspaceId),
          ),
        })
        if (existing && existing.deletedAt !== null) {
          return auditContextFailure(
            new ValidationError("errors.issue.deleted"),
          )
        }
      }
      if (
        !isPersistedAgentContextType(context.type) ||
        !context.id ||
        !(await contextExists(db, actor.workspaceId, context.type, context.id))
      ) {
        valid = false
        break
      }
    }
    if (!valid) {
      return auditContextFailure(
        new NotFoundError("errors.agentRun.contextNotFound"),
      )
    }
  } else {
    // A trashed issue is refused with the precise key before the generic
    // existence gate: historical runs keep their records, a new run simply
    // cannot take the trashed issue as context. A missing or foreign context
    // row is NOT "deleted" — only an existing, trashed row answers
    // `errors.issue.deleted`; absence falls through to the existence gate
    // below and keeps `errors.agentRun.contextNotFound`.
    if (contextType === "issue" && contextId) {
      const context = await db.query.issue.findFirst({
        columns: { deletedAt: true, id: true },
        where: and(
          eq(issue.id, contextId),
          eq(issue.workspaceId, actor.workspaceId),
        ),
      })
      if (context && context.deletedAt !== null) {
        throw new ValidationError("errors.issue.deleted")
      }
    }
    if (!(await contextExists(db, actor.workspaceId, contextType, contextId))) {
      throw new NotFoundError("errors.agentRun.contextNotFound")
    }
  }

  const skillVersionIds = input.skillVersionIds ?? []
  const uniqueSkillVersionIds = [...new Set(skillVersionIds)]
  if (uniqueSkillVersionIds.length !== skillVersionIds.length) {
    throw new NotFoundError("errors.skill.notFound")
  }
  if (skillVersionIds.length > 0) {
    const versions = await db
      .select({ id: skillVersion.id })
      .from(skillVersion)
      .where(
        and(
          eq(skillVersion.workspaceId, actor.workspaceId),
          inArray(skillVersion.id, skillVersionIds),
        ),
      )
    if (versions.length !== skillVersionIds.length) {
      throw new NotFoundError("errors.skill.notFound")
    }
  }

  // Recheck every issue inside the valid reservation. A trash landing after
  // validation leaves no running row; the fresh-state refusal below then
  // reserves a failed audit through the same quota guard.
  const issueContextIds = contextPairs.flatMap((context) =>
    context.type === "issue" && context.id !== null ? [context.id] : [],
  )
  const issueContextAliveExists = issueContextIds.map(
    (issueContextId) =>
      sql`exists (select 1 from ${issue} as c where c.id = ${issueContextId} and c.workspaceId = ${actor.workspaceId} and c.deletedAt is null)`,
  )
  const skillRows = skillVersionIds.map((skillVersionId, position) => ({
    position,
    runId: id,
    skillVersionId,
    workspaceId: actor.workspaceId,
  }))
  const statements: [AtomicStatement, ...AtomicStatement[]] = [
    reserveRun(
      run,
      and(
        ...issueContextAliveExists,
        ...contextPairs.flatMap((context) =>
          context.type === "project" && context.id
            ? [
                sql`exists (select 1 from ${project} as p where p.id = ${context.id} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null)`,
              ]
            : [],
        ),
      ),
    ),
    ...contextInserts(),
    ...skillRows.map((row) =>
      insertWhen(
        db,
        agentRunSkill,
        row,
        skillVersion,
        sql`${skillVersion.id} = ${row.skillVersionId} and ${skillVersion.workspaceId} = ${actor.workspaceId}
          and exists (
            select 1 from ${agentRun}
            where ${agentRun.id} = ${id}
              and ${agentRun.workspaceId} = ${actor.workspaceId}
          )`,
      ),
    ),
  ]
  await runAtomic(db, statements)
  const [created] = await db.select().from(agentRun).where(eq(agentRun.id, id))
  if (!created) {
    for (const context of contextPairs) {
      if (
        context.type === "project" &&
        !(await contextExists(db, actor.workspaceId, context.type, context.id))
      )
        throw new NotFoundError("errors.agentRun.contextNotFound")
    }
    // The batch landed nothing: when the context is an issue, name the window
    // refusal from the fresh state — a trashed row is the precise key, a
    // missing/foreign row falls through to the generic contract, and only
    // an alive context leaves the hourly limit (or the impossible plain
    // insert miss) to explain the miss.
    if (contextsProvided && issueContextIds.length > 0) {
      for (const contextIssueId of issueContextIds) {
        const freshContext = await db.query.issue.findFirst({
          columns: { deletedAt: true, id: true },
          where: and(
            eq(issue.id, contextIssueId),
            eq(issue.workspaceId, actor.workspaceId),
          ),
        })
        if (!freshContext || freshContext.deletedAt !== null) {
          return auditContextFailure(
            freshContext
              ? new ValidationError("errors.issue.deleted")
              : new NotFoundError("errors.agentRun.contextNotFound"),
          )
        }
      }
    }
    if (!contextsProvided && contextType === "issue" && contextId !== null) {
      const freshContext = await db.query.issue.findFirst({
        columns: { deletedAt: true, id: true },
        where: and(
          eq(issue.id, contextId),
          eq(issue.workspaceId, actor.workspaceId),
        ),
      })
      if (!freshContext) {
        throw new NotFoundError("errors.agentRun.contextNotFound")
      }
      if (freshContext.deletedAt !== null) {
        throw new ValidationError("errors.issue.deleted")
      }
    }
    if (input.maxRunsPerHour !== undefined) {
      throw new AppError("errors.ai.rateLimited", "RATE_LIMITED", 429)
    }
    throw notFound()
  }
  return created
}

export interface AppendAgentRunEventInput {
  /**
   * The exact AI credential values configured for this request, redacted from
   * the serialized payload before it is persisted. Empty/omitted keeps the
   * audit redaction only.
   */
  keys?: readonly string[]
  name?: string
  now?: Date
  payload: unknown
  type: AgentRunEventType
}

export async function appendAgentRunEvent(
  db: AppDatabase,
  runId: string,
  input: AppendAgentRunEventInput,
) {
  if (!AGENT_RUN_EVENT_TYPES.includes(input.type)) {
    throw new ValidationError("errors.common.unknown")
  }
  const now = input.now ?? new Date()
  const id = generateId()
  // The exact keys are redacted from the payload's string values before the
  // JSON is built, so a key never rides in a serialized payload (and never
  // matches only its escaped form). The audit redaction stays as the outer
  // shape pass.
  const payload = truncateForAudit(
    JSON.stringify(
      redactProviderValues(redactForAudit(input.payload), input.keys ?? []),
    ) ?? "null",
    MAX_EVENT_LENGTH,
  )
  const inserted = await db
    .insert(agentRunEvent)
    .select(sql`
      select
        ${now.getTime()},
        ${id},
        ${input.name ?? null},
        ${payload},
        ${agentRun.id},
        coalesce((select max(${agentRunEvent.seq}) from ${agentRunEvent} where ${agentRunEvent.runId} = ${agentRun.id}), 0) + 1,
        ${input.type},
        ${agentRun.workspaceId}
      from ${agentRun}
      where ${agentRun.id} = ${runId}
    `)
    .returning()
  if (!inserted[0]) throw notFound()
  return inserted[0]
}

export interface FinishAgentRunInput {
  errorKey?: string | null
  /**
   * The exact AI credential values configured for this request, redacted from
   * the persisted result text before the write. Empty/omitted keeps the audit
   * redaction only.
   */
  keys?: readonly string[]
  now?: Date
  resultText?: string | null
  status: AgentRunStatus
  usage?: { inputTokens?: number | null; outputTokens?: number | null }
}

export async function finishAgentRun(
  db: AppDatabase,
  runId: string,
  input: FinishAgentRunInput,
) {
  if (!AGENT_RUN_STATUSES.includes(input.status)) {
    throw new ValidationError("errors.common.unknown")
  }
  const [updated] = await db
    .update(agentRun)
    .set({
      errorKey: input.errorKey ?? null,
      finishedAt: input.now ?? new Date(),
      inputTokens: input.usage?.inputTokens ?? null,
      outputTokens: input.usage?.outputTokens ?? null,
      resultText:
        input.resultText == null
          ? null
          : redactText(input.resultText, MAX_RESULT_LENGTH, input.keys ?? []),
      status: input.status,
    })
    .where(eq(agentRun.id, runId))
    .returning()
  if (!updated) throw notFound()
  // A run that ends with nothing left to decide (text only, or every draft
  // already decided) is reviewed; proposeDraft and the draft decisions keep
  // it pending while a draft is pending or being applied.
  const [open] = await db
    .select({ value: count() })
    .from(agentDraft)
    .where(
      and(
        eq(agentDraft.runId, runId),
        inArray(agentDraft.status, ["pending", "applying"]),
      ),
    )
  if ((open?.value ?? 0) === 0 && updated.reviewStatus !== "reviewed") {
    const [reviewed] = await db
      .update(agentRun)
      .set({ reviewStatus: "reviewed" })
      .where(eq(agentRun.id, runId))
      .returning()
    return reviewed ?? updated
  }
  return updated
}

export interface ListAgentRunsInput {
  contextId?: string
  contextType?: AgentContextType
  cursor?: string
  limit?: number
  /**
   * Restrict to the caller's own runs (personal conversations). The
   * filter is the caller's own user id from the session — never a
   * client-supplied id — so it cannot impersonate another user.
   */
  actorOnly?: boolean
}

export async function listAgentRuns(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: ListAgentRunsInput = {},
) {
  const requestedLimit = input.limit ?? 20
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(50, Math.floor(requestedLimit)))
    : 20
  const filters = [eq(agentRun.workspaceId, actor.workspaceId)]
  if (input.actorOnly) filters.push(eq(agentRun.actorUserId, actor.userId))
  if (input.contextType)
    filters.push(eq(agentRun.contextType, input.contextType))
  if (input.contextId) filters.push(eq(agentRun.contextId, input.contextId))
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor)
    // The whole cursor condition is one ANDed filter: an ungrouped OR would
    // let the "same timestamp, smaller id" branch escape the workspace and
    // actor filters on page two and beyond.
    const cursorFilter = or(
      lt(agentRun.startedAt, cursor.startedAt),
      and(eq(agentRun.startedAt, cursor.startedAt), lt(agentRun.id, cursor.id)),
    )
    // `or` is typed as `SQL | undefined` (any condition may be undefined);
    // ours are concrete, so it is always present.
    if (cursorFilter) filters.push(cursorFilter)
  }
  const rows = await db
    .select()
    .from(agentRun)
    .where(and(...filters))
    .orderBy(desc(agentRun.startedAt), desc(agentRun.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const items = hasMore ? rows.slice(0, limit) : rows
  const last = items.at(-1)
  const itemsWithContexts = await attachRunContexts(db, items)
  return {
    items: itemsWithContexts,
    nextCursor: hasMore && last ? encodeCursor(last.startedAt, last.id) : null,
  }
}

export interface ListPendingAgentDraftRunsInput {
  limit?: number
}

/** Pending drafts grouped by run, scoped and ordered before applying the cap. */
export async function listPendingAgentDraftRuns(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: ListPendingAgentDraftRunsInput = {},
) {
  const requestedLimit = input.limit ?? 6
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(6, Math.floor(requestedLimit)))
    : 6
  // A pending draft whose target left this workspace (a team move took it
  // away) hides from this surface while the audit rows keep the draft: the
  // source no longer offers a decision on a record it cannot edit. A draft
  // without a target, or of an unknown target type, stays visible.
  const targetStillHere = sql`(
    ${agentDraft.targetId} is null
    or ${agentDraft.targetType} is null
    or ${agentDraft.targetType} not in ('issue', 'artifact', 'team', 'project', 'initiative')
    or (
      ${agentDraft.targetType} = 'issue' and exists (
        select 1 from ${issue}
          where ${issue.id} = ${agentDraft.targetId}
            and ${issue.workspaceId} = ${actor.workspaceId}
            and ${issue.deletedAt} is null
      )
    )
    or (
      ${agentDraft.targetType} = 'artifact' and exists (
        select 1 from ${artifact}
          where ${artifact.id} = ${agentDraft.targetId}
            and ${artifact.workspaceId} = ${actor.workspaceId}
            and ${artifact.deletedAt} is null
      )
    )
    or (
      ${agentDraft.targetType} = 'team' and exists (
        select 1 from ${team}
          where ${team.id} = ${agentDraft.targetId}
            and ${team.workspaceId} = ${actor.workspaceId}
      )
    )
    or (
      ${agentDraft.targetType} = 'project' and exists (
        select 1 from ${project}
          where ${project.id} = ${agentDraft.targetId}
            and ${project.workspaceId} = ${actor.workspaceId}
            and ${project.deletedAt} is null
      )
    )
    or (
      ${agentDraft.targetType} = 'initiative' and exists (
        select 1 from ${initiative}
          where ${initiative.id} = ${agentDraft.targetId}
            and ${initiative.workspaceId} = ${actor.workspaceId}
      )
    )
  )`
  return db
    .select({
      draftCount: count(agentDraft.id).mapWith(Number),
      prompt: agentRun.prompt,
      runId: agentRun.id,
      startedAt: agentRun.startedAt,
    })
    .from(agentDraft)
    .innerJoin(
      agentRun,
      and(
        eq(agentRun.id, agentDraft.runId),
        eq(agentRun.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(agentDraft.workspaceId, actor.workspaceId),
        eq(agentDraft.status, "pending"),
        targetStillHere,
      ),
    )
    .groupBy(agentRun.id, agentRun.prompt, agentRun.startedAt)
    .orderBy(desc(agentRun.startedAt), desc(agentRun.id))
    .limit(limit)
}

export async function getAgentRun(
  db: AppDatabase,
  actor: WorkspaceActor,
  runId: string,
) {
  const [run] = await db
    .select()
    .from(agentRun)
    .where(
      and(eq(agentRun.id, runId), eq(agentRun.workspaceId, actor.workspaceId)),
    )
    .limit(1)
  if (!run) throw notFound()

  const [contexts, events, drafts, skills] = await Promise.all([
    db
      .select({
        contextId: agentRunContext.contextId,
        contextType: agentRunContext.contextType,
      })
      .from(agentRunContext)
      .where(eq(agentRunContext.runId, runId))
      .orderBy(asc(agentRunContext.position)),
    db
      .select()
      .from(agentRunEvent)
      .where(
        and(
          eq(agentRunEvent.runId, runId),
          eq(agentRunEvent.workspaceId, actor.workspaceId),
        ),
      )
      .orderBy(asc(agentRunEvent.seq)),
    db
      .select()
      .from(agentDraft)
      .where(
        and(
          eq(agentDraft.runId, runId),
          eq(agentDraft.workspaceId, actor.workspaceId),
        ),
      )
      .orderBy(asc(agentDraft.createdAt), asc(agentDraft.id)),
    db
      .select({
        id: skill.id,
        name: skill.name,
        position: agentRunSkill.position,
        version: skillVersion.version,
        versionId: skillVersion.id,
      })
      .from(agentRunSkill)
      .innerJoin(
        skillVersion,
        eq(skillVersion.id, agentRunSkill.skillVersionId),
      )
      .innerJoin(skill, eq(skill.id, skillVersion.skillId))
      .where(
        and(
          eq(agentRunSkill.runId, runId),
          eq(agentRunSkill.workspaceId, actor.workspaceId),
          eq(skillVersion.workspaceId, actor.workspaceId),
          eq(skill.workspaceId, actor.workspaceId),
        ),
      )
      .orderBy(asc(agentRunSkill.position)),
  ])
  return {
    ...run,
    contexts: toRunContexts(run, contexts),
    drafts,
    events,
    skills,
  }
}

export async function setAgentRunFeedback(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { feedback: "up" | "down"; note?: string; runId: string },
) {
  assertAccountableActor(actor)
  assertWorkspaceWrite(actor)
  const [updated] = await db
    .update(agentRun)
    .set({
      feedback: input.feedback,
      feedbackByUserId: actor.userId,
      feedbackNote:
        input.note === undefined
          ? null
          : redactText(input.note, MAX_FEEDBACK_NOTE_LENGTH),
    })
    .where(
      and(
        eq(agentRun.id, input.runId),
        eq(agentRun.workspaceId, actor.workspaceId),
      ),
    )
    .returning()
  if (!updated) throw notFound()
  return updated
}
