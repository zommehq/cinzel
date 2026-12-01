import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import type { ArtifactLinkContractTargetType } from "@/lib/artifact-fields"
import { ExternalUrlError, normalizeExternalUrl } from "@/lib/url-redaction"
import { redactForAudit } from "@/server/ai/redact"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  ARTIFACT_KINDS,
  ARTIFACT_STATUSES,
  activityEvent,
  agentRun,
  artifact,
  artifactLink,
  artifactVersion,
  initiative,
  intake,
  issue,
  milestone,
  project,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import { AppError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { activityWhen, claimEvent } from "./issue"
import type { PreparedWrite } from "./prepared-write"
import { assertProjectLive, projectIsLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"

type ArtifactKind = (typeof ARTIFACT_KINDS)[number]
type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number]
type InternalTargetType = Exclude<ArtifactLinkContractTargetType, "url">
export type ArtifactFieldValue = boolean | null | number | string

export type ArtifactFieldFilter = {
  key: string
  value: ArtifactFieldValue
}

export const ARTIFACT_FIELD_FILTER_MAX_BYTES = 16_384

export function isArtifactFieldFilterWithinLimit(
  field: ArtifactFieldFilter,
): boolean {
  if (
    field.key.length === 0 ||
    field.key.length > ARTIFACT_FIELD_FILTER_MAX_BYTES ||
    (typeof field.value === "string" &&
      field.value.length > ARTIFACT_FIELD_FILTER_MAX_BYTES) ||
    (typeof field.value === "number" && !Number.isFinite(field.value))
  ) {
    return false
  }
  const json = JSON.stringify({ [field.key]: field.value })
  return (
    new TextEncoder().encode(json).byteLength <= ARTIFACT_FIELD_FILTER_MAX_BYTES
  )
}

export type ArtifactLinkInput =
  | { target: { id: string; type: InternalTargetType } }
  | { target: { label?: string; type: "url"; url: string } }

export type ArtifactLinkView = {
  createdAt: Date
  id: string
  label: string | null
  missing: boolean
  projectId?: string | null
  targetId: string | null
  targetType: string
  title: string
  url: string | null
}

export type ArtifactDetail = {
  bodyMarkdown: string
  /** SHA-256 of `bodyMarkdown`, the base a body-changing update presents. */
  bodyMarkdownHash: string
  createdAt: Date
  createdByUserId: string | null
  currentVersion: number
  fields: Record<string, unknown>
  id: string
  kind: ArtifactKind
  links: ArtifactLinkView[]
  owner: {
    id: string
    image: string | null
    kind?: string | null
    name: string
  } | null
  ownerUserId: string | null
  sourceTemplate: string | null
  status: ArtifactStatus
  templateVersion: string | null
  title: string
  updatedAt: Date
  workspaceId: string
}

export type ArtifactSummary = {
  currentVersion: number
  id: string
  kind: ArtifactKind
  owner: {
    id: string
    image: string | null
    kind?: string | null
    name: string
  } | null
  projects: { id: string; name: string }[]
  status: ArtifactStatus
  title: string
  updatedAt: Date
}

export type ArtifactVersionSummary = {
  actor: { id: string | null; kind: string; name: string | null }
  createdAt: Date
  title: string
  version: number
}

export type ArtifactVersionDetail = ArtifactVersionSummary & {
  actorUserId: string | null
  artifactId: string
  bodyMarkdown: string
  fields: Record<string, unknown>
  id: string
  workspaceId: string
}

const artifactTargetType = "artifact" as const
export const artifactBodyMax = 200_000
const artifactFieldsMaxBytes = 16_384

function isArtifactKind(value: string): value is ArtifactKind {
  return ARTIFACT_KINDS.some((kind) => kind === value)
}

function isArtifactStatus(value: string): value is ArtifactStatus {
  return ARTIFACT_STATUSES.some((status) => status === value)
}

/** Trims and bounds a document title; the keys are the tool's answers too. */
export function normalizeTitle(value: string) {
  const title = value.trim()
  if (!title) throw new ValidationError("errors.artifact.titleRequired")
  if (title.length > 200) {
    throw new ValidationError("errors.artifact.titleTooLong")
  }
  return title
}

/**
 * The body limit of the domain, with no trim: the Markdown a document holds
 * is stored exactly as written (the collaborative adapter of S4 keeps the same
 * rule, so a checkpoint never rewrites bytes it did not receive).
 */
export function normalizeArtifactBody(value: string) {
  if (value.length > artifactBodyMax) {
    throw new ValidationError("errors.artifact.bodyTooLong")
  }
  return value
}

/**
 * Validates the fields object (JSON shape, cycles, finite numbers, the
 * 16 KiB cap) and returns the canonical JSON; a caller that must forward the
 * values parses this string back — the parse of a produced JSON is JSON.
 */
export function stableFieldsJson(value: unknown): string {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new ValidationError("errors.artifact.fieldsInvalid")
  }

  const ancestors = new WeakSet<object>()
  const normalize = (item: unknown): unknown => {
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean"
    ) {
      return item
    }
    if (typeof item === "number") {
      if (!Number.isFinite(item)) {
        throw new ValidationError("errors.artifact.fieldsInvalid")
      }
      return item
    }
    if (typeof item !== "object") {
      throw new ValidationError("errors.artifact.fieldsInvalid")
    }
    if (ancestors.has(item)) {
      throw new ValidationError("errors.artifact.fieldsInvalid")
    }
    ancestors.add(item)
    try {
      if (Array.isArray(item)) return item.map(normalize)
      const prototype = Object.getPrototypeOf(item)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new ValidationError("errors.artifact.fieldsInvalid")
      }
      const record = item as Record<string, unknown>
      const sorted = Object.create(null) as Record<string, unknown>
      for (const key of Object.keys(record).sort()) {
        sorted[key] = normalize(record[key])
      }
      return sorted
    } finally {
      ancestors.delete(item)
    }
  }

  let result: string
  try {
    result = JSON.stringify(normalize(value))
  } catch (error) {
    if (error instanceof ValidationError) throw error
    throw new ValidationError("errors.artifact.fieldsInvalid")
  }
  if (new TextEncoder().encode(result).byteLength > artifactFieldsMaxBytes) {
    throw new ValidationError("errors.artifact.fieldsInvalid")
  }
  return result
}

function parseFields(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // A corrupted stored value is presented as an empty object, never raw JSON.
  }
  return {}
}

