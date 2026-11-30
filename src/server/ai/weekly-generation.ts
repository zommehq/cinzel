import { chat, EventType, maxIterations } from "@tanstack/ai"
import { and, eq } from "drizzle-orm"
import { WEEKLY_UPDATE_DRAFT_KIND } from "@/lib/weekly-update-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
} from "@/server/commands/actor"
import {
  appendAgentRunEvent,
  finishAgentRun,
  startAgentRun,
} from "@/server/commands/agent-run"
import type { AppDatabase } from "@/server/commands/types"
import {
  collectWeeklyProjectUpdateContext,
  getPendingWeeklyProjectUpdate,
  type WeeklyProjectUpdateContext,
} from "@/server/commands/weekly-project-update"
import { agentDraft, agentRun } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { AppError } from "@/server/errors"
import { streamWithFallback } from "./fallback"
import { buildSystemPrompt } from "./prompt"
import {
  aiNotConfiguredError,
  aiSecretKeys,
  CAPACITY_ERROR_KEY,
  createSafeAiLogger,
  createTextAdapter,
  isCapacityError,
  isCapacityErrorPayload,
  redactConfiguredSecrets,
  resolveAiConfig,
} from "./provider"
import { redactForAudit, sanitizeDiagnosticText } from "./redact"
import { resolveSkillsForRun } from "./skill-resolution"
import { createWeeklyProjectUpdateTool } from "./tools"

/**
 * The weekly generation runs with the assistant's own policies: the same
 * deadline, the same run budget and the same provider-error keys.
 */
const GENERATION_TIMEOUT_MS = 120_000
const GENERATIONS_PER_HOUR = 20
const PROVIDER_FAILED_KEY = "errors.ai.providerFailed"
const NO_DRAFT_KEY = "errors.weeklyProjectUpdate.noDraft"
const MAX_RESULT_CHARS = 20_000

/**
 * The user turn of a weekly generation. It is deterministic: the sources
 * ride in the system prompt's context, never in user input. The `weekly:`
 * marker is how the fake provider routes to the weekly propose tool, and an
 * intent prefix a real model reads harmlessly.
 */
const WEEKLY_USER_PROMPT =
  "weekly: Generate this project's weekly update draft from the context records only. Write the body in the user's language: advances, blockers and milestones of the week, and a brief note where the context marks data missing. Call propose_weekly_update exactly once with the body and the health you suggest."

export interface GeneratedWeeklyProjectUpdate {
  /** True when an earlier generation's pending draft answered the call. */
  deduped: boolean
  draft: typeof agentDraft.$inferSelect
  runId: string
}

/**
 * Generates the weekly draft of one project on the normal agent-run path:
 * a run audited to the requesting member, sources read through their scoped
 * commands, and a pending draft proposed through the propose tool. The
 * model never posts the update — approval in the draft-review flow does.
 *
 * Retry and convergence: a generation that failed before its proposal landed
 * leaves no draft and no update, so retrying is safe; a provider failure
 * after the proposal landed returns that persisted draft (the run still
 * carries the failure trail, and the approval in the review is what posts
 * the update); a pending (or mid-apply) weekly draft answers a new
 * generation directly; and two concurrent generations converge on exactly
 * one pending draft because the proposal slot is guarded in the insert
 * itself.
 */
