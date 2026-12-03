import type { z } from "zod"
import type { ApiScope } from "@/server/api-scopes"
import type {
  LiveRoomTargetKind,
  LiveRoomWriteMetadata,
} from "@/server/collab/live-room-rpc"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { ApiKeyIssuer } from "@/server/commands/api-key"
import type { AppDatabase } from "@/server/commands/types"
import { ForbiddenError, TimeoutError } from "@/server/errors"

/**
 * Core types of the MCP tool catalog (see `src/server/mcp-tools.ts`, the
 * public entry that re-exports them). Area modules under `tools/` import
 * these types only, so the entry stays the single registration point and
 * no module needs to import the entry back (no import cycles).
 */

/**
 * Actor behind an api key: a workspace member plus the key's scopes.
 * `credentialId` is the id of the key making the call: it is always present
 * (only `resolveApiActor` builds these actors, and it always carries it) and
 * is what ties an accountable agent to its own credential for commands that
 * act on the caller's key itself (M7).
 */
export type McpActor = WorkspaceActor & {
  credentialId: string
  scopes: ReadonlyArray<ApiScope>
}

export interface McpToolContext {
  actor: McpActor
  db: AppDatabase
  /**
   * Public base URL of the app (`APP_URL`), trailing slash removed, filled
   * by `mcp-http.ts`: the card tools build the `url` field of their
   * responses from it. `undefined` means no base (tests), so the `url`
   * field stays out of the payload.
   */
  appUrl?: string
  /**
   * The workspace slug the caller's key is bound to, resolved once per
   * request by `mcp-http.ts`: the card tools put it in the `url` field's
   * path (`/<slug>/<segment>/<id>`). `undefined` means no slug (tests, or
   * a workspace without one), so the `url` field stays out of the payload.
   */
  workspaceSlug?: string
  /**
   * Better Auth api-key surface, filled by `mcp-http.ts` with
   * `createAuth(env)` the way `fns.ts` does. Only tools that mint keys need
   * it; `undefined` means the context was built without an issuer (tests).
   */
  auth?: ApiKeyIssuer
  /**
   * Request deadline from `mcp-http.ts`: `runTool` answers `TIMEOUT` when it
   * aborts, and the same signal cancels the libSQL HTTP calls of `db`.
   * `undefined` means no deadline (tests).
   */
  signal?: AbortSignal
  /** The runtime's `x-request-id`, only for the per-call log line. */
  requestId?: string
  /**
   * Optional live-room read (CIN-89), filled by the server wiring that owns
   * the hub client, the credential and the deadline: `get_project`,
   * `get_initiative` and `get_artifact` call it, after their own command
   * read authorized the target, to fetch the content a collaborative session
   * holds live in the hub for that record. The tool passes only the id and
   * kind of the record it just read — the actor, workspace, deadline and
   * credential come from how the context was built, never from tool input.
   * `undefined` means no live read is configured, so every detail keeps the
   * canonical database reading.
   */
  readLiveRoom?: (target: {
    id: string
    kind: McpLiveRoomTargetKind
  }) => Promise<McpLiveRoomReadResult>
  /**
   * Optional live-room write (CIN-89), filled by the server wiring that owns
   * the hub client, the credential, the signal and the destination:
   * `update_project`, `update_initiative` and `update_artifact` call it when
   * the call changes the record's text, carrying the new content, the base
   * it replaces and every other accepted field in the one request. The tool
   * passes only the target, the text, the base and the metadata — identity,
   * deadline and destination never come from tool input. `ok` carries the
   * response the room applied, which the tool returns as its own result
   * unwrapped; `room-absent` is the hub confirming it holds no live room for
   * the target, and the tool then runs its canonical command. Any failure
   * (conflict, refusal, transport, timeout) reaches the tool as a rejected
   * `AppError`, which `runTool` maps, and the canonical command does not
   * run. `undefined` means no live write is configured, so every update
   * keeps the canonical database write.
   */
  writeLiveRoom?: (
    request: McpLiveRoomWriteRequest,
  ) => Promise<McpLiveRoomWriteResult>
  /**
   * Called by `runTool` after a write tool (`*:write` scope) succeeded:
   * `mcp-http.ts` kicks the webhook delivery (fire-and-forget, one run per
   * process). `undefined` means no hook (tests).
   */
  afterWrite?: () => void
}

export interface McpTool<TInput = unknown> {
  id: string
  scope: ApiScope
  title: string
  /** Says what the tool returns and when to use it (more than 40 chars). */
  description: string
  input: z.ZodType<TInput>
  run: (ctx: McpToolContext, input: TInput) => Promise<unknown>
}

/** Error payload returned to the agent; never prose, always `{ code, key }`. */
export interface McpToolError {
  code: string
  key?: string
}

/**
 * The three record kinds a live-room read serves, the same value set as the
 * hub's `LiveRoomTargetKind`: both ends of the read speak one contract.
 */
export type McpLiveRoomTargetKind = LiveRoomTargetKind

/**
 * What the injected live-room reader reports for one target. `ok` carries
 * the live text and the hash of that exact text; `room-absent` is the hub
 * confirming it holds no live room for the target; `refused` and
 * `transport-error` are the failures distinguishable from an absence: the
 * caller's authorization was refused, or the live content could not be
 * reached in time. A reader that throws is a failure too; a failure is
 * never an absence.
 */