function payloadValue(value: unknown): SQL {
  return sql`${JSON.stringify(value)}`
}

/** The guard of one artifact row at the state a caller observed. */
export function eventWhere(
  artifactId: string,
  workspaceId: string,
  currentVersion: number,
  updatedAt: Date,
) {
  return and(
    eq(artifact.id, artifactId),
    eq(artifact.workspaceId, workspaceId),
    eq(artifact.currentVersion, currentVersion),
    eq(artifact.updatedAt, updatedAt),
  ) as SQL
}

/** Keeps `updatedAt` strictly increasing, even for a clock that went back. */
export function nextUpdatedAt(now: Date, current: Date) {
  return new Date(Math.max(now.getTime(), current.getTime() + 1))
}

async function assertOwnerInWorkspace(
  db: AppDatabase,
  workspaceId: string,
  ownerUserId: string,
) {
  const member = await db.query.workspaceMembership.findFirst({
    columns: { userId: true },
    where: and(
      eq(workspaceMembership.workspaceId, workspaceId),
      eq(workspaceMembership.userId, ownerUserId),
    ),
  })
  if (!member) throw new ValidationError("errors.artifact.ownerNotMember")
}

async function loadArtifactRow(
  db: AppDatabase,
  actor: WorkspaceActor,
  artifactId: string,
  includeDeleted = false,
) {
  const row = await db.query.artifact.findFirst({
    where: and(
      eq(artifact.id, artifactId),
      eq(artifact.workspaceId, actor.workspaceId),
      ...(includeDeleted ? [] : [isNull(artifact.deletedAt)]),
    ),
  })
  if (!row) throw new NotFoundError("errors.artifact.notFound")
  return row
}

async function resolveLinkTitle(
  db: AppDatabase,
  workspaceId: string,
  row: typeof artifactLink.$inferSelect,
): Promise<{ missing: boolean; projectId?: string | null; title: string }> {
  if (row.targetType === "url") {
    const title = row.label ?? row.url ?? ""
    return { missing: false, title }
  }
  if (!row.targetId) return { missing: true, title: "" }
  if (row.targetType === "project") {
    const [target] = await db
      .select({ name: project.name })
      .from(project)
      .where(
        and(
          eq(project.id, row.targetId),
          and(eq(project.workspaceId, workspaceId), isNull(project.deletedAt)),
        ),
      )
      .limit(1)
    return target
      ? { missing: false, title: target.name }
      : { missing: true, title: "" }
  }
  if (row.targetType === "initiative") {
    const [target] = await db
      .select({ name: initiative.name })
      .from(initiative)
      .where(
        and(
          eq(initiative.id, row.targetId),
          eq(initiative.workspaceId, workspaceId),
        ),
      )
      .limit(1)
    return target
      ? { missing: false, title: target.name }
      : { missing: true, title: "" }
  }
  if (row.targetType === "milestone") {
    const [target] = await db
      .select({ name: milestone.name, projectId: milestone.projectId })
      .from(milestone)
      .where(
        and(
          eq(milestone.id, row.targetId),
          eq(milestone.workspaceId, workspaceId),
          projectIsLive(workspaceId, sql`${milestone.projectId}`),
        ),
      )
      .limit(1)
    return target
      ? { missing: false, projectId: target.projectId, title: target.name }
      : { missing: true, projectId: null, title: "" }
  }
  if (row.targetType === "issue") {
    // A trashed issue resolves as the missing target: the link is preserved
    // (and comes back with the restore) but the preview never exposes the
    // trashed title.
    const [target] = await db
      .select({ key: issue.key, title: issue.title })
      .from(issue)
      .where(
        and(
          eq(issue.id, row.targetId),
          eq(issue.workspaceId, workspaceId),
          isNull(issue.deletedAt),
        ),
      )
      .limit(1)
    return target
      ? { missing: false, title: `${target.key} · ${target.title}` }
      : { missing: true, title: "" }
  }
  if (row.targetType === "intake") {
    const [target] = await db
      .select({ title: intake.title })
      .from(intake)
      .where(
        and(eq(intake.id, row.targetId), eq(intake.workspaceId, workspaceId)),
      )
      .limit(1)
    return target
      ? { missing: false, title: target.title }
      : { missing: true, title: "" }
  }
  if (row.targetType === "agent_run") {
    const [target] = await db
      .select({ prompt: agentRun.prompt })
      .from(agentRun)
      .where(
        and(
          eq(agentRun.id, row.targetId),
          eq(agentRun.workspaceId, workspaceId),
        ),
      )
      .limit(1)
    const prompt = target ? redactForAudit(target.prompt) : ""
    return target
      ? { missing: false, title: typeof prompt === "string" ? prompt : "" }
      : { missing: true, title: "" }
  }
  if (row.targetType === "activity_event") {
    const [target] = await db
      .select({ type: activityEvent.type })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.id, row.targetId),
          eq(activityEvent.workspaceId, workspaceId),
        ),
      )
      .limit(1)
    return target
      ? { missing: false, title: target.type }
      : { missing: true, title: "" }
  }
  return { missing: true, title: "" }
}

async function loadArtifactLinks(
  db: AppDatabase,
  workspaceId: string,
  artifactId: string,
): Promise<ArtifactLinkView[]> {
  const links = await db
    .select()
    .from(artifactLink)
    .where(
      and(
        eq(artifactLink.artifactId, artifactId),
        eq(artifactLink.workspaceId, workspaceId),
      ),
    )
    .orderBy(asc(artifactLink.createdAt), asc(artifactLink.id))
  return Promise.all(
    links.map(async (link) => {
      const resolved = await resolveLinkTitle(db, workspaceId, link)
      return {
        createdAt: link.createdAt,
        id: link.id,
        label: link.label,
        missing: resolved.missing,
        ...(link.targetType === "milestone"
          ? { projectId: resolved.projectId ?? null }
          : {}),
        targetId: link.targetId,
        targetType: link.targetType,
        title: resolved.title,
        url: link.url,
      }
    }),
  )
}

