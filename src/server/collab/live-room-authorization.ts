/**
 * CIN-89 · the business authorization of a signed live-room RPC.
 *
 * `live-room-rpc.ts` proved WHO signed an envelope and over what; that
 * identity is necessary and far from sufficient. This module rebuilds the MCP
 * authorization from the live database — the credential exists inside the
 * agent configuration, is enabled, inside its own deadline, belongs to the
 * signed user, is bound to the signed workspace and its owner still holds the
 * membership — and only then reads the action's scope off the key. The
 * envelope is a claim; the database is the authorization, so no permission is
 * ever derived from a payload field.
 *
 * The raw key never crosses the hub bridge: the envelope carries the
 * credential id and the stored hash is not even read — the lookup projects it
 * out, so the plugin's verify path (and its counter) never runs here. There is
 * deliberately no rate-limit debit: one app request consumes the key once, at
 * its own HTTP boundary, and the hub bridge is not a second consumer.
 *
 * Whether the target entity exists is not this function's question, and it is
 * asked nowhere before the scope check: the hub caller resolves the room and
 * applies the ordinary authorized command, which answers existence — after
 * scope, never instead of it.
 */
import { eq } from "drizzle-orm"
import {
  type AgentKeyFacts,
  type ApiActor,
  agentActorFromStoredKey,
} from "@/server/api-actor"
import type { ApiScope } from "@/server/api-scopes"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import type { AppDatabase } from "@/server/commands/types"
import { apikey } from "@/server/db/schema"
import { ForbiddenError, UnauthorizedError } from "@/server/errors"
import type { LiveRoomRpcRequest, LiveRoomTargetKind } from "./live-room-rpc"

/**
 * The scope each (action, target kind) requires — the same constants the MCP
 * catalog ships on its tools (`tools/projects.ts`, `tools/initiatives.ts`,
 * `tools/artifacts.ts`): a read of any target reads the workspace or the
 * artifacts; a write needs the resource's own write scope, never a sibling's.
 */
const REQUIRED_SCOPES = {
  read: {
    artifact: "artifacts:read",
    initiative: "workspace:read",
    project: "workspace:read",
  },
  write: {
    artifact: "artifacts:write",
    initiative: "initiatives:write",
    project: "projects:write",
  },
} as const satisfies Record<
  LiveRoomRpcRequest["action"],
  Record<LiveRoomTargetKind, ApiScope>
>

/** Stored JSON as the plugin wrote it; junk (and arrays) read as no facts. */
function parseStoredJson(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Revalidates a transport-verified request against the live database and
 * returns the actor a domain command may run as — the same `ApiActor` MCP
 * resolves, rebuilt from the current membership.
 *
 * Every credential-side failure (unknown id, foreign configuration, revoked,
 * expired on the caller's clock, owner banned or gone, membership lost, key of
 * another user, malformed binding, envelope signed for a workspace the key is
 * not bound to) raises the one indistinguishable `UnauthorizedError` MCP
 * answers: a caller must not learn which of them held. An insufficient scope
 * on an otherwise valid identity raises the catalog's `ForbiddenError`, the
 * same FORBIDDEN contract the MCP path applies to a call outside the key's
 * scopes.
 */
export async function authorizeLiveRoomRpc(
  request: LiveRoomRpcRequest,
  db: AppDatabase,
  nowMs: () => number,
): Promise<ApiActor> {
  const invalid = () => new UnauthorizedError()
  // Lookup by id, without the hash column: the stored value is never loaded,
  // so the plugin's verify path — and any counter it moves — stays out of the
  // bridge entirely.
  const key = await db.query.apikey.findFirst({
    columns: {
      configId: true,
      enabled: true,
      expiresAt: true,
      id: true,
      metadata: true,
      name: true,
      permissions: true,
      referenceId: true,
    },
    where: eq(apikey.id, request.credentialId),
  })
  if (!key) throw invalid()
  // The signature routed the envelope; only the stored row says the
  // credential is an enabled, unexpired agent key. A malformed row is refused.
  if (key.configId !== AGENT_API_KEY_CONFIG_ID) throw invalid()
  if (key.enabled !== true) throw invalid()
  if (key.expiresAt !== null && key.expiresAt.getTime() <= nowMs())
    throw invalid()
  // The signed owner is a claim: the row must name the same user, or the
  // envelope is one user speaking with another user's credential.
  if (key.referenceId !== request.userId) throw invalid()

  const facts: AgentKeyFacts = {
    configId: key.configId,
    id: key.id,
    metadata: parseStoredJson(key.metadata),
    name: key.name,
    permissions: parseStoredJson(key.permissions),
    referenceId: key.referenceId,
  }
  const actor = await agentActorFromStoredKey(db, facts)
  // A key bound to one workspace authorizes nothing in another, even when the
  // same user belongs to both: the envelope must match the binding, not merely
  // find a membership. `agentActorFromStoredKey` anchors the actor to the
  // bound workspace, so any other signed workspace falls here.
  if (actor.workspaceId !== request.workspaceId) throw invalid()

  const required: ApiScope | undefined =
    REQUIRED_SCOPES[request.action]?.[request.target.kind]
  if (!required || !actor.scopes.includes(required)) throw new ForbiddenError()
  return actor
}