export async function generateWeeklyProjectUpdate(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  env: AppEnv,
  input: {
    fetchImpl?: typeof fetch
    locale: string
    now?: Date
    projectId: string
  },
): Promise<GeneratedWeeklyProjectUpdate> {
  assertAccountableActor(actorInput)
  const actor = assertWorkspaceWrite(actorInput)
  const pending = await getPendingWeeklyProjectUpdate(db, actor, {
    projectId: input.projectId,
  })
  if (pending) {
    return { deduped: true, draft: pending, runId: pending.runId }
  }
  const config = resolveAiConfig(env)
  if (config.state === "disabled") throw aiNotConfiguredError()
  // Sources before the run: a permission or closed-project refusal leaves
  // no run and no draft behind.
  const collected = await collectWeeklyProjectUpdateContext(db, actor, {
    now: input.now,
    projectId: input.projectId,
  })
  const skills = await resolveSkillsForRun(db, actor, {
    contextId: input.projectId,
    contextType: "project",
  })
  const now = input.now ?? new Date()
  const run = await startAgentRun(db, actor, {
    contextId: input.projectId,
    contextType: "project",
    maxRunsPerHour: GENERATIONS_PER_HOUR,
    model: config.model,
    now,
    prompt: WEEKLY_USER_PROMPT,
    provider: config.state,
    skillVersionIds: skills.map((skill) => skill.versionId),
  })
  const secretKeys = aiSecretKeys(env)

  let resultText = ""
  try {
    resultText = await streamWeeklyChat({
      actor,
      collected,
      config,
      db,
      env,
      fetchImpl: input.fetchImpl,
      locale: input.locale,
      run,
      skills,
    })
  } catch (error) {
    const key =
      error instanceof AppError
        ? error.key
        : isCapacityError(error) ||
            (typeof error === "object" &&
              error !== null &&
              "message" in error &&
              isCapacityErrorPayload((error as { message?: unknown }).message))
          ? CAPACITY_ERROR_KEY
          : PROVIDER_FAILED_KEY
    const providerMessage =
      error instanceof Error ? error.message : error ? String(error) : ""
    if (providerMessage) {
      // Same treatment as the chat path: raw provider text only reaches the
      // log after audit redaction and removal of the configured key values.
      const redacted = redactForAudit(providerMessage)
      const safeMessage =
        typeof redacted === "string"
          ? redactConfiguredSecrets(redacted, env)
          : undefined
      if (safeMessage) console.error(sanitizeDiagnosticText(safeMessage))
    }
    await appendAgentRunEvent(db, run.id, {
      keys: secretKeys,
      now: new Date(),
      payload: { key },
      type: "error",
    })
    await finishAgentRun(db, run.id, {
      errorKey: key,
      keys: secretKeys,
      now: new Date(),
      status: "failed",
    })
    // A proposal the tool already landed under this run is persisted work:
    // the caller receives that draft (the run stays failed with its error
    // event, so the audit says what happened, and review stays mandatory).
    // With no proposal landed, the provider failure surfaces unchanged.
    const [landed] = await db
      .select()
      .from(agentDraft)
      .where(
        and(
          eq(agentDraft.kind, WEEKLY_UPDATE_DRAFT_KIND),
          eq(agentDraft.runId, run.id),
          eq(agentDraft.workspaceId, actor.workspaceId),
        ),
      )
      .limit(1)
    if (landed) return { deduped: false, draft: landed, runId: run.id }
    throw error instanceof AppError ? error : new AppError(key, "PROVIDER", 502)
  }

  // The draft the tool landed under this run; if a concurrent generation
  // won the atomic weekly slot, that draft is the converged answer.
  const [ownDraft] = await db
    .select()
    .from(agentDraft)
    .where(
      and(
        eq(agentDraft.runId, run.id),
        eq(agentDraft.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  const draft =
    ownDraft?.kind === WEEKLY_UPDATE_DRAFT_KIND
      ? ownDraft
      : await getPendingWeeklyProjectUpdate(db, actor, {
          projectId: input.projectId,
        })
  if (!draft) {
    await appendAgentRunEvent(db, run.id, {
      keys: secretKeys,
      now: new Date(),
      payload: { key: NO_DRAFT_KEY },
      type: "error",
    })
    await finishAgentRun(db, run.id, {
      errorKey: NO_DRAFT_KEY,
      keys: secretKeys,
      now: new Date(),
      resultText,
      status: "failed",
    })
    throw new AppError(NO_DRAFT_KEY, "CONFLICT", 409)
  }
  if (resultText) {
    await appendAgentRunEvent(db, run.id, {
      keys: secretKeys,
      now: new Date(),
      payload: { text: resultText.slice(0, MAX_RESULT_CHARS) },
      type: "text",
    })
  }
  await finishAgentRun(db, run.id, {
    keys: secretKeys,
    now: new Date(),
    resultText,
    status: "completed",
  })
  return {
    deduped: draft.runId !== run.id,
    draft,
    runId: draft.runId,
  }
}

interface WeeklyChatArgs {
  actor: WorkspaceActor
  collected: WeeklyProjectUpdateContext
  config: ReturnType<typeof resolveAiConfig>
  db: AppDatabase
  env: AppEnv
  fetchImpl?: typeof fetch
  locale: string
  run: typeof agentRun.$inferSelect
  skills: Awaited<ReturnType<typeof resolveSkillsForRun>>
}

/**
 * Drives one short chat turn whose only tool is `propose_weekly_update`,
 * reusing the assistant's provider resolution, gateway fallback and audit
 * trail. The stream is consumed here (server-side generation, no SSE); the
 * run's lifecycle belongs to the caller.
 */
async function streamWeeklyChat(args: WeeklyChatArgs): Promise<string> {
  const { actor, collected, config, db, env, run } = args
  const abortController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    abortController.abort(new Error("Weekly update generation timed out"))
  }, GENERATION_TIMEOUT_MS)
  const safeLogger = createSafeAiLogger(env)
  const secretKeys = aiSecretKeys(env)
  const systemPrompt = buildSystemPrompt({
    context: collected.prompt,
    locale: args.locale,
    skills: args.skills,
    teams: [],
  })
  const tool = createWeeklyProjectUpdateTool({
    actor,
    db,
    env,
    run,
    weekly: {
      missing: collected.missing,
      projectId: collected.projectId,
      sources: collected.sources,
      windowEnd: collected.windowEnd,
      windowStart: collected.windowStart,
    },
  })
  function open(
    model: string,
    controller: AbortController,
    fetchImpl?: typeof fetch,
  ) {
    const adapter = createTextAdapter(
      { ...config, model },
      {
        fetchImpl: fetchImpl ?? args.fetchImpl,
        sessionId: run.id,
      },
    )
    return chat({
      abortController: controller,
      adapter,
      agentLoopStrategy: maxIterations(6),
      debug: {
        agentLoop: false,
        config: false,
        errors: true,
        logger: safeLogger,
        middleware: false,
        output: false,
        provider: false,
        request: false,
        sandbox: false,
        tools: false,
      },
      messages: [{ role: "user", content: WEEKLY_USER_PROMPT }],
      systemPrompts: [systemPrompt],
      tools: [tool],
    })
  }

  const gatewayModels = config.state === "remote" ? config.models : undefined
  const stream = gatewayModels
    ? streamWithFallback(gatewayModels, {
        baseURL: config.baseURL,
        deadline: performance.now() + GENERATION_TIMEOUT_MS,
        fetchImpl: args.fetchImpl,
        open,
        signal: abortController.signal,
        onModel: async (model) => {
          if (model !== config.model) {
            await db
              .update(agentRun)
              .set({ model })
              .where(eq(agentRun.id, run.id))
          }
        },
        onAttemptFailure: () => undefined,
        onFallback: async (model, category, status) => {
          try {
            await appendAgentRunEvent(db, run.id, {
              keys: secretKeys,
              now: new Date(),
              payload: {
                model: redactConfiguredSecrets(model, env),
                category,
                status,
              },
              type: "model_fallback",
            })
          } catch {
            // Same policy as the chat path: a failed audit event never
            // interrupts the generation turn.
          }
        },
      })
    : open(config.model, abortController)

  let text = ""
  try {
    for await (const chunk of stream) {
      if (chunk.type === EventType.RUN_ERROR) {
        const message =
          "message" in chunk ? String(chunk.message ?? "") : "provider error"
        const code = "code" in chunk ? chunk.code : undefined
        throw Object.assign(new Error(message), {
          code,
          ...(isCapacityErrorPayload(message, code)
            ? { key: CAPACITY_ERROR_KEY }
            : {}),
        })
      }
      if (
        chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
        "delta" in chunk &&
        typeof chunk.delta === "string" &&
        text.length < MAX_RESULT_CHARS
      ) {
        text += chunk.delta
      }
    }
  } catch (error) {
    if (timedOut) {
      throw new AppError(PROVIDER_FAILED_KEY, "PROVIDER", 502)
    }
    if (
      typeof error === "object" &&
      error !== null &&
      "key" in error &&
      error.key === CAPACITY_ERROR_KEY
    ) {
      throw new AppError(CAPACITY_ERROR_KEY, "CAPACITY", 503)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
  if (timedOut) throw new AppError(PROVIDER_FAILED_KEY, "PROVIDER", 502)
  return text
}