export async function getArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  artifactId: string,
): Promise<ArtifactDetail> {
  const [row] = await db
    .select({
      artifact,
      ownerId: user.id,
      ownerImage: user.image,
      ownerKind: user.kind,
      ownerName: user.name,
    })
    .from(artifact)
    .leftJoin(user, eq(artifact.ownerUserId, user.id))
    .where(
      and(
        eq(artifact.id, artifactId),
        eq(artifact.workspaceId, actor.workspaceId),
        isNull(artifact.deletedAt),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError("errors.artifact.notFound")
  const [links] = await Promise.all([
    loadArtifactLinks(db, actor.workspaceId, artifactId),
  ])
  return {
    bodyMarkdown: row.artifact.bodyMarkdown,
    bodyMarkdownHash: await contentHash(row.artifact.bodyMarkdown),
    createdAt: row.artifact.createdAt,
    createdByUserId: row.artifact.createdByUserId,
    currentVersion: row.artifact.currentVersion,
    fields: parseFields(row.artifact.fieldsJson),
    id: row.artifact.id,
    kind: row.artifact.kind as ArtifactKind,
    links,
    owner:
      row.ownerId && row.ownerName
        ? {
            id: row.ownerId,
            image: row.ownerImage,
            kind: row.ownerKind,
            name: row.ownerName,
          }
        : null,
    ownerUserId: row.artifact.ownerUserId,
    sourceTemplate: row.artifact.sourceTemplate,
    status: row.artifact.status as ArtifactStatus,
    templateVersion: row.artifact.templateVersion,
    title: row.artifact.title,
    updatedAt: row.artifact.updatedAt,
    workspaceId: row.artifact.workspaceId,
  }
}

function normalizeKind(value: string): ArtifactKind {
  if (!isArtifactKind(value)) {
    throw new ValidationError("errors.artifact.invalidKind")
  }
  return value
}

function normalizeStatus(value: string): ArtifactStatus {
  if (!isArtifactStatus(value)) {
    throw new ValidationError("errors.artifact.invalidStatus")
  }
  return value
}

type NormalizedLink = {
  label: string | null
  targetId: string | null
  targetKey: string
  targetType: string
  url: string | null
}

async function normalizeLink(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { target: ArtifactLinkInput["target"] },
): Promise<NormalizedLink> {
  if (input.target.type === "url") {
    let url: string
    try {
      url = normalizeExternalUrl(input.target.url)
    } catch (error) {
      if (error instanceof ExternalUrlError) {
        throw new ValidationError("errors.artifact.urlInvalid")
      }
      throw error
    }
    const trimmedLabel = input.target.label?.trim() ?? ""
    if (trimmedLabel.length > 200) {
      throw new ValidationError("errors.artifact.labelTooLong")
    }
    return {
      label: trimmedLabel || null,
      targetId: null,
      targetKey: url,
      targetType: "url",
      url,
    }
  }
  const { id, type } = input.target
  let targetExists = false
  if (type === "project") {
    const [target] = await db
      .select({ id: project.id, deletedAt: project.deletedAt })
      .from(project)
      .where(
        and(eq(project.id, id), eq(project.workspaceId, actor.workspaceId)),
      )
      .limit(1)
    if (target?.deletedAt !== null && target !== undefined)
      throw new ValidationError("errors.project.deleted")
    targetExists = Boolean(target)
  } else if (type === "initiative") {
    const [target] = await db
      .select({ id: initiative.id })
      .from(initiative)
      .where(
        and(
          eq(initiative.id, id),
          eq(initiative.workspaceId, actor.workspaceId),
        ),
      )
      .limit(1)
    targetExists = Boolean(target)
  } else if (type === "issue") {
    const [target] = await db
      .select({ id: issue.id })
      .from(issue)
      .where(and(eq(issue.id, id), eq(issue.workspaceId, actor.workspaceId)))
      .limit(1)
    targetExists = Boolean(target)
  } else if (type === "milestone") {
    const [target] = await db
      .select({ id: milestone.id, projectId: milestone.projectId })
      .from(milestone)
      .where(
        and(eq(milestone.id, id), eq(milestone.workspaceId, actor.workspaceId)),
      )
      .limit(1)
    if (target)
      await assertProjectLive(
        db,
        actor,
        target.projectId,
        "errors.artifact.linkTargetNotFound",
      )
    targetExists = Boolean(target)
  } else if (type === "intake") {
    const [target] = await db
      .select({ id: intake.id })
      .from(intake)
      .where(and(eq(intake.id, id), eq(intake.workspaceId, actor.workspaceId)))
      .limit(1)
    targetExists = Boolean(target)
  } else if (type === "agent_run") {
    const [target] = await db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(
        and(eq(agentRun.id, id), eq(agentRun.workspaceId, actor.workspaceId)),
      )
      .limit(1)
    targetExists = Boolean(target)
  } else if (type === "activity_event") {
    const [target] = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.id, id),
          eq(activityEvent.workspaceId, actor.workspaceId),
        ),
      )
      .limit(1)
    targetExists = Boolean(target)
  }
  if (!targetExists) {
    throw new ValidationError("errors.artifact.linkTargetNotFound")
  }
  return {
    label: null,
    targetId: id,
    targetKey: id,
    targetType: type,
    url: null,
  }
}

function linkProjectLive(
  actor: WorkspaceActor,
  link: NormalizedLink,
): SQL | undefined {
  if (link.targetType === "project" && link.targetId)
    return projectIsLive(actor.workspaceId, link.targetId)
  if (link.targetType === "milestone" && link.targetId)
    return projectIsLive(
      actor.workspaceId,
      sql`(select m.projectId from ${milestone} as m where m.id = ${link.targetId} and m.workspaceId = ${actor.workspaceId})`,
    )
  return undefined
}

function unlinkProjectAllowed(
  actor: WorkspaceActor,
  link: NormalizedLink,
): SQL | undefined {
  if (link.targetType === "project" && link.targetId)
    return sql`not exists (select 1 from ${project} as p where p.id = ${link.targetId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is not null)`
  if (link.targetType === "milestone" && link.targetId)
    return sql`not exists (select 1 from ${milestone} as m inner join ${project} as p on p.id = m.projectId and p.workspaceId = m.workspaceId where m.id = ${link.targetId} and m.workspaceId = ${actor.workspaceId} and p.deletedAt is not null)`
  return undefined
}

function linkEventPayload(linkId: string, link: NormalizedLink) {
  return {
    linkId,
    ...(link.targetId ? { targetId: link.targetId } : {}),
    targetType: link.targetType,
  }
}