export type McpLiveRoomReadResult =
  | { content: string; contentHash: string; status: "ok" }
  | { status: "refused" }
  | { status: "room-absent" }
  | { status: "transport-error" }

/** The text-and-hash pair that replaces the stored one when a room lives. */
export interface McpLiveRoomContent {
  content: string
  contentHash: string
}

/**
 * What a tool hands the injected live-room writer: the target, the new text,
 * the base it replaces and the target kind's metadata — the pick of the hub
 * write branch (`LiveRoomRpcSignInput`, `action: "write"`) the tool can
 * know. Identities, nonce, window, signal and destination belong to the
 * wiring that built the context, never to the tool. `baseHash` is the
 * lowercase SHA-256 hex the caller named, or `null` as the explicit absence
 * of a base (see `liveRoomWriteBaseHash`).
 */
export interface McpLiveRoomWriteRequest {
  baseHash: string | null
  content: string
  metadata?: LiveRoomWriteMetadata
  target: { id: string; kind: McpLiveRoomTargetKind }
}

/**
 * What the injected writer reports for one write. `ok` carries the response
 * the room's own command produced (the domain detail shape the canonical
 * command would have returned); `room-absent` is the hub confirming it holds
 * no live room for the target. Every failure — conflict, refusal, transport,
 * timeout — is a rejected `AppError`, never a state here; a writer that
 * reports a status outside these two did not honor the contract.
 */
export type McpLiveRoomWriteResult =
  | { result: unknown; status: "ok" }
  | { status: "room-absent" }

/** The one base shape the live-room wire accepts: lowercase SHA-256 hex. */
const LIVE_ROOM_BASE_PATTERN = /^[a-f0-9]{64}$/

/**
 * The base a live-room write carries: the caller's expected hash when it is
 * a lowercase SHA-256 hex, and `null` — the explicit absence of a base —
 * when it was omitted or malformed. A malformed base never rides the wire
 * as a string the hub would refuse: the present room answers the null with
 * the conflict class it requires, and an authenticated absence keeps the
 * canonical command's own behavior (the canonical call still receives the
 * original input, malformed base included).
 */
export function liveRoomWriteBaseHash(
  value: string | undefined,
): string | null {
  return value !== undefined && LIVE_ROOM_BASE_PATTERN.test(value)
    ? value
    : null
}

/**
 * Runs the context's optional live-room write for a text change, falling
 * back to the canonical command only when no writer is configured or the hub
 * confirmed the room absent. An `ok` result is returned to the agent as the
 * tool's own payload, unwrapped; a rejection (any `AppError` the room
 * raises: stale base, conflict, refusal, timeout) propagates and the
 * canonical command never runs, so a failed room write records no database
 * change. A writer that resolves a status outside `ok`/`room-absent` broke
 * the contract and fails the call without falling back. An empty metadata
 * object is sent as no metadata at all: the body change alone is the write.
 */
export async function liveRoomWriteOverride<Output>(
  ctx: McpToolContext,
  kind: McpLiveRoomTargetKind,
  id: string,
  write: {
    baseHash: string | null
    content: string
    metadata?: LiveRoomWriteMetadata
  },
  canonical: () => Promise<Output>,
): Promise<Output> {
  if (!ctx.writeLiveRoom) return canonical()
  const metadata =
    write.metadata && Object.keys(write.metadata).length > 0
      ? write.metadata
      : undefined
  const result = await ctx.writeLiveRoom({
    baseHash: write.baseHash,
    content: write.content,
    ...(metadata === undefined ? {} : { metadata }),
    target: { id, kind },
  })
  if (result.status === "ok") return result.result as Output
  if (result.status === "room-absent") return canonical()
  throw new Error(`live-room writer reported an unknown status`)
}

/**
 * Runs the context's optional live-room read for a target the tool just
 * read through its authorized command. Returns the live text with its hash
 * when a room lives, and `undefined` when no reader is configured or the
 * hub confirmed the room absent. A refused authorization surfaces as
 * FORBIDDEN (`errors.workspace.forbidden`) and a transport failure as
 * TIMEOUT; a throwing reader keeps its own error. Neither ever degrades to
 * a canonical success claiming the live base was read.
 */
export async function liveRoomReadOverride(
  ctx: McpToolContext,
  kind: McpLiveRoomTargetKind,
  id: string,
): Promise<McpLiveRoomContent | undefined> {
  if (!ctx.readLiveRoom) return undefined
  const result = await ctx.readLiveRoom({ id, kind })
  if (result.status === "ok") {
    return { content: result.content, contentHash: result.contentHash }
  }
  if (result.status === "room-absent") return undefined
  if (result.status === "refused") {
    throw new ForbiddenError("errors.workspace.forbidden")
  }
  throw new TimeoutError()
}

/**
 * Subset of the MCP `CallToolResult` shape the catalog produces. A type alias
 * (not an interface) so it stays assignable to the SDK's indexed result type.
 */
export type McpToolResult = {
  content: Array<{ text: string; type: "text" }>
  isError?: true
  structuredContent?: Record<string, unknown>
}
