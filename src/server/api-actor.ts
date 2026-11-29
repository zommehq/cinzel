import { eq } from "drizzle-orm"
import { checkApiKeyRateLimit } from "./api-key-rate-limit"
import { type ApiScope, fromStoredPermissions } from "./api-scopes"
import { type AuthEnv, createAuth } from "./auth"
import {
  AGENT_API_KEY_CONFIG_ID,
  AGENT_API_KEY_PREFIX,
  LEGACY_AGENT_API_KEY_PREFIX,
} from "./auth/api-key-config"
import type { WorkspaceActor } from "./commands/actor"
import { requireActor } from "./commands/workspace"
import { user } from "./db/schema"
import { getDb } from "./db-provider"
import { NotFoundError, RateLimitedError, UnauthorizedError } from "./errors"

/**
 * Caller resolution when the credential is an API key.
 *
 * A path parallel to `session.ts`, not an extension of it: the session ladder
 * reaches every server function, this one reaches only what a transport (MCP)
 * deliberately exposes. The key is bound to one workspace at issue time and
 * the actor is rebuilt from the live membership on every request, so removing
 * the member revokes every key they issued for that workspace.
 *
 * Credential failure is never an oracle. Unknown, revoked, expired, foreign
 * prefix, missing metadata, banned owner and lost membership all answer the
 * same 401 with the same key; telling them apart would let a caller learn
 * whether a key exists at all. The one exception is the fixed per-key window
 * (120/60 s, `api-key-rate-limit.ts`): it is checked LAST, only for a key
 * that already proved valid, and answers 429 with `Retry-After` — a
 * rate-limited caller must be able to tell quota from an invalid key.
 */
export interface ApiActor extends WorkspaceActor {
  credentialId: string
  /** The key's display name, only for operator logs; never authorization. */
  credentialName?: string
  kind: "ai_agent"
  scopes: ApiScope[]
}

const BEARER_PREFIX = "bearer "

/**
 * Shape of a key the plugin can have minted: `defaultKeyLength` is 64 and the
 * generator only draws from `a-z`/`A-Z` (`@better-auth/api-key`, `apiKey()`
 * defaults). A token outside that shape can never match a stored hash, so it
 * is refused before `verifyApiKey` costs a hash, a D1 lookup and a plugin log
 * per attempt (SEC-F23-02). The upper bound leaves slack for a longer
 * `defaultKeyLength` without accepting arbitrary payloads.
 */
const AGENT_API_KEY_BODY = /^[A-Za-z]{64,80}$/

/** True only for tokens the agent configuration could have issued. */
export function isWellFormedApiKey(key: string): boolean {
  const prefix = [AGENT_API_KEY_PREFIX, LEGACY_AGENT_API_KEY_PREFIX].find(
    (candidate) => key.startsWith(candidate),
  )
  return (
    prefix !== undefined && AGENT_API_KEY_BODY.test(key.slice(prefix.length))
  )
}

function invalidCredential(): UnauthorizedError {
  return new UnauthorizedError("errors.common.unauthorized")
}

/**
 * Accepts `x-api-key: <key>` and `Authorization: Bearer <key>`; the latter is
 * what most MCP and HTTP clients send by default. Extraction lives here and
 * not in the plugin's `customAPIKeyGetter`, which only runs on the mocked
 * session path that stays disabled.
 */
export function extractApiKey(headers: Headers): string | null {
  const direct = headers.get("x-api-key")?.trim()
  if (direct) return direct

  const authorization = headers.get("authorization")?.trim()
  if (!authorization?.toLowerCase().startsWith(BEARER_PREFIX)) return null
  const token = authorization.slice(BEARER_PREFIX.length).trim()
  return token.length > 0 ? token : null
}

function workspaceIdFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null
  const value = (metadata as { workspaceId?: unknown }).workspaceId
  return typeof value === "string" && value.length > 0 ? value : null
}

export async function resolveApiActor(
  request: Request,
  env: AuthEnv,
): Promise<ApiActor> {
  const key = extractApiKey(request.headers)
  // The prefix routes to the configuration (`verifyApiKey` without a
  // `configId` would look for a "default" one that does not exist); the body
  // shape keeps junk away from the plugin. Same 401 either way.
  if (!key || !isWellFormedApiKey(key)) throw invalidCredential()

  const auth = createAuth(env)
  const verified = await auth.api.verifyApiKey({
    body: { configId: AGENT_API_KEY_CONFIG_ID, key },
  })
  if (!verified.valid || !verified.key) throw invalidCredential()

  const apiKey = verified.key
  // The prefix is only a router; the configuration that counts is the stored one.
  if (apiKey.configId !== AGENT_API_KEY_CONFIG_ID) throw invalidCredential()

  const workspaceId = workspaceIdFromMetadata(apiKey.metadata)
  if (!workspaceId) throw invalidCredential()

  const db = getDb(env)
  const owner = await db.query.user.findFirst({
    columns: { banned: true, id: true },
    where: eq(user.id, apiKey.referenceId),
  })
  if (!owner || owner.banned) throw invalidCredential()

  let membership: WorkspaceActor
  try {
    membership = await requireActor(db, { userId: owner.id, workspaceId })
  } catch (error) {
    if (error instanceof NotFoundError) throw invalidCredential()
    throw error
  }

  // LAST, after the key proved valid: an invalid credential keeps the same
  // 401 and never consumes or reveals a bucket. The fixed window is
  // answered 429 + `Retry-After`, not the 401 of a bad credential.
  const limit = await checkApiKeyRateLimit(db, apiKey.id)
  if (!limit.allowed) {
    throw new RateLimitedError(limit.retryAfterSeconds ?? 1)
  }

  return {
    ...membership,
    credentialId: apiKey.id,
    credentialName: apiKey.name ?? undefined,
    kind: "ai_agent",
    scopes: fromStoredPermissions(apiKey.permissions),
  }
}