function activityInsert(
  db: AppDatabase,
  actor: WorkspaceActor,
  now: Date,
  artifactId: string,
  type: string,
  payload: unknown,
) {
  return activityWhen(
    db,
    {
      actor,
      now,
      target: { id: artifactId, type: artifactTargetType },
      type,
    },
    artifact,
    and(
      eq(artifact.id, artifactId),
      eq(artifact.workspaceId, actor.workspaceId),
    ) as SQL,
    { payload: payloadValue(payload) },
  )
}

type CreateArtifactInput = {
  bodyMarkdown?: string
  fields?: Record<string, unknown>
  kind: string
  links?: ArtifactLinkInput[]
  now?: Date
  ownerUserId?: string
  sourceTemplate?: string | null
  status?: string
  templateVersion?: string | null
  title: string
}

export async function createArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: CreateArtifactInput,
): Promise<ArtifactDetail> {
  const plan = await prepareArtifactCreate(db, actor, input)
  let results: unknown[]
  try {
    results = await runAtomic(db, plan.statements)
  } catch (error) {
    return plan.rethrow(error)
  }
  return plan.finish(results)
}

export async function prepareArtifactCreate(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: CreateArtifactInput,
): Promise<PreparedWrite<ArtifactDetail>> {
  assertWorkspaceWrite(actor)
  const kind = normalizeKind(input.kind)
  const title = normalizeTitle(input.title)
  const bodyMarkdown = normalizeArtifactBody(input.bodyMarkdown ?? "")
  const fieldsJson = stableFieldsJson(input.fields ?? {})
  const status = normalizeStatus(input.status ?? "draft")
  const ownerUserId = input.ownerUserId ?? actor.userId
  await assertOwnerInWorkspace(db, actor.workspaceId, ownerUserId)
  const links = await Promise.all(
    (input.links ?? []).map((link) => normalizeLink(db, actor, link)),
  )
  const linkKeys = new Set<string>()
  for (const link of links) {
    const key = `${link.targetType}\u0000${link.targetKey}`
    if (linkKeys.has(key)) {
      throw new ValidationError("errors.artifact.linkDuplicate")
    }
    linkKeys.add(key)
  }

  const now = input.now ?? new Date()
  const id = generateId()
  const versionId = generateId()
  const statements: AtomicStatement[] = [
    insertWhen(
      db,
      artifact,
      {
        bodyMarkdown,
        createdAt: now,
        createdByUserId: actor.userId,
        currentVersion: 1,
        deletedAt: null,
        deletedByUserId: null,
        fieldsJson,
        id,
        kind,
        ownerUserId,
        sourceTemplate: input.sourceTemplate ?? null,
        status,
        templateVersion: input.templateVersion ?? null,
        title,
        updatedAt: now,
        workspaceId: actor.workspaceId,
      },
      workspaceMembership,
      and(
        eq(workspaceMembership.userId, actor.userId),
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        ...links.map((link) => linkProjectLive(actor, link)),
      ) as SQL,
    ),
    db.insert(artifactVersion).values({
      actorCredentialId: actor.credentialId ?? null,
      actorKind: actor.kind,
      actorUserId: actor.userId,
      artifactId: id,
      bodyMarkdown,
      createdAt: now,
      fieldsJson,
      id: versionId,
      title,
      version: 1,
      workspaceId: actor.workspaceId,
    }),
    activityInsert(db, actor, now, id, "artifact.created", {
      kind,
      version: 1,
    }),
  ]
  for (const link of links) {
    const linkId = generateId()
    statements.push(
      insertWhen(
        db,
        artifactLink,
        {
          artifactId: id,
          createdAt: now,
          createdByUserId: actor.userId,
          id: linkId,
          label: link.label,
          targetId: link.targetId,
          targetKey: link.targetKey,
          targetType: link.targetType,
          url: link.url,
          workspaceId: actor.workspaceId,
        },
        artifact,
        and(
          eq(artifact.id, id),
          eq(artifact.workspaceId, actor.workspaceId),
        ) as SQL,
      ),
      activityInsert(
        db,
        actor,
        now,
        id,
        "artifact.linked",
        linkEventPayload(linkId, link),
      ),
    )
  }
  const diagnose = async () => {
    for (const link of input.links ?? []) await normalizeLink(db, actor, link)
  }
  return {
    id,
    statements,
    succeeded: sql`exists (select 1 from ${artifact} where ${artifact.id} = ${id} and ${artifact.workspaceId} = ${actor.workspaceId} and ${artifact.currentVersion} = 1 and ${artifact.deletedAt} is null)`,
    diagnose,
    finish: async () => getArtifact(db, actor, id),
    rethrow: async (error) => {
      await diagnose()
      if (isUniqueViolation(error)) {
        throw new ValidationError("errors.artifact.linkDuplicate")
      }
      throw error
    },
  }
}

export type UpdateArtifactInput = {
  artifactId: string
  bodyMarkdown?: string
  /**
   * The SHA-256 of the body the caller read (the detail's
   * `bodyMarkdownHash`). A body-changing update carrying it lands only
   * while it still names the stored body; a body-changing update without
   * it (a caller from before the base existed) lands only while the stored
   * body still is the one the current version publishes.
   */
  expectedBodyMarkdownHash?: string
  expectedVersion?: number
  fields?: Record<string, unknown>
  kind?: string
  now?: Date
  ownerUserId?: string | null
  status?: string
  title?: string
}

export async function updateArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: UpdateArtifactInput,
): Promise<ArtifactDetail> {
  const plan = await prepareArtifactUpdate(db, actor, input)
  let results: unknown[]
  try {
    results = plan.statements.length ? await runAtomic(db, plan.statements) : []
  } catch (error) {
    return plan.rethrow(error)
  }
  return plan.finish(results)
}

