import { Buffer } from "node:buffer"
import { and, desc, eq, exists, lt, or } from "drizzle-orm"
import {
  API_SCOPES,
  type ApiScope,
  fromStoredPermissions,
  isApiScope,
  toStoredPermissions,
} from "@/server/api-scopes"
import {
  AGENT_API_KEY_CONFIG_ID,
  AGENT_API_KEY_MAX_NAME_LENGTH,
} from "@/server/auth/api-key-config"
import {
  apiKeyAuditEvent,
  apikey,
  workspaceMembership,
} from "@/server/db/schema"
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"
import { requireActor } from "./workspace"

/**
 * Issue, list and revoke agent API keys.
 *
 * Goes through commands on purpose: the plugin HTTP endpoints are blocked in
 * `auth-http.ts` because their default would let any session create and list
 * keys. Expiry is mandatory (1–365 days): a credential without a deadline is
 * a credential nobody reviews. The key belongs to the issuing user and is
 * bound to one workspace they are a member of; `resolveApiActor` re-checks
 * that membership on every request.
 */

const MAX_EXPIRES_IN_DAYS = 365
const DAY_IN_MS = 24 * 60 * 60 * 1000
/**
 * Scopes a child key may never hold, even when the caller holds them:
 * `api_keys:write` would let an agent mint a key that mints keys, and
 * `workspaces:write` would let it mint the workspace its parent cannot see.
 */
const PROTECTED_CHILD_SCOPES: readonly string[] = [
  "api_keys:write",
  "workspaces:write",
]
const DEFAULT_AUDIT_LIMIT = 50
const MAX_AUDIT_LIMIT = 100
const INVALID_AUDIT_CURSOR_KEY = "errors.common.unknown"

interface ApiKeyAuditCursor {
  createdAt: Date
  id: string
}

export interface ApiKeyAuditEventItem {
  action: "created" | "revoked"
  createdAt: Date
  id: string
  keyId: string
}

function invalidAuditCursor(): ValidationError {
  return new ValidationError(INVALID_AUDIT_CURSOR_KEY)
}

function decodeAuditCursor(value: string): ApiKeyAuditCursor {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw invalidAuditCursor()

  let decoded: string
  try {
    decoded = Buffer.from(value, "base64url").toString("utf8")
  } catch {
    throw invalidAuditCursor()
  }

  const separator = decoded.indexOf(":")
  if (separator < 1 || separator === decoded.length - 1) {
    throw invalidAuditCursor()
  }
  const timestamp = decoded.slice(0, separator)
  const createdAtMs = Number(timestamp)
  const createdAt = new Date(createdAtMs)
  if (
    !/^-?\d+$/.test(timestamp) ||
    !Number.isSafeInteger(createdAtMs) ||
    !Number.isFinite(createdAt.getTime()) ||
    Buffer.from(`${createdAtMs}:${decoded.slice(separator + 1)}`).toString(
      "base64url",
    ) !== value
  ) {
    throw invalidAuditCursor()
  }
  return { createdAt, id: decoded.slice(separator + 1) }
}

function encodeAuditCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.getTime()}:${id}`).toString("base64url")
}

/** The only slice of the Better Auth api surface these commands depend on. */
export interface ApiKeyIssuer {
  api: {
    createApiKey(input: {
      body: {
        configId: string
        expiresIn: number
        metadata: Record<string, unknown>
        name: string
        permissions: Record<string, string[]>
        userId: string
      }
    }): Promise<{
      createdAt: Date
      expiresAt: Date | null
      id: string
      key: string
      name: string | null
      start: string | null
    }>
  }
}

export type ApiKeyStatus = "active" | "expired"

export interface ApiKeySummary {
  createdAt: Date
  expiresAt: Date | null
  id: string
  lastRequest: Date | null
  name: string | null
  requestCount: number
  scopes: ApiScope[]
  /** First characters, prefix included. The clear key is not recoverable. */
  start: string | null
  status: ApiKeyStatus
  workspaceId: string | null
}

function normalizeKeyName(value: string) {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.apiKey.nameRequired")
  if (name.length > AGENT_API_KEY_MAX_NAME_LENGTH) {
    throw new ValidationError("errors.apiKey.nameTooLong")
  }
  return name
}

function normalizeExpiresInDays(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_EXPIRES_IN_DAYS) {
    throw new ValidationError("errors.apiKey.expiryInvalid")
  }
  return value
}

/**
 * Unknown scopes are dropped; the result keeps the catalog order.
 * A scope that joins the catalog later is not written onto keys already
 * stored: only the pairs present in `permissions` come back.
 */
function normalizeScopes(values: readonly string[]) {
  const requested = new Set(values.filter(isApiScope))
  const scopes = API_SCOPES.filter((scope) => requested.has(scope))
  if (scopes.length === 0) {
    throw new ValidationError("errors.apiKey.scopesRequired")
  }
  return scopes
}

function parseJsonObject(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function toSummary(row: typeof apikey.$inferSelect, now: Date): ApiKeySummary {
  const metadata = parseJsonObject(row.metadata)
  const workspaceId = metadata?.workspaceId
  return {
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    id: row.id,
    lastRequest: row.lastRequest,
    name: row.name,
    requestCount: row.requestCount ?? 0,
    scopes: fromStoredPermissions(parseJsonObject(row.permissions)),
    start: row.start,
    status: row.expiresAt && row.expiresAt <= now ? "expired" : "active",
    workspaceId: typeof workspaceId === "string" ? workspaceId : null,
  }
}

export async function createApiKeyFor(
  db: AppDatabase,
  auth: ApiKeyIssuer,
  input: {
    expiresInDays: number
    name: string
    scopes: readonly string[]
    userId: string
    workspaceId: string
  },
) {
  const name = normalizeKeyName(input.name)
  const expiresInDays = normalizeExpiresInDays(input.expiresInDays)
  const scopes = normalizeScopes(input.scopes)
  if (!input.workspaceId) {
    throw new ValidationError("errors.apiKey.workspaceRequired")
  }
  // Membership is the authorization: a key can only be bound to a workspace
  // the issuer belongs to, and it acts with that member's role.
  const actor = await requireActor(db, {
    userId: input.userId,
    workspaceId: input.workspaceId,
  })

  const created = await auth.api.createApiKey({
    body: {
      configId: AGENT_API_KEY_CONFIG_ID,
      expiresIn: expiresInDays * 24 * 60 * 60,
      metadata: { workspaceId: actor.workspaceId },
      name,
      permissions: toStoredPermissions(scopes),
      userId: actor.userId,
    },
  })

  // The only moment the clear key exists outside the client. After this only
  // the hash and the starting characters remain.
  return {
    createdAt: created.createdAt,
    expiresAt: created.expiresAt,
    id: created.id,
    key: created.key,
    name: created.name,
    scopes,
    start: created.start,
    workspaceId: actor.workspaceId,
  }
}

export async function listApiKeysFor(
  db: AppDatabase,
  userId: string,
  now: Date = new Date(),
): Promise<ApiKeySummary[]> {
  const rows = await db
    .select()
    .from(apikey)
    .where(
      and(
        eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
        eq(apikey.referenceId, userId),
        eq(apikey.enabled, true),
      ),
    )
    .orderBy(desc(apikey.createdAt))
  return rows.map((row) => toSummary(row, now))
}

/**
 * Issues a key on behalf of the accountable agent calling through its own
 * key (M7). The caller is never trusted on its word: the row behind
 * `callerKeyId` must exist, belong to `userId`, be enabled and unexpired,
 * and the child is bounded by it.
 *
 * 1. Every requested scope must be in `callerScopes` (unknown or missing
 *    scopes refuse instead of being dropped, unlike the human path);
 * 2. `api_keys:write` and `workspaces:write` are refused even when the
 *    caller holds them, so the minting power cannot be delegated;
 * 3. the child's expiry cannot pass the caller key's remaining validity
 *    (365-day cap when the caller has none).
 *
 * Everything after the refusals runs `createApiKeyFor`, which re-checks
 * membership for the target workspace and writes the audit row through the
 * same DB triggers the UI path uses. The one-time secret travels in the
 * result exactly once, like the human path.
 */
export async function issueApiKeyFromKey(
  db: AppDatabase,
  auth: ApiKeyIssuer,
  input: {
    callerKeyId: string
    callerScopes: readonly string[]
    expiresInDays: number
    name: string
    now?: Date
    scopes: readonly string[]
    userId: string
    workspaceId?: string
  },
) {
  for (const scope of input.scopes) {
    if (
      PROTECTED_CHILD_SCOPES.includes(scope) ||
      !input.callerScopes.includes(scope)
    ) {
      throw new ForbiddenError("errors.apiKey.scopeEscalation")
    }
  }

  const now = input.now ?? new Date()
  const caller = await db.query.apikey.findFirst({
    where: and(
      eq(apikey.id, input.callerKeyId),
      eq(apikey.referenceId, input.userId),
      eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
      eq(apikey.enabled, true),
    ),
  })
  if (!caller || (caller.expiresAt !== null && caller.expiresAt <= now)) {
    throw new UnauthorizedError("errors.common.unauthorized")
  }
  const remainingDays =
    caller.expiresAt === null
      ? MAX_EXPIRES_IN_DAYS
      : Math.floor((caller.expiresAt.getTime() - now.getTime()) / DAY_IN_MS)
  if (input.expiresInDays > remainingDays) {
    throw new ValidationError("errors.apiKey.expiryBeyondIssuer")
  }

  // The workspace defaults to the one the caller key is bound to (its
  // metadata, the same source `resolveApiActor` reads). Naming another
  // workspace is allowed only where the user belongs: `createApiKeyFor`
  // enforces that through `requireActor`.
  const metadata = parseJsonObject(caller.metadata)
  const defaultWorkspace = metadata?.workspaceId
  const workspaceId =
    input.workspaceId ??
    (typeof defaultWorkspace === "string" && defaultWorkspace.length > 0
      ? defaultWorkspace
      : "")
  if (!workspaceId) {
    throw new UnauthorizedError("errors.common.unauthorized")
  }

  const created = await createApiKeyFor(db, auth, {
    expiresInDays: input.expiresInDays,
    name: input.name,
    scopes: input.scopes,
    userId: input.userId,
    workspaceId,
  })

  // The issuer awaits before the child is inserted, so the parent may have
  // been revoked or expired between the read above and the child's
  // persistence. Re-read the parent; if it is no longer valid, disable the
  // child right here (the same revoke path records the audit event) and
  // refuse with 401 without ever returning the secret. A child that exists
  // for milliseconds without its secret ever leaving the server is
  // unusable.
  const liveParent = await db.query.apikey.findFirst({
    where: and(
      eq(apikey.id, input.callerKeyId),
      eq(apikey.referenceId, input.userId),
      eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
      eq(apikey.enabled, true),
    ),
  })
  if (
    !liveParent ||
    (liveParent.expiresAt !== null && liveParent.expiresAt <= now)
  ) {
    await revokeApiKeyFor(db, { keyId: created.id, now, userId: input.userId })
    throw new UnauthorizedError("errors.common.unauthorized")
  }

  // The issuer computes the child's expiresAt from its own (later) clock,
  // so keep the parent's absolute deadline: a conditional clamp that only
  // touches the row the issuer just persisted. If the clamp matches no row
  // (the row changed between the insert and the clamp), the persisted value
  // is unknown: revoke the child through the same revoke path (which
  // records the audit event) and refuse with 401, never claiming an expiry
  // that was not persisted and never returning the secret. When it matches,
  // the clamped value is what gets returned.
  if (
    caller.expiresAt !== null &&
    created.expiresAt !== null &&
    created.expiresAt > caller.expiresAt
  ) {
    const [clamped] = await db
      .update(apikey)
      .set({ expiresAt: caller.expiresAt })
      .where(
        and(eq(apikey.id, created.id), eq(apikey.expiresAt, created.expiresAt)),
      )
      .returning({ expiresAt: apikey.expiresAt })
    if (!clamped) {
      await revokeApiKeyFor(db, {
        keyId: created.id,
        now,
        userId: input.userId,
      })
      throw new UnauthorizedError("errors.common.unauthorized")
    }
    return { ...created, expiresAt: clamped.expiresAt }
  }
  return created
}

export async function listApiKeyAuditEventsFor(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { cursor?: string | null; limit?: number } = {},
): Promise<{ items: ApiKeyAuditEventItem[]; nextCursor: string | null }> {
  const requestedLimit = input.limit ?? DEFAULT_AUDIT_LIMIT
  const normalizedLimit = Number.isNaN(requestedLimit)
    ? DEFAULT_AUDIT_LIMIT
    : Math.trunc(requestedLimit)
  const limit = Math.min(Math.max(normalizedLimit, 1), MAX_AUDIT_LIMIT)
  const cursor =
    input.cursor === undefined || input.cursor === null
      ? undefined
      : decodeAuditCursor(input.cursor)

  const rows = await db
    .select({
      action: apiKeyAuditEvent.action,
      createdAt: apiKeyAuditEvent.createdAt,
      id: apiKeyAuditEvent.id,
      keyId: apiKeyAuditEvent.keyId,
    })
    .from(apiKeyAuditEvent)
    .where(
      and(
        eq(apiKeyAuditEvent.ownerUserId, actor.userId),
        eq(apiKeyAuditEvent.workspaceId, actor.workspaceId),
        exists(
          db
            .select({ id: workspaceMembership.id })
            .from(workspaceMembership)
            .where(
              and(
                eq(workspaceMembership.userId, actor.userId),
                eq(workspaceMembership.workspaceId, actor.workspaceId),
              ),
            ),
        ),
        cursor
          ? or(
              lt(apiKeyAuditEvent.createdAt, cursor.createdAt),
              and(
                eq(apiKeyAuditEvent.createdAt, cursor.createdAt),
                lt(apiKeyAuditEvent.id, cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(apiKeyAuditEvent.createdAt), desc(apiKeyAuditEvent.id))
    .limit(limit + 1)

  const hasMore = rows.length > limit
  const items = rows.slice(0, limit)
  const last = items.at(-1)
  return {
    items,
    nextCursor:
      hasMore && last ? encodeAuditCursor(last.createdAt, last.id) : null,
  }
}

/**
 * Revocation scoped to the owner: `referenceId` is in the WHERE so nobody
 * revokes someone else's key by guessing its id. Disables instead of deleting
 * so the key's usage history survives revocation. Idempotent: a key of the
 * same owner and config that is already disabled answers the same `{ id }`
 * without a second write (the update only matches enabled rows, so neither
 * `updatedAt` nor the audit trigger moves, and nothing ever re-enables it).
 */
export async function revokeApiKeyFor(
  db: AppDatabase,
  input: { keyId: string; now?: Date; userId: string },
) {
  const rows = await db
    .update(apikey)
    .set({ enabled: false, updatedAt: input.now ?? new Date() })
    .where(
      and(
        eq(apikey.id, input.keyId),
        eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
        eq(apikey.referenceId, input.userId),
        eq(apikey.enabled, true),
      ),
    )
    .returning({ id: apikey.id })
  const revoked = rows[0]
  if (revoked) return { id: revoked.id }
  const [already] = await db
    .select({ id: apikey.id })
    .from(apikey)
    .where(
      and(
        eq(apikey.id, input.keyId),
        eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
        eq(apikey.referenceId, input.userId),
        eq(apikey.enabled, false),
      ),
    )
    .limit(1)
  if (!already) throw new NotFoundError("errors.apiKey.notFound")
  return { id: already.id }
}