export async function prepareArtifactUpdate(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: UpdateArtifactInput,
): Promise<PreparedWrite<ArtifactDetail>> {
  assertWorkspaceWrite(actor)
  const current = await loadArtifactRow(db, actor, input.artifactId)
  if (
    input.expectedVersion !== undefined &&
    input.expectedVersion !== current.currentVersion
  ) {
    throw versionConflict()
  }

  // The body base (CIN-89, ADR 0006 decision 4): a body-changing write
  // must prove which body it was written against, because a collab
  // checkpoint can move the body under the same currentVersion. A caller
  // that read the base re-presents it; a caller from before the base
  // existed keeps working only while the stored body still is the one the
  // version it references published (any divergence, from the room or from
  // history, conflicts instead of silently overwriting).
  const bodyRequested = input.bodyMarkdown !== undefined
  if (bodyRequested) {
    if (input.expectedBodyMarkdownHash !== undefined) {
      if (
        (await contentHash(current.bodyMarkdown)) !==
        input.expectedBodyMarkdownHash
      ) {
        throw versionConflict()
      }
    } else {
      const [recorded] = await db
        .select({ bodyMarkdown: artifactVersion.bodyMarkdown })
        .from(artifactVersion)
        .where(
          and(
            eq(artifactVersion.artifactId, current.id),
            eq(artifactVersion.version, current.currentVersion),
          ),
        )
        .limit(1)
      if (
        recorded === undefined ||
        recorded.bodyMarkdown !== current.bodyMarkdown
      )
        throw versionConflict()
    }
  }

  const title =
    input.title === undefined ? current.title : normalizeTitle(input.title)
  const bodyMarkdown =
    input.bodyMarkdown === undefined
      ? current.bodyMarkdown
      : normalizeArtifactBody(input.bodyMarkdown)
  const fieldsJson =
    input.fields === undefined
      ? current.fieldsJson
      : stableFieldsJson(input.fields)
  const kind =
    input.kind === undefined ? current.kind : normalizeKind(input.kind)
  const status =
    input.status === undefined ? current.status : normalizeStatus(input.status)
  const ownerUserId =
    input.ownerUserId === undefined ? current.ownerUserId : input.ownerUserId
  if (input.ownerUserId !== undefined && ownerUserId) {
    await assertOwnerInWorkspace(db, actor.workspaceId, ownerUserId)
  }

  const equivalent = and(
    eq(artifact.id, current.id),
    eq(artifact.workspaceId, actor.workspaceId),
    isNull(artifact.deletedAt),
    eq(artifact.title, title),
    eq(artifact.bodyMarkdown, bodyMarkdown),
    eq(artifact.fieldsJson, fieldsJson),
    eq(artifact.kind, kind),
    eq(artifact.status, status),
    ownerUserId === null
      ? isNull(artifact.ownerUserId)
      : eq(artifact.ownerUserId, ownerUserId),
  ) as SQL
  const succeeded = sql`exists (select 1 from ${artifact} where ${equivalent})`
  const diagnose = async () => {
    const latest = await loadArtifactRow(db, actor, current.id)
    const [same] = await db
      .select({ id: artifact.id })
      .from(artifact)
      .where(equivalent)
      .limit(1)
    if (
      !same &&
      (latest.currentVersion !== current.currentVersion ||
        latest.updatedAt.getTime() !== current.updatedAt.getTime())
    )
      throw versionConflict()
  }
  const changed: ("title" | "body" | "fields" | "kind")[] = []
  if (title !== current.title) changed.push("title")
  if (bodyMarkdown !== current.bodyMarkdown) changed.push("body")
  if (fieldsJson !== current.fieldsJson) changed.push("fields")
  if (kind !== current.kind) changed.push("kind")
  const statusChanged = status !== current.status
  const ownerChanged = ownerUserId !== current.ownerUserId
  if (changed.length === 0 && !statusChanged && !ownerChanged) {
    return {
      id: current.id,
      statements: [],
      succeeded,
      diagnose,
      finish: async () => getArtifact(db, actor, current.id),
      rethrow: async (error) => {
        throw error
      },
    }
  }

  const now = input.now ?? new Date()
  const updatedAt = nextUpdatedAt(now, current.updatedAt)
  // Body-changing writes carry the body read into the batch guard itself:
  // a move between the read and this batch (a room checkpoint included)
  // fails here, not merely before it. Metadata-only writes keep the
  // version/time CAS and are never blocked by text changes.
  let currentWhere = eventWhere(
    current.id,
    actor.workspaceId,
    current.currentVersion,
    current.updatedAt,
  )
  if (bodyRequested) {
    currentWhere = and(
      currentWhere,
      eq(artifact.bodyMarkdown, current.bodyMarkdown),
    ) as SQL
  }
  const newVersion = current.currentVersion + (changed.length > 0 ? 1 : 0)
  const claims = [] as ReturnType<typeof claimEvent>[]
  if (changed.length > 0) {
    claims.push(
      claimEvent(
        db,
        {
          actor,
          now,
          target: { id: current.id, type: artifactTargetType },
          type: "artifact.updated",
        },
        artifact,
        currentWhere,
        {
          payload: payloadValue({ changed, version: newVersion }),
        },
      ),
    )
  }
  if (statusChanged) {
    claims.push(
      claimEvent(
        db,
        {
          actor,
          now,
          target: { id: current.id, type: artifactTargetType },
          type: "artifact.status_changed",
        },
        artifact,
        currentWhere,
        {
          payload: payloadValue({ from: current.status, to: status }),
        },
      ),
    )
  }
  if (ownerChanged) {
    claims.push(
      claimEvent(
        db,
        {
          actor,
          now,
          target: { id: current.id, type: artifactTargetType },
          type: "artifact.owner_changed",
        },
        artifact,
        currentWhere,
        {
          payload: payloadValue({ from: current.ownerUserId, to: ownerUserId }),
        },
      ),
    )
  }
  const primaryClaim = claims[0]
  if (!primaryClaim) throw new Error("artifact update without changes")
  const statementList: AtomicStatement[] = claims.map((claim) => claim.insert)
  statementList.push(
    db
      .update(artifact)
      .set({
        bodyMarkdown,
        currentVersion: newVersion,
        fieldsJson,
        kind,
        ownerUserId,
        status,
        title,
        updatedAt,
      })
      .where(and(currentWhere, primaryClaim.claimed)),
  )
  if (changed.length > 0) {
    statementList.push(
      insertWhen(
        db,
        artifactVersion,
        {
          actorCredentialId: actor.credentialId ?? null,
          actorKind: actor.kind,
          actorUserId: actor.userId,
          artifactId: current.id,
          bodyMarkdown,
          createdAt: now,
          fieldsJson,
          id: generateId(),
          title,
          version: newVersion,
          workspaceId: actor.workspaceId,
        },
        artifact,
        and(
          eq(artifact.id, current.id),
          eq(artifact.workspaceId, actor.workspaceId),
          eq(artifact.currentVersion, newVersion),
          eq(artifact.updatedAt, updatedAt),
          primaryClaim.claimed,
        ) as SQL,
      ),
    )
  }
  for (const claim of claims) statementList.push(...claim.notify)
  return {
    id: current.id,
    statements: statementList,
    succeeded,
    diagnose,
    rethrow: async (error) => {
      throw error
    },
    finish: async () => {
      const won = await db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.id, primaryClaim.id))
        .limit(1)
      if (!won[0]) {
        const latest = await loadArtifactRow(db, actor, current.id)
        if (
          latest.title === title &&
          latest.bodyMarkdown === bodyMarkdown &&
          latest.fieldsJson === fieldsJson &&
          latest.kind === kind &&
          latest.status === status &&
          latest.ownerUserId === ownerUserId
        ) {
          return getArtifact(db, actor, current.id)
        }
        // Another write won the claim between our read and our batch: same
        // answer as a stale expectedVersion, so callers handle one conflict.
        throw versionConflict()
      }
      return getArtifact(db, actor, current.id)
    },
  }
}

function versionConflict() {
  return new AppError("errors.artifact.versionConflict", "CONFLICT", 409)
}

function encodeCursor(updatedAt: Date, id: string) {
  return Buffer.from(`${updatedAt.getTime()}:${id}`).toString("base64url")
}

function decodeCursor(value: string) {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8")
    const separator = decoded.indexOf(":")
    const updatedAtMs = Number(decoded.slice(0, separator))
    const id = decoded.slice(separator + 1)
    if (
      separator < 1 ||
      !Number.isSafeInteger(updatedAtMs) ||
      updatedAtMs < 0 ||
      !id ||
      encodeCursor(new Date(updatedAtMs), id) !== value
    ) {
      throw new Error("invalid cursor")
    }
    return { id, updatedAt: new Date(updatedAtMs) }
  } catch {
    throw new ValidationError("errors.common.unknown")
  }
}

export async function listArtifacts(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: {
    cursor?: string
    deleted?: boolean
    field?: ArtifactFieldFilter
    initiativeId?: string
    intakeId?: string
    agentRunId?: string
    issueId?: string
    kind?: string
    limit?: number
    milestoneId?: string
    projectId?: string
    query?: string
    status?: string
  } = {},
): Promise<{ items: ArtifactSummary[]; nextCursor: string | null }> {
  if (input.field && !isArtifactFieldFilterWithinLimit(input.field)) {
    throw new ValidationError("errors.artifact.fieldsInvalid")
  }
  const conditions: SQL[] = [eq(artifact.workspaceId, actor.workspaceId)]
  conditions.push(
    input.deleted === true
      ? isNotNull(artifact.deletedAt)
      : isNull(artifact.deletedAt),
  )
  if (input.kind !== undefined) {
    conditions.push(eq(artifact.kind, normalizeKind(input.kind)))
  }
  if (input.status !== undefined) {
    conditions.push(eq(artifact.status, normalizeStatus(input.status)))
  } else if (input.deleted !== true) {
    conditions.push(sql`${artifact.status} <> 'archived'`)
  }
  if (input.query !== undefined && input.query.length > 0) {
    // `%` and `_` typed by the user are literal characters, not wildcards.
    const escaped = input.query.replace(/[\\%_]/g, "\\$&")
    conditions.push(sql`${artifact.title} LIKE ${`%${escaped}%`} ESCAPE '\\'`)
  }
  const targetFilter = [
    ["project", input.projectId],
    ["initiative", input.initiativeId],
    ["issue", input.issueId],
    ["milestone", input.milestoneId],
    ["intake", input.intakeId],
    ["agent_run", input.agentRunId],
  ] as const
  for (const [targetType, targetId] of targetFilter) {
    if (targetId === undefined) continue
    conditions.push(
      exists(
        db
          .select({ id: artifactLink.id })
          .from(artifactLink)
          .where(
            and(
              eq(artifactLink.artifactId, artifact.id),
              eq(artifactLink.workspaceId, actor.workspaceId),
              eq(artifactLink.targetType, targetType),
              eq(artifactLink.targetId, targetId),
            ),
          ),
      ),
    )
  }
  if (input.field) {
    const value = input.field.value
    const typeCondition =
      value === null
        ? sql`artifact_field_filter.type = 'null'`
        : typeof value === "string"
          ? sql`artifact_field_filter.type = 'text'`
          : typeof value === "boolean"
            ? sql`artifact_field_filter.type = ${value ? "true" : "false"}`
            : sql`artifact_field_filter.type IN ('integer', 'real')`
    const valueCondition =
      value === null
        ? sql`artifact_field_filter.value IS NULL`
        : sql`artifact_field_filter.value = ${
            typeof value === "boolean" ? Number(value) : value
          }`
    conditions.push(sql`EXISTS (
      SELECT 1
      FROM json_each(${artifact.fieldsJson}) AS artifact_field_filter
      WHERE artifact_field_filter.key = ${input.field.key}
        AND ${typeCondition}
        AND ${valueCondition}
    )`)
  }
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor)
    conditions.push(
      or(
        lt(artifact.updatedAt, cursor.updatedAt),
        and(
          eq(artifact.updatedAt, cursor.updatedAt),
          lt(artifact.id, cursor.id),
        ),
      ) as SQL,
    )
  }

  const requestedLimit = input.limit ?? 50
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(100, Math.floor(requestedLimit)))
    : 50
  const rows = await db
    .select({
      artifact,
      ownerId: user.id,
      ownerImage: user.image,
      ownerKind: user.kind,
      ownerName: user.name,
    })
    .from(artifact)
    .leftJoin(user, eq(artifact.ownerUserId, user.id))
    .where(and(...conditions))
    .orderBy(desc(artifact.updatedAt), desc(artifact.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const artifactIds = page.map((row) => row.artifact.id)
  const projectRows = artifactIds.length
    ? await db
        .select({
          artifactId: artifactLink.artifactId,
          id: project.id,
          name: project.name,
        })
        .from(artifactLink)
        .innerJoin(
          project,
          and(
            eq(project.id, artifactLink.targetId),
            and(
              eq(project.workspaceId, actor.workspaceId),
              isNull(project.deletedAt),
            ),
          ),
        )
        .where(
          and(
            eq(artifactLink.workspaceId, actor.workspaceId),
            eq(artifactLink.targetType, "project"),
            inArray(artifactLink.artifactId, artifactIds),
          ),
        )
        .orderBy(asc(project.name), asc(project.id))
    : []
  const projectsByArtifact = new Map<string, { id: string; name: string }[]>()
  for (const item of projectRows) {
    const projects = projectsByArtifact.get(item.artifactId) ?? []
    projects.push({ id: item.id, name: item.name })
    projectsByArtifact.set(item.artifactId, projects)
  }
  const items = page.map(
    ({ artifact: row, ownerId, ownerName, ownerImage, ownerKind }) => ({
      currentVersion: row.currentVersion,
      id: row.id,
      kind: row.kind as ArtifactKind,
      owner:
        ownerId && ownerName
          ? { id: ownerId, image: ownerImage, kind: ownerKind, name: ownerName }
          : null,
      projects: projectsByArtifact.get(row.id) ?? [],
      status: row.status as ArtifactStatus,
      title: row.title,
      updatedAt: row.updatedAt,
    }),
  )
  const last = page.at(-1)?.artifact
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
  }
}

async function changeArtifactDeletion(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { artifactId: string; deleted: boolean; now?: Date },
): Promise<void> {
  assertWorkspaceWrite(actor)
  const current = await loadArtifactRow(db, actor, input.artifactId, true)
  if (input.deleted === (current.deletedAt !== null)) {
    throw new NotFoundError("errors.artifact.notFound")
  }
  const now = input.now ?? new Date()
  const updatedAt = nextUpdatedAt(now, current.updatedAt)
  const currentWhere = and(
    eventWhere(
      current.id,
      actor.workspaceId,
      current.currentVersion,
      current.updatedAt,
    ),
    input.deleted ? isNull(artifact.deletedAt) : isNotNull(artifact.deletedAt),
  ) as SQL
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      target: { id: current.id, type: artifactTargetType },
      type: input.deleted ? "artifact.deleted" : "artifact.restored",
    },
    artifact,
    currentWhere,
    { payload: payloadValue({ version: current.currentVersion }) },
  )
  await runAtomic(db, [
    claim.insert,
    db
      .update(artifact)
      .set({
        deletedAt: input.deleted ? now : null,
        deletedByUserId: input.deleted ? actor.userId : null,
        updatedAt,
      })
      .where(and(currentWhere, claim.claimed)),
    ...claim.notify,
  ])
  const event = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.id, claim.id))
    .limit(1)
  if (!event[0]) throw versionConflict()
}

export function trashArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { artifactId: string; now?: Date },
): Promise<void> {
  return changeArtifactDeletion(db, actor, { ...input, deleted: true })
}

export function restoreArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { artifactId: string; now?: Date },
): Promise<void> {
  return changeArtifactDeletion(db, actor, { ...input, deleted: false })
}

export async function listArtifactVersions(
  db: AppDatabase,
  actor: WorkspaceActor,
  artifactId: string,
): Promise<ArtifactVersionSummary[]> {
  await loadArtifactRow(db, actor, artifactId)
  const rows = await db
    .select({
      actorKind: artifactVersion.actorKind,
      actorUserId: artifactVersion.actorUserId,
      createdAt: artifactVersion.createdAt,
      name: user.name,
      title: artifactVersion.title,
      version: artifactVersion.version,
    })
    .from(artifactVersion)
    .leftJoin(user, eq(artifactVersion.actorUserId, user.id))
    .where(
      and(
        eq(artifactVersion.artifactId, artifactId),
        eq(artifactVersion.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(desc(artifactVersion.version))
  return rows.map((row) => ({
    actor: { id: row.actorUserId, kind: row.actorKind, name: row.name },
    createdAt: row.createdAt,
    title: row.title,
    version: row.version,
  }))
}

export async function getArtifactVersion(
  db: AppDatabase,
  actor: WorkspaceActor,
  artifactId: string,
  version: number,
): Promise<ArtifactVersionDetail> {
  await loadArtifactRow(db, actor, artifactId)
  const [row] = await db
    .select({
      actorKind: artifactVersion.actorKind,
      actorUserId: artifactVersion.actorUserId,
      artifactId: artifactVersion.artifactId,
      bodyMarkdown: artifactVersion.bodyMarkdown,
      createdAt: artifactVersion.createdAt,
      fieldsJson: artifactVersion.fieldsJson,
      id: artifactVersion.id,
      name: user.name,
      title: artifactVersion.title,
      version: artifactVersion.version,
      workspaceId: artifactVersion.workspaceId,
    })
    .from(artifactVersion)
    .leftJoin(user, eq(artifactVersion.actorUserId, user.id))
    .where(
      and(
        eq(artifactVersion.artifactId, artifactId),
        eq(artifactVersion.workspaceId, actor.workspaceId),
        eq(artifactVersion.version, version),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError("errors.artifact.notFound")
  return {
    actor: { id: row.actorUserId, kind: row.actorKind, name: row.name },
    actorUserId: row.actorUserId,
    artifactId: row.artifactId,
    bodyMarkdown: row.bodyMarkdown,
    createdAt: row.createdAt,
    fields: parseFields(row.fieldsJson),
    id: row.id,
    title: row.title,
    version: row.version,
    workspaceId: row.workspaceId,
  }
}

export async function linkArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { artifactId: string; target: ArtifactLinkInput["target"] },
): Promise<ArtifactLinkView> {
  assertWorkspaceWrite(actor)
  const current = await loadArtifactRow(db, actor, input.artifactId)
  const normalized = await normalizeLink(db, actor, { target: input.target })
  const duplicate = await db.query.artifactLink.findFirst({
    columns: { id: true },
    where: and(
      eq(artifactLink.artifactId, current.id),
      eq(artifactLink.workspaceId, actor.workspaceId),
      eq(artifactLink.targetType, normalized.targetType),
      eq(artifactLink.targetKey, normalized.targetKey),
    ),
  })
  if (duplicate) throw new ValidationError("errors.artifact.linkDuplicate")

  const now = new Date()
  const updatedAt = nextUpdatedAt(now, current.updatedAt)
  const linkId = generateId()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      target: { id: current.id, type: artifactTargetType },
      type: "artifact.linked",
    },
    artifact,
    and(
      eventWhere(
        current.id,
        actor.workspaceId,
        current.currentVersion,
        current.updatedAt,
      ),
      linkProjectLive(actor, normalized),
    ) as SQL,
    { payload: payloadValue(linkEventPayload(linkId, normalized)) },
  )
  try {
    await runAtomic(db, [
      claim.insert,
      db
        .update(artifact)
        .set({ updatedAt })
        .where(
          and(
            eventWhere(
              current.id,
              actor.workspaceId,
              current.currentVersion,
              current.updatedAt,
            ),
            claim.claimed,
          ),
        ),
      insertWhen(
        db,
        artifactLink,
        {
          artifactId: current.id,
          createdAt: now,
          createdByUserId: actor.userId,
          id: linkId,
          label: normalized.label,
          targetId: normalized.targetId,
          targetKey: normalized.targetKey,
          targetType: normalized.targetType,
          url: normalized.url,
          workspaceId: actor.workspaceId,
        },
        artifact,
        and(
          eq(artifact.id, current.id),
          eq(artifact.workspaceId, actor.workspaceId),
          eq(artifact.updatedAt, updatedAt),
          claim.claimed,
        ) as SQL,
      ),
      ...claim.notify,
    ])
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ValidationError("errors.artifact.linkDuplicate")
    }
    throw error
  }
  const event = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.id, claim.id))
    .limit(1)
  if (!event[0]) {
    await normalizeLink(db, actor, { target: input.target })
    if (normalized.targetType === "project" && normalized.targetId)
      await assertProjectLive(db, actor, normalized.targetId)
    const existing = await db.query.artifactLink.findFirst({
      columns: { id: true },
      where: and(
        eq(artifactLink.artifactId, current.id),
        eq(artifactLink.workspaceId, actor.workspaceId),
        eq(artifactLink.targetType, normalized.targetType),
        eq(artifactLink.targetKey, normalized.targetKey),
      ),
    })
    if (existing) throw new ValidationError("errors.artifact.linkDuplicate")
    throw versionConflict()
  }
  const detail = await getArtifact(db, actor, current.id)
  const result = detail.links.find((link) => link.id === linkId)
  if (!result) throw versionConflict()
  return result
}

export async function unlinkArtifact(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { artifactId: string; linkId: string },
): Promise<void> {
  assertWorkspaceWrite(actor)
  const current = await loadArtifactRow(db, actor, input.artifactId)
  const [link] = await db
    .select()
    .from(artifactLink)
    .where(
      and(
        eq(artifactLink.id, input.linkId),
        eq(artifactLink.artifactId, current.id),
        eq(artifactLink.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  if (!link) throw new NotFoundError("errors.artifact.notFound")
  const normalized: NormalizedLink = {
    label: link.label,
    targetId: link.targetId,
    targetKey: link.targetKey,
    targetType: link.targetType,
    url: link.url,
  }
  const projectAllowed = unlinkProjectAllowed(actor, normalized)
  const assertUnlinkProjectAllowed = async () => {
    if (!projectAllowed) return
    const [row] = await db
      .select({ allowed: projectAllowed })
      .from(artifact)
      .where(
        and(
          eq(artifact.id, current.id),
          eq(artifact.workspaceId, actor.workspaceId),
        ),
      )
      .limit(1)
    if (row && !row.allowed) throw new ValidationError("errors.project.deleted")
  }
  await assertUnlinkProjectAllowed()
  const now = new Date()
  const updatedAt = nextUpdatedAt(now, current.updatedAt)
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      target: { id: current.id, type: artifactTargetType },
      type: "artifact.unlinked",
    },
    artifact,
    and(
      eventWhere(
        current.id,
        actor.workspaceId,
        current.currentVersion,
        current.updatedAt,
      ),
      projectAllowed,
      exists(
        db
          .select({ id: artifactLink.id })
          .from(artifactLink)
          .where(
            and(
              eq(artifactLink.id, link.id),
              eq(artifactLink.artifactId, current.id),
              eq(artifactLink.workspaceId, actor.workspaceId),
            ),
          ),
      ),
    ) as SQL,
    { payload: payloadValue(linkEventPayload(link.id, normalized)) },
  )
  await runAtomic(db, [
    claim.insert,
    db
      .update(artifact)
      .set({ updatedAt })
      .where(
        and(
          eventWhere(
            current.id,
            actor.workspaceId,
            current.currentVersion,
            current.updatedAt,
          ),
          claim.claimed,
        ),
      ),
    db
      .delete(artifactLink)
      .where(
        and(
          eq(artifactLink.id, link.id),
          eq(artifactLink.artifactId, current.id),
          eq(artifactLink.workspaceId, actor.workspaceId),
          claim.claimed,
        ),
      ),
    ...claim.notify,
  ])
  const won = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.id, claim.id))
    .limit(1)
  if (won[0]) return
  await assertUnlinkProjectAllowed()
  // The claim lost to a concurrent write. If the link is already gone,
  // another unlink recorded it; if it is still there, nothing was removed.
  const stillLinked = await db.query.artifactLink.findFirst({
    columns: { id: true },
    where: and(
      eq(artifactLink.id, link.id),
      eq(artifactLink.workspaceId, actor.workspaceId),
    ),
  })
  if (stillLinked) throw versionConflict()
}

/**
 * Resolves the stored link id of an artifact for a target in the same shape
 * `linkArtifact` accepts. URL targets match only after the same
 * normalization and masking `linkArtifact` applies before storing, so the
 * same raw URL that created the link resolves it. Never crosses workspaces:
 * the artifact and its links are loaded through the actor's workspace.
 */
export async function findArtifactLinkByTarget(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { artifactId: string; target: ArtifactLinkInput["target"] },
): Promise<{ linkId: string }> {
  const current = await loadArtifactRow(db, actor, input.artifactId)
  let targetKey: string
  let targetType: string
  if (input.target.type === "url") {
    let url: string
    try {
      url = normalizeExternalUrl(input.target.url)
    } catch (error) {
      if (error instanceof ExternalUrlError) {
        // An unnormalizable URL cannot be a stored link: same answer as a
        // target that was never linked.
        throw new NotFoundError("errors.artifact.notFound")
      }
      throw error
    }
    targetKey = url
    targetType = "url"
  } else {
    targetKey = input.target.id
    targetType = input.target.type
  }
  const [link] = await db
    .select({ id: artifactLink.id })
    .from(artifactLink)
    .where(
      and(
        eq(artifactLink.artifactId, current.id),
        eq(artifactLink.workspaceId, actor.workspaceId),
        eq(artifactLink.targetKey, targetKey),
        eq(artifactLink.targetType, targetType),
      ),
    )
    .limit(1)
  if (!link) throw new NotFoundError("errors.artifact.notFound")
  return { linkId: link.id }
}
