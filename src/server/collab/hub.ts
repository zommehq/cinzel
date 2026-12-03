import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Readable } from "node:stream"
import {
  type Connection,
  type Document,
  MessageType,
  Server,
} from "@hocuspocus/server"
import * as decoding from "lib0/decoding"
import * as encoding from "lib0/encoding"
import * as Y from "yjs"
import type { ErrorKey } from "@/lib/i18n/error-keys"
import type { AuthEnv } from "@/server/auth"
import type { WorkspaceActor } from "@/server/commands/actor"
import { normalizeArtifactBody } from "@/server/commands/artifact"
import {
  checkpointArtifactCollab,
  finalizeArtifactCollab,
  listArtifactCollabBodies,
  listPendingArtifactCollab,
} from "@/server/commands/collab-artifact"
import {
  checkpointDescriptionCollab,
  type DescriptionTarget,
  finalizeDescriptionCollab,
  listDescriptionCollabDescriptions,
  listPendingDescriptionCollab,
} from "@/server/commands/collab-description-target"
import {
  checkpointIssueCollab,
  finalizeIssueCollab,
  listIssueCollabDescriptions,
  listPendingIssueCollab,
} from "@/server/commands/collab-document"
import { normalizeInitiativeDescription } from "@/server/commands/initiative"
import { normalizeIssueDescription } from "@/server/commands/issue"
import { normalizeProjectDescription } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import { contentHash } from "@/server/content-hash"
import { AppError, ConflictError, ValidationError } from "@/server/errors"
import {
  type CollabContext,
  type CollabTarget,
  type CollabTargetType,
  createCollabAccess,
  type OpenCollabResult,
  parseCollabDocument,
} from "./access"
import {
  COLLAB_MAX_STATE_BYTES,
  collabShadow,
  inspectShadowUpdate,
  validCollabCache,
} from "./budget"
import {
  collabMentionCounts,
  collabStateToMarkdown,
  markdownToCollabState,
  mergeCollabMarkdown,
  reconcileCollabMarkdown,
  sameRendererAst,
} from "./content"
import {
  createLiveRoomReplayGuard,
  executeLiveRoomRpc,
  LIVE_ROOM_RPC_PATH,
  type LiveRoomRpcOutcome,
  type LiveRoomRpcRequest,
  type LiveRoomRpcResult,
  type LiveRoomRpcSecret,
} from "./live-room-rpc"
import {
  inspectRawTextShadowUpdate,
  markdownToRawTextState,
  mergeRawTextMarkdown,
  prepareRawTextRoom,
  rawTextShadow,
  rawTextStateToMarkdown,
  reconcileRawTextMarkdown,
  validRawTextCache,
} from "./markdown-text"
import {
  createRevalidationQueue,
  REVALIDATION_ABANDONED_CAP,
  REVALIDATION_TIMEOUT,
} from "./revalidation"
import { COLLAB_MAX_PAYLOAD_BYTES, installCollabTransport } from "./transport"

/**
 * Where a room-scoped entry came from. `issueId` is the S2 field, kept for the
 * consumers that already grep it: it is present exactly when the room is an
 * issue's, and `target` names the room whatever its description is.
 */
export type CollabLog =
  | { type: "refused"; document: string; reason: string; userId?: string }
  | {
      type: "checkpoint"
      changed: boolean
      issueId?: string
      target: CollabTarget
    }
  | { type: "finalize"; events: number; issueId?: string; target: CollabTarget }
  | {
      type: "failure"
      issueId?: string
      key: string
      target?: CollabTarget
    }
  | { type: "discard"; bytes: number; issueId?: string; target: CollabTarget }
  | {
      type: "awarenessRejected"
      document: string
      reason: "invalid"
      violations: number
      closes: boolean
    }
  | {
      type: "external"
      issueId?: string
      reason: "collab.unsupported"
      target: CollabTarget
    }
  | {
      type: "storeFailed"
      issueId?: string
      key: string
      target: CollabTarget
    }

/**
 * The domain hook the live-room read calls after the envelope's MAC verified:
 * it answers with the actor the database authorizes for the signed user and
 * workspace — for the MCP readers, the accountable `ai_agent` identity built
 * from the API key that signed (the hub re-checks its shape against the
 * envelope) — or null when it does not. The hub itself never queries the
 * database here and never trusts the envelope alone: the signature proves
 * the caller, this callback proves the actor (the definitive authorization
 * implementation is a later slice; the verified signature alone authorizes
 * nothing).
 */
export type LiveRoomRpcAuthorizer = (
  request: LiveRoomRpcRequest,
) => Promise<WorkspaceActor | null> | WorkspaceActor | null

/**
 * The domain write hook a signed live-room write calls once the hub holds the
 * room's saveMutex, the live base matched and the delta was prepared on a
 * copy: it runs the domain command as the authorized `ai_agent` actor, and
 * its return answers the caller verbatim on success. `canonicalHash` is the
 * SHA-256 of the room's persisted text — the base the command applies its own
 * CAS to — and `request` is the normalized envelope write, metadata and all,
 * untouched. A rejection is the command's refusal: an `AppError` answers
 * typed (the class status, `{status:"error", code, key}`) and anything else
 * is the contract's transport failure; neither touches the CRDT. When the
 * hook is absent, a verified write keeps the unsupported-action answer: the
 * signature alone never unlocks a write.
 */
export type LiveRoomRpcWriter = (args: {
  actor: WorkspaceActor
  canonicalHash: string
  request: Extract<LiveRoomRpcRequest, { action: "write" }>
}) => Promise<unknown>

interface LiveRoomRpcHubOptions {
  /** Required, together with a secret, for the route to answer at all. */
  authorize: LiveRoomRpcAuthorizer
  /** The internal hub↔app secret, injected by the caller, never logged. */
  secret: LiveRoomRpcSecret | null | undefined
  /** The domain write command; absent, writes answer unsupported-action. */
  write?: LiveRoomRpcWriter
}

interface HubOptions {
  db: AppDatabase
  env: AuthEnv
  externalPollMs?: number
  host?: string
  idleFinalizeMs?: number
  invalidRoomTtlMs?: number
  ipHeader?: string
  /**
   * The local signed live-room read and write (CIN-89), off unless both the
   * secret and the authorizer are set: without them the exact RPC path stays
   * the hub's default 404, as any other path. The route answers reads over
   * the rooms this process already holds; a write runs only with the `write`
   * hook, inside the room's saveMutex, and persists through that command.
   */
  liveRoomRpc?: LiveRoomRpcHubOptions
  maxConnections?: number
  logger?: (entry: CollabLog) => void
  port: number
  revalidateMs?: number
  /**
   * Store (checkpoint) debounce in ms. The checkpoint is a per-idle cost: it
   * converts the full document to Markdown. Tests that measure per-update
   * cost may widen it so a checkpoint cannot run inside the measurement
   * window.
   */
  storeDebounceMs?: number
  storeMaxDebounceMs?: number
  /**
   * Broadcast byte budget burst in bytes (test slack only; there is no
   * environment variable). Tests that send far more bytes than the burst
   * declare a larger value so the byte budget stays out of their way.
   */
  broadcastBurstBytes?: number
  /**
   * Broadcast byte budget refill in bytes per second (test slack only; no
   * environment variable).
   */
  broadcastBytesPerSecond?: number
}

interface Contribution {
  context: CollabContext
  revision: number
}
interface MentionInsertion {
  by: string
  revision: number
}
interface Room {
  checkpointState: Uint8Array
  closed: boolean
  contexts: Map<string, CollabContext>
  contributors: Map<string, Contribution>
  dirty: boolean
  generation: string
  idleTimer?: ReturnType<typeof setTimeout>
  invalidTimer?: ReturnType<typeof setTimeout>
  mentions: Map<string, MentionInsertion>
  // The live mention counts (per user id, one entry per occurrence): seeded
  // from the live document and kept by the per-update mention deltas, so a
  // label edit or a move never re-scans the document. A count reaching zero
  // drops the pending authorship of the id.
  mentionCounts: Map<string, number>
  persisted: string
  revision: number
  /** The description this room holds: an issue's, a project's, an initiative's. */
  target: CollabTarget
  refreshing?: boolean
  // The room's trial document, kept equal to the live document (rebuilt from
  // it after every refusal), plus the incremental state-ceiling estimate.
  shadow?: Y.Doc
  shadowEstimate?: number
  // Refusals mark the shadow divergent without rebuilding it: the rebuild
  // (an O(document) full-state encode) runs once, at the next validation,
  // so consecutive refusals cost a single rebuild. The refused user is kept
  // out of the document for a while after the refusal (see onAuthenticate).
  shadowDirty?: boolean
  // Accepted bytes (update payload plus DeleteSet weight) since the last
  // exact ceiling measure: the exact measure runs at most once per this
  // many accepted bytes.
  shadowSinceMeasure?: number
  // A checkpoint error already reached the clients; the next successful
  // store must acknowledge it with the stateless "stored" (DJA-515 S2, F3).
  storeFailed?: boolean
}
interface Presence {
  clientId?: number
  closeBound?: boolean
  count: number
  pending?: Uint8Array
  pendingClientId?: number
  pendingHasState?: boolean
  pendingTimer?: ReturnType<typeof setTimeout>
  start: number
  violations: number
}
interface PendingPresenceOptions {
  clientId: number
  connection: Connection<CollabContext>
  document: Document
  hasState: boolean
  owners: Map<number, Connection<CollabContext>>
  presence: Presence
  update: Uint8Array
}
interface Writer {
  actor: WorkspaceActor
  context: CollabContext
  opened: OpenCollabResult
}
interface HubLifecycle {
  shutdown: () => Promise<void>
  stats: () => CollabHubStats
}
// Sizes of the hub's in-memory rate state, for tests and diagnostics.
export interface CollabHubStats {
  // The sum of the rooms' live mention count entries (a count at zero
  // drops its entry, so an idle hub reports 0).
  mentionCountEntries: number
  refusalBackoffs: number
  userSyncWindows: number
  // Users holding a not-refilled broadcast byte bucket. A refilled bucket
  // leaves the map on the sweep, which runs on the next charge (traffic),
  // like the userSyncWindows sweep — so the count drops on the next sync
  // after the refill, not on its own while the hub is idle (a fresh hub
  // reports 0).
  userBroadcastBuckets: number
}
const lifecycle = new WeakMap<Server<CollabContext>, HubLifecycle>()
const SERVER_ORIGIN = { source: "local", skipStoreHooks: true } as const
// Authorization budget per socket: 20 fresh document names in 10 s. The
// Hocuspocus pending-document and authentication queues already cap a single
// socket's in-flight documents; this stops a flood from spending one database
// authorization per name.
const COLLAB_AUTH_MAX_PER_WINDOW = 20
const COLLAB_AUTH_WINDOW_MS = 10_000
// Sync-update budget per connection: at most 50 units per 2 s window.
// A typing editor averages a few updates a second; step 2 and updates cost
// one unit each, and step 1 (type 0) costs five because its reply is a
// full-document encodeStateAsUpdate (the client's state vector may be
// empty).
const COLLAB_UPDATE_MAX_PER_WINDOW = 50
// Sync budget per user: one user may hold ten sockets and twenty document
// sessions each (transport), and a socket addresses several sessions, so
// the per-connection budget alone multiplies the effective budget. 150
// units per 2 s window sums every connection of the user in this process,
// with the same weights as the connection budget.
const COLLAB_USER_SYNC_MAX_PER_WINDOW = 150
const COLLAB_UPDATE_WINDOW_MS = 2_000
// Step 1 (type 0) costs five units of both sync budgets: its reply is a
// full-document encodeStateAsUpdate.
const COLLAB_SYNC_STEP1_COST = 5
// The exact state-ceiling measure (a full shadow encode) runs at most once
// per this many accepted bytes since the last exact measure, so a live
// document sitting near the ceiling costs one full encode per 64 KiB of
// accepted updates, not per update. Contract: the live state never exceeds
// the ceiling + 64 KiB + one in-flight update.
const COLLAB_EXACT_MEASURE_INTERVAL_BYTES = 64 * 1024
// A scattered deletion costs ~4 B per interval in the update but ~20 B per
// slice in the encoded state (the delete set keeps every interval until a
// later pass folds it), so the ceiling estimate weighs each DeleteSet
// interval of an accepted update at 24 B, counted without applying the
// update.
const COLLAB_DELETE_SET_INTERVAL_COST = 24
// Each new struct of an update weighs this much in the state estimate:
// an insertion that splits an existing text item grows the encoded state
// ~1.8x the payload (the split item carries its offset, length, type and
// client metadata), so weighing only the payload and the DeleteSet intervals
// (absent for insert-only updates) let the live state pass ~1.6x the ceiling
// before any exact measure ran.
const COLLAB_STRUCT_WEIGHT_BYTES = 16
// After a refused update, fresh connections of the same user to the same
// document are refused for this long (no database round trip): the client
// already falls back to normal mode on collab.forbidden, so the backoff only
// delays its return to collaborative mode.
const COLLAB_REFUSAL_BACKOFF_MS = 10_000
// Broadcast byte budget per user (token bucket): step 2 and updates weigh
// their payload in bytes, because they are broadcast to every peer of the
// room (a 400 KB churn at 16 updates/s fits the unit budgets — 16 units/s
// against 50 per 2 s — and alone pushes a slow peer's outbound buffer past
// the 4 MiB terminate limit). The burst is above COLLAB_MAX_PAYLOAD_BYTES,
// so an honest 1 MiB paste passes the budget. The bucket lives on the hub,
// summing every connection of the user in this process like userSyncRate —
// a fresh socket cannot refill it, so the budget survives reconnects.
export const COLLAB_USER_BROADCAST_BURST_BYTES = 1536 * 1024
export const COLLAB_USER_BROADCAST_BYTES_PER_SECOND = 128 * 1024
const defaultLogger = (entry: CollabLog) => console.log(JSON.stringify(entry))

function refusalReason(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    (error.reason === "collab.forbidden" ||
      error.reason === "collab.unauthenticated" ||
      error.reason === "collab.unsupported" ||
      error.reason === "collab.tooManyRequests")
  )
    return error.reason
  return "collab.forbidden"
}
function logDocument(name: string): string {
  return parseCollabDocument(name) ? name : "invalid"
}

/**
 * The live-room route's own outcomes, carried inside the contract's `ok`:
 * the exact live text and its hash, a committed write carrying the domain
 * command's return, a refusal of authorization (no actor for the signed
 * user/workspace), a business refusal of the write with the `AppError`'s own
 * status and identifiers, or a refused write (no write hook configured, and
 * a verified envelope alone must not unlock it).
 */
type LiveRoomOutput =
  | { content: string; contentHash: string; kind: "read" }
  | { kind: "forbidden" }
  | { kind: "unsupported-action" }
  | { kind: "expired" }
  | { kind: "write"; result: unknown }
  | { code: string; key: string; kind: "error"; status: number }

/**
 * The stream bridge from the hub's Node listener to the contract's Web
 * `Request`: the body crosses as the stream itself, never buffered here, so
 * the contract's budget (declared length first, then the capped read) is what
 * bounds the body before anything decodes it.
 */
function liveRoomWebRequest(request: IncomingMessage): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(name, value)
    else if (Array.isArray(value))
      for (const item of value) headers.append(name, item)
  }
  return new Request(new URL(request.url ?? "/", "http://hub.local").href, {
    body: Readable.toWeb(request),
    headers,
    // Node requires the marker for a stream body; the contract consumes
    // the stream exactly once.
    method: request.method ?? "POST",
    duplex: "half",
  } as unknown as RequestInit)
}

/**
 * One small JSON answer per contract state, never the room, the user or the
 * secret: a read success carries the live text and its hash, a write success
 * the domain command's return, a business refusal the `AppError`'s own status
 * plus `{status:"error", code, key}` (an error never returns text outside
 * that envelope), and every other refusal only the state (and the contract's
 * reason slug). Codes the app knows: 200, 401 (rejected/expired), 403
 * (forbidden), 404 (room-absent), 405 (unsupported-action), 409 (live-base
 * and domain conflicts), 500 (transport-error).
 */
function respondLiveRoom(
  response: ServerResponse,
  result: LiveRoomRpcResult<LiveRoomOutput>,
): void {
  let status: number
  let body: Record<string, unknown>
  switch (result.status) {
    case "ok": {
      const output = result.output
      if (output.kind === "read") {
        status = 200
        body = {
          content: output.content,
          contentHash: output.contentHash,
          status: "ok",
        }
      } else if (output.kind === "write") {
        status = 200
        body = { result: output.result, status: "ok" }
      } else if (output.kind === "error") {
        status = output.status
        body = { code: output.code, key: output.key, status: "error" }
      } else if (output.kind === "forbidden") {
        status = 403
        body = { status: "forbidden" }
      } else if (output.kind === "expired") {
        // The envelope lapsed while it queued on the room's mutex: the same
        // 401/expired the pre-handler check answers, never an absence.
        status = 401
        body = { status: "expired" }
      } else {
        status = 405
        body = { status: "unsupported-action" }
      }
      break
    }
    case "room-absent":
      status = 404
      body = { status: "room-absent" }
      break
    case "expired":
      status = 401
      body = { status: "expired" }
      break
    case "rejected":
      status = 401
      body = { reason: result.reason, status: "rejected" }
      break
    default:
      status = 500
      body = { status: "transport-error" }
  }
  response.writeHead(status, { "Content-Type": "application/json" })
  response.end(JSON.stringify(body))
}

/**
 * The answer when the base a signed write carries is not the room's live
 * text: the domain's own conflict for that target — the descriptions take
 * the stale-content conflict, a document the version conflict — as a 409
 * business error. The room keeps its bytes and the database is not called.
 */
function liveRoomConflictError(kind: CollabTargetType): AppError {
  return kind === "artifact"
    ? new AppError("errors.artifact.versionConflict", "CONFLICT", 409)
    : new ConflictError("errors.common.staleContent")
}
/** The document name of one target: how the hub and its transport key a room. */
function roomKey(target: CollabTarget): string {
  return `${target.type}:${target.id}`
}
/** The room identity a log entry carries (see CollabLog). */
function roomRef(target: CollabTarget): {
  issueId?: string
  target: CollabTarget
} {
  return target.type === "issue" ? { issueId: target.id, target } : { target }
}
/**
 * The room's document format, chosen by the authorized target's identity and
 * never by a client's claim: an artifact room carries the canonical Markdown in
 * one `Y.Text` (the raw codec), every other room the rich-text schema. Every
 * format-dependent path in the hub reads this, so a rich-text client update
 * never validates against the raw rules or the other way around.
 */
function isRawRoom(room: Room): boolean {
  return room.target.type === "artifact"
}

/** Whether a cached state may be this room's live state, under the rules of
 * the room's format: the rich cache passes the S2 whole-state check, a raw
 * cache the raw-text one (same roots, generation, ceilings). */
function roomCacheValid(
  raw: boolean,
  cache: { generation: string; state: Buffer },
): boolean {
  return raw
    ? validRawTextCache(cache.state, cache.generation).ok
    : validCollabCache(cache.state, cache.generation)
}

/**
 * Domain keys that mean this target left the writable set while the room was
 * open: the room closes (the clients fall back to normal mode) instead of
 * retrying a write the domain already refused. An archived project answers as a
 * stale conflict, which the reconcile path turns into a read-only revalidation
 * and a close, so it needs no key here. A trashed document answers not-found,
 * which is the artifact domain's own refusal.
 */
const TARGET_CLOSED_KEYS: Record<CollabTargetType, readonly ErrorKey[]> = {
  artifact: ["errors.artifact.notFound"],
  initiative: ["errors.initiative.notFound"],
  issue: ["errors.issue.archived", "errors.issue.deleted"],
  project: ["errors.project.deleted", "errors.project.notFound"],
}
/** The domain key of "this text is too long": the room stays loaded to retry. */
const TARGET_TOO_LONG: Record<CollabTargetType, ErrorKey> = {
  artifact: "errors.artifact.bodyTooLong",
  initiative: "errors.initiative.descriptionTooLong",
  issue: "errors.issue.descriptionTooLong",
  project: "errors.project.descriptionTooLong",
}
/** The domain's own normalization, so the hub's baseline is the stored text.
 * An artifact body is stored verbatim: its normalization is the ceiling check. */
const TARGET_NORMALIZE: Record<CollabTargetType, (value: string) => string> = {
  artifact: normalizeArtifactBody,
  initiative: normalizeInitiativeDescription,
  issue: normalizeIssueDescription,
  project: normalizeProjectDescription,
}
/**
 * The key of a pending-effects row the target could not read. An issue's row
 * held unreadable mentions; every other room's held a shape its text does not
 * have (no mentions, so nothing of the session was lost but the contributors).
 */
const TARGET_PENDING_INVALID: Record<CollabTargetType, string> = {
  artifact: "collab.pendingInvalid",
  initiative: "collab.pendingInvalid",
  issue: "collab.pendingInvalidMention",
  project: "collab.pendingInvalid",
}

function awarenessPayload(update: Uint8Array): Uint8Array | undefined {
  try {
    const decoder = decoding.createDecoder(update)
    decoding.readVarString(decoder)
    if (decoding.readVarUint(decoder) !== MessageType.Awareness) return
    return decoding.readVarUint8Array(decoder)
  } catch {
    return
  }
}

function canonicalAwarenessPayload(
  payload: Uint8Array,
  clientId: number,
  expectedState: Record<string, unknown> | null,
): Uint8Array | undefined {
  try {
    const decoder = decoding.createDecoder(payload)
    const entries = decoding.readVarUint(decoder)
    let selected: { clock: number; state: unknown } | undefined
    for (let index = 0; index < entries; index++) {
      const id = decoding.readVarUint(decoder)
      const clock = decoding.readVarUint(decoder)
      const state: unknown = JSON.parse(decoding.readVarString(decoder))
      if (id === clientId && (!selected || clock > selected.clock))
        selected = { clock, state }
    }
    if (
      !selected ||
      JSON.stringify(selected.state) !== JSON.stringify(expectedState)
    )
      return
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, 1)
    encoding.writeVarUint(encoder, clientId)
    encoding.writeVarUint(encoder, selected.clock)
    encoding.writeVarString(encoder, JSON.stringify(selected.state))
    return encoding.toUint8Array(encoder)
  } catch {
    return
  }
}

/**
 * Finalizes the sessions whose effects are still pending, in the commands that
 * own the two kinds of description. One bad row (a deleted target, a stale
 * conflict) is logged with its key and skipped: it cannot stop the sweep or take
 * the hub's startup down with it.
 */
export async function sweepPendingCollab(db: AppDatabase): Promise<void> {
  for (const target of await listPendingTargets(db)) {
    try {
      const result = await finalizeTarget(db, target)
      defaultLogger({
        type: "finalize",
        ...roomRef(target),
        events: result.events,
      })
      if (result.pendingInvalidKey)
        defaultLogger({
          type: "failure",
          key: result.pendingInvalidKey,
          ...roomRef(target),
        })
    } catch (error) {
      defaultLogger({
        type: "failure",
        key: error instanceof AppError ? error.key : "errors.common.unknown",
        ...roomRef(target),
      })
    }
  }
}

/** Every target whose session effects still await finalization. */
async function listPendingTargets(db: AppDatabase): Promise<CollabTarget[]> {
  const targets: CollabTarget[] = []
  for (const issueId of await listPendingIssueCollab(db))
    targets.push({ id: issueId, type: "issue" })
  for (const artifactId of await listPendingArtifactCollab(db))
    targets.push({ id: artifactId, type: "artifact" })
  targets.push(...(await listPendingDescriptionCollab(db)))
  return targets
}

/** One finalize, in the command that owns the target's text. */
async function finalizeTarget(
  db: AppDatabase,
  target: CollabTarget,
): Promise<{ events: number; pendingInvalidKey?: string }> {
  if (target.type === "issue") {
    const result = await finalizeIssueCollab(db, { issueId: target.id })
    return {
      events: result.events,
      pendingInvalidKey: result.discardedMentions
        ? TARGET_PENDING_INVALID.issue
        : undefined,
    }
  }
  if (target.type === "artifact") {
    const result = await finalizeArtifactCollab(db, { artifactId: target.id })
    return {
      events: result.events,
      pendingInvalidKey: result.discarded
        ? TARGET_PENDING_INVALID.artifact
        : undefined,
    }
  }
  const result = await finalizeDescriptionCollab(db, { target })
  return {
    events: result.events,
    pendingInvalidKey: result.discardedPending
      ? TARGET_PENDING_INVALID[target.type]
      : undefined,
  }
}

export function createCollabHub(options: HubOptions): Server<CollabContext> {
  const { db, env } = options
  const logger = options.logger ?? defaultLogger
  const access = createCollabAccess({ db, env })
  const rooms = new Map<string, Room>()
  const unloading = new Map<string, Room>()
  // Authorization budget per socket. Authorization is never cached for the
  // socket's life: a grant survives only until the next database check
  // (authorization, load revalidation or periodic revalidation), so a
  // revocation or a deleted session is refused on the next authentication.
  const authRate = new WeakMap<Headers, { count: number; start: number }>()
  // Update budget per connection: an editor sends a few updates a second,
  // so a sustained average above 50 sync units per 2 s window is a flood.
  // Like the auth rate it counts messages, not database work. Step 1 costs
  // five units (its reply is a full-document encode).
  const updateRate = new WeakMap<
    Connection<CollabContext>,
    { count: number; start: number }
  >()
  // Sync budget per user: the same weights, summing every connection of the
  // user in this process. A user may hold ten sockets and twenty document
  // sessions each, so the connection budget alone is per rawKey session.
  const userSyncRate = new Map<string, { count: number; start: number }>()
  // Expired user windows are swept at most once per window, so the map holds
  // only the users that synced in the last two windows.
  let userSyncSweptAt = 0
  // Refusal backoff: after a refused update, fresh connections of the same
  // user to the same document are refused until the expiry (ms epoch), with
  // no database round trip.
  const refusalBackoff = new Map<string, number>()
  // Broadcast byte budget per user (token bucket). It weighs the bytes that
  // a user's accepted step 2, updates and awareness packets cost the other
  // peers of their rooms, not the message count (the unit budgets above do
  // that). The bucket lives on the hub, summing every connection of the
  // user in this process — a fresh socket cannot refill it, so the budget
  // survives a reconnect. A refilled bucket leaves the map on the sweep,
  // which runs on the next charge (traffic) like the expired windows of
  // userSyncRate: the count drops on the next sync after the refill, not on
  // its own while the hub is idle.
  const userBroadcastBuckets = new Map<
    string,
    { available: number; lastDropLogAt: number; lastRefill: number }
  >()
  let userBroadcastSweptAt = 0
  const broadcastBurst =
    options.broadcastBurstBytes ?? COLLAB_USER_BROADCAST_BURST_BYTES
  const broadcastRefill =
    options.broadcastBytesPerSecond ?? COLLAB_USER_BROADCAST_BYTES_PER_SECOND
  const idleMs = options.idleFinalizeMs ?? 300_000
  const externalPollMs =
    options.externalPollMs ??
    Number(process.env.COLLAB_EXTERNAL_POLL_MS ?? 3000)
  if (!Number.isFinite(externalPollMs) || externalPollMs <= 0)
    throw new Error("COLLAB_EXTERNAL_POLL_MS must be positive")
  let stopping = false

  async function finalize(target: CollabTarget) {
    const result = await finalizeTarget(db, target)
    logger({ type: "finalize", ...roomRef(target), events: result.events })
    if (result.pendingInvalidKey)
      logger({
        type: "failure",
        key: result.pendingInvalidKey,
        ...roomRef(target),
      })
  }
  function closeConnection(
    connection: Connection<CollabContext>,
    reason: string,
  ) {
    // Block queued updates immediately, even if the peer ignores protocol CLOSE.
    connection.readOnly = true
    connection.close({ code: 4403, reason })
    connection.webSocket.close(4403, reason)
    // Close the socket's other session connections at once: a refusal or a
    // budget breach invalidates every session the socket holds, and the raw
    // socket close alone leaves their queued messages processing while it
    // winds down.
    for (const document of server.hocuspocus.documents.values())
      for (const other of document.getConnections())
        if (other !== connection && other.webSocket === connection.webSocket) {
          other.readOnly = true
          other.close({ code: 4403, reason })
        }
  }
  function closeDocument(document: Document, reason: string) {
    for (const connection of document.getConnections())
      closeConnection(connection, reason)
  }
  function recordRefusalBackoff(userId: string, documentName: string): void {
    const key = `${userId}\0${documentName}`
    refusalBackoff.set(key, Date.now() + COLLAB_REFUSAL_BACKOFF_MS)
    // Written only on refusals, but a flood of distinct (user, document)
    // pairs is pruned on the way.
    if (refusalBackoff.size > 64) {
      const now = Date.now()
      for (const [key, expiry] of refusalBackoff)
        if (expiry <= now) refusalBackoff.delete(key)
    }
  }
  function refillUserBroadcast(
    bucket: { available: number; lastRefill: number },
    now: number,
  ): void {
    const elapsedMs = now - bucket.lastRefill
    if (elapsedMs <= 0) return
    bucket.available = Math.min(
      broadcastBurst,
      bucket.available + (elapsedMs * broadcastRefill) / 1000,
    )
    bucket.lastRefill = now
  }
  function sweepUserBroadcastBuckets(now: number): void {
    // At most once per window, like userSyncSweptAt: a refilled bucket is
    // back to its idle state and leaves the map.
    if (now - userBroadcastSweptAt < COLLAB_UPDATE_WINDOW_MS) return
    userBroadcastSweptAt = now
    for (const [userId, bucket] of userBroadcastBuckets) {
      refillUserBroadcast(bucket, now)
      if (bucket.available >= broadcastBurst)
        userBroadcastBuckets.delete(userId)
    }
  }
  /**
   * Charge `bytes` of broadcast bytes (an accepted step 2 or update payload,
   * or the size of an accepted awareness packet) against the user's
   * broadcast byte budget. The budget spans every connection of the user
   * in this process. Returns false when the budget cannot cover the bytes:
   * the caller must not let the bytes reach the room's other peers.
   */
  function chargeUserBroadcast(
    userId: string,
    bytes: number,
    now: number,
  ): boolean {
    sweepUserBroadcastBuckets(now)
    let bucket = userBroadcastBuckets.get(userId)
    if (bucket === undefined) {
      bucket = { available: broadcastBurst, lastDropLogAt: 0, lastRefill: now }
      userBroadcastBuckets.set(userId, bucket)
    }
    refillUserBroadcast(bucket, now)
    if (bucket.available >= bytes) {
      bucket.available -= bytes
      return true
    }
    bucket.available = 0
    return false
  }
  /**
   * Log a dropped broadcast (an awareness that the byte budget refused) at
   * most once per second per user: a drop is a steady state while a flood
   * lasts, not one failure per message.
   */
  function logUserBroadcastDrop(userId: string, now: number): void {
    const bucket = userBroadcastBuckets.get(userId)
    if (bucket && now - bucket.lastDropLogAt < 1000) return
    if (bucket) bucket.lastDropLogAt = now
    logger({ type: "failure", key: "collab.broadcastBudget" })
  }
  async function writer(
    document: Document,
    room: Room,
  ): Promise<Writer | null> {
    const contexts = new Map<string, CollabContext>()
    if (room.contributors.size) {
      for (const [id, contribution] of room.contributors)
        contexts.set(id, contribution.context)
    } else {
      for (const connection of document.getConnections())
        if (!connection.readOnly)
          contexts.set(connection.context.userId, connection.context)
      // Last-disconnect cache flush still has the authenticated opening context.
      if (!contexts.size)
        for (const [id, context] of room.contexts) contexts.set(id, context)
    }
    for (const context of contexts.values()) {
      try {
        const current = await access.revalidate(context)
        if (current.opened.readOnly) {
          room.closed = true
          closeDocument(document, "collab.closed")
          return null
        }
        return current
      } catch {
        // A removed contributor is retained for audit attribution, but cannot
        // authorize the checkpoint. Try another authenticated writer.
      }
    }
    return null
  }
  /** One checkpoint, in the command that owns this target's text.
   * Mentions are an issue's own policy (S2): a project, an initiative or an
   * artifact carries none (the raw format admits no rich structure, and those
   * descriptions hold no mentions today), so those commands take no inserters
   * and the room's pending row stays mentionless. An artifact checkpoint also
   * answers with the hash of the body it wrote: the room's clients read it off
   * the "stored" receipt as proof of persistence (no text crosses the socket
   * in the message). */
  async function checkpointRoom(
    actor: WorkspaceActor,
    args: {
      contributorUserIds: string[]
      description: string
      generation: string
      mentionInserters: Record<string, string>
      observedDescription: string
      state: Buffer
      target: CollabTarget
    },
  ): Promise<{
    bodyMarkdownHash?: string
    changed: boolean
    pendingInvalidKey?: string
  }> {
    const { target } = args
    if (target.type === "artifact") {
      const result = await checkpointArtifactCollab(db, actor, {
        artifactId: target.id,
        bodyMarkdown: args.description,
        contributorUserIds: args.contributorUserIds,
        generation: args.generation,
        observedBodyMarkdown: args.observedDescription,
        state: args.state,
      })
      return {
        bodyMarkdownHash: result.bodyMarkdownHash,
        changed: result.changed,
        pendingInvalidKey: result.discarded
          ? TARGET_PENDING_INVALID.artifact
          : undefined,
      }
    }
    if (target.type === "issue") {
      const result = await checkpointIssueCollab(db, actor, {
        contributorUserIds: args.contributorUserIds,
        description: args.description,
        generation: args.generation,
        issueId: target.id,
        mentionInserters: args.mentionInserters,
        observedDescription: args.observedDescription,
        state: args.state,
      })
      return {
        changed: result.changed,
        pendingInvalidKey: result.discardedMentions
          ? TARGET_PENDING_INVALID.issue
          : undefined,
      }
    }
    const result = await checkpointDescriptionCollab(db, actor, {
      contributorUserIds: args.contributorUserIds,
      description: args.description,
      generation: args.generation,
      observedDescription: args.observedDescription,
      state: args.state,
      target,
    })
    return {
      changed: result.changed,
      pendingInvalidKey: result.discardedPending
        ? TARGET_PENDING_INVALID[target.type]
        : undefined,
    }
  }
  /** The live canonical texts of loaded rooms, keyed by document name, in the
   * commands that own each kind of room: the two kinds of description and the
   * artifact bodies. */
  async function loadedDescriptions(
    targets: readonly CollabTarget[],
  ): Promise<Map<string, { description: string; descriptionHash: string }>> {
    const artifactIds: string[] = []
    const issueIds: string[] = []
    const descriptions: DescriptionTarget[] = []
    for (const target of targets)
      if (target.type === "issue") issueIds.push(target.id)
      else if (target.type === "artifact") artifactIds.push(target.id)
      else descriptions.push(target)
    const found = new Map<
      string,
      { description: string; descriptionHash: string }
    >()
    for (const row of await listIssueCollabDescriptions(db, issueIds))
      found.set(roomKey({ id: row.issueId, type: "issue" }), row)
    for (const row of await listArtifactCollabBodies(db, artifactIds))
      found.set(roomKey({ id: row.artifactId, type: "artifact" }), {
        description: row.bodyMarkdown,
        descriptionHash: row.bodyMarkdownHash,
      })
    for (const row of await listDescriptionCollabDescriptions(db, descriptions))
      found.set(roomKey({ id: row.targetId, type: row.targetType }), row)
    return found
  }
  function clearThrough(room: Room, revision: number) {
    for (const [id, contribution] of room.contributors)
      if (contribution.revision <= revision) room.contributors.delete(id)
    for (const [id, insertion] of room.mentions)
      if (insertion.revision <= revision) room.mentions.delete(id)
    room.dirty = room.revision > revision
  }
  // The room's persistent shadow: seeded once from the live document and
  // kept equal to it. Every client update is trial-applied to it in
  // beforeSync (and re-applied as a no-op when Hocuspocus reaches the live
  // document), and the mirror applies every server-origin update (external
  // reconciliation, generation writes) so a refused update is always the
  // only divergence, undoable back to the live state.
  // The shadow is built by the room's own format (a raw room trials raw
  // rules): the two codecs keep their own structure rules for the root(s)
  // they admit, and the hub's ceilings stay shared.
  function buildShadow(document: Document): Y.Doc {
    const room = rooms.get(document.name)
    return room && isRawRoom(room)
      ? rawTextShadow(document)
      : collabShadow(document)
  }
  function shadowFor(document: Document): Y.Doc {
    const room = rooms.get(document.name)
    const existing = room?.shadow
    if (existing) return existing
    const shadow = buildShadow(document)
    document.on("update", (update: Uint8Array) => {
      // The room's shadow is swapped after every refusal; mirror into the
      // current one so a rebuild never leaves the mirror detached.
      const current = rooms.get(document.name)?.shadow
      if (current) Y.applyUpdate(current, update)
    })
    if (room) {
      room.shadow = shadow
      room.shadowEstimate = Y.encodeStateAsUpdate(document).byteLength
      room.shadowSinceMeasure = 0
    }
    return shadow
  }
  // A refused update leaves the shadow divergent from the live document
  // (new items, metadata or pending structures the trial integrated). The
  // shadow is rebuilt from the live state, discarding the trial's bytes: a
  // replay of the refused update integrates again against the live clocks
  // and is refused again, and honest writers see the live state again.
  // The rebuild is an O(document) full-state encode, so it runs lazily and
  // once: a refusal only marks the room (shadowDirty), and the next
  // validation rebuilds before it validates. The stale shadow estimate is
  // kept: the refused trial only added bytes to the shadow, so it still
  // bounds the post-rebuild state from above until the next exact measure
  // corrects it.
  function rebuildShadow(document: Document) {
    const room = rooms.get(document.name)
    if (!room) return
    const old = room.shadow
    room.shadow = buildShadow(document)
    old?.destroy()
  }
  // The encoded-state cost of one accepted sync update: its payload plus
  // 24 B per DeleteSet interval, counted without applying the update
  // (Y.decodeUpdate reads the delete set straight out of the payload). A
  // scattered deletion is ~4 B per interval in the update but ~20 B per
  // slice in the encoded state, so the payload alone lets the live state
  // outrun the ceiling estimate by an order of magnitude.
  function updateStateWeight(update: Uint8Array): number {
    let weight = update.byteLength
    try {
      const { structs, ds } = Y.decodeUpdate(update)
      // The new structs weigh the encoded bytes they force beyond their
      // payload (see COLLAB_STRUCT_WEIGHT_BYTES).
      weight += structs.length * COLLAB_STRUCT_WEIGHT_BYTES
      for (const intervals of ds.clients.values())
        weight += intervals.length * COLLAB_DELETE_SET_INTERVAL_COST
    } catch {
      // A payload that does not decode cannot be applied: the shadow trial
      // or Hocuspocus refuses it. The payload weight keeps the estimate
      // honest for the bytes that do land.
    }
    return weight
  }
  async function store(document: Document, room: Room): Promise<void> {
    if (room.closed || !room.dirty) return
    try {
      const bytes = Y.encodeStateAsUpdate(document).byteLength
      if (bytes > COLLAB_MAX_STATE_BYTES) {
        discardRoom(document, bytes)
        return
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await writer(document, room)
        if (!current) {
          if (room.closed) return
          throw { reason: "collab.checkpointPending" }
        }
        const revision = room.revision
        const metadata = document.getMap("cinzel")
        if (metadata.get("generation") !== room.generation)
          document.transact(() => {
            metadata.set("generation", room.generation)
          }, SERVER_ORIGIN)
        const state = Buffer.from(Y.encodeStateAsUpdate(document))
        if (state.byteLength > COLLAB_MAX_STATE_BYTES) {
          discardRoom(document, state.byteLength)
          return
        }
        // A raw room projects its text identity-preserved and stores it
        // verbatim (the domain's normalization is its ceiling check); a rich
        // room keeps the S2 rule of not rewriting the baseline when the AST
        // round-trip is unchanged.
        const raw = isRawRoom(room)
        const md = raw
          ? rawTextStateToMarkdown(state)
          : collabStateToMarkdown(state)
        const description =
          !raw && sameRendererAst(md, room.persisted)
            ? room.persisted
            : TARGET_NORMALIZE[room.target.type](md)
        const contributorUserIds = [...room.contributors.keys()]
        // A prototype-free object: a mention id that is an inherited
        // Object.prototype key (constructor, toString, ...) would resolve to
        // a function on a plain object and poison the pending row. The
        // command's own-property guard is the second layer.
        const mentionInserters: Record<string, string> = Object.create(null)
        for (const [id, insertion] of room.mentions)
          mentionInserters[id] = insertion.by
        try {
          const result = await checkpointRoom(current.actor, {
            contributorUserIds,
            description,
            generation: room.generation,
            mentionInserters,
            observedDescription: room.persisted,
            state,
            target: room.target,
          })
          room.persisted = description
          room.checkpointState = state
          clearThrough(room, revision)
          if (result.pendingInvalidKey)
            logger({
              type: "failure",
              key: result.pendingInvalidKey,
              ...roomRef(room.target),
            })
          if (raw) {
            // An artifact checkpoint always acknowledges the write with the
            // SHA-256 of the body it stored (never the text): a client that
            // just typed can tell its own body from a receipt that carries an
            // older checkpoint's or another writer's content, and an exit with
            // a write guarantee can compare its last text against the receipt.
            // Descriptions keep the bare post-error form (DJA-515 S2, F3).
            room.storeFailed = false
            document.broadcastStateless(
              JSON.stringify({
                bodyHash: result.bodyMarkdownHash,
                type: "stored",
              }),
            )
          } else if (room.storeFailed) {
            room.storeFailed = false
            // The clients saw a checkpoint error from this room and this
            // successful write settles it: acknowledge exactly once. Socket
            // messages arrive in order and this document's stores never
            // overlap (saveMutex), so a "stored" after an error proves a
            // later store wrote (DJA-515 S2, F3).
            document.broadcastStateless(JSON.stringify({ type: "stored" }))
          }
          logger({
            type: "checkpoint",
            ...roomRef(room.target),
            changed: result.changed,
          })
          return
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "CONFLICT")
            throw error
          const fresh = await access.revalidate(current.context)
          if (fresh.opened.readOnly) {
            room.closed = true
            closeDocument(document, "collab.closed")
            return
          }
          if (!reconcileExternal(document, room, fresh.opened.description))
            return
        }
      }
      throw { reason: "collab.checkpointPending" }
    } catch (error) {
      let storeFailedKey: string | undefined
      if (error instanceof AppError) {
        if (TARGET_CLOSED_KEYS[room.target.type].includes(error.key)) {
          room.closed = true
          closeDocument(document, "collab.closed")
          return
        }
        if (error.key === TARGET_TOO_LONG[room.target.type]) {
          room.storeFailed = true
          document.broadcastStateless(
            JSON.stringify({ type: "error", key: error.key }),
          )
          // A failing store leaves the document loaded, including after the
          // last disconnect. The next change/store can retry without data loss.
          throw { reason: "collab.checkpointPending" }
        }
        storeFailedKey = error.key
      } else {
        storeFailedKey = "errors.common.unknown"
      }
      // Any other reason the room cannot be stored is logged (issue and key,
      // never the text) and the clients receive the stateless error, so the
      // state is visible instead of being lost silently at the TTL.
      room.storeFailed = true
      document.broadcastStateless(
        JSON.stringify({ type: "error", key: storeFailedKey }),
      )
      logger({
        type: "storeFailed",
        key: storeFailedKey,
        ...roomRef(room.target),
      })
      throw { reason: "collab.checkpointPending" }
    }
  }
  function reconcileExternal(
    document: Document,
    room: Room,
    description: string,
  ): boolean {
    // The merge returns the reconciled baseline; the next external write must
    // merge from it, or it re-applies the previous write's delta onto the old
    // checkpoint state and duplicates the text.
    const merged = isRawRoom(room)
      ? mergeRawTextMarkdown(
          document,
          room.checkpointState,
          description,
          SERVER_ORIGIN,
        )
      : mergeCollabMarkdown(
          document,
          room.checkpointState,
          description,
          SERVER_ORIGIN,
        )
    if (!merged) {
      room.closed = true
      room.contributors.clear()
      room.mentions.clear()
      logger({
        type: "external",
        reason: "collab.unsupported",
        ...roomRef(room.target),
      })
      closeDocument(document, "collab.unsupported")
      return false
    }
    room.checkpointState = merged
    room.persisted = description
    rescanRoomMentions(document, room)
    room.revision++
    room.dirty = true
    scheduleIdle(document, room)
    return true
  }
  /**
   * The mention bookkeeping every path that moves the live text outside a
   * client update shares (external reconciliation, the live-room write):
   * rescan the live counts (the surrounding merge is already O(document))
   * and drop the pending authorship of the ids the scan emptied. A raw room
   * holds no mentions to rescan.
   */
  function rescanRoomMentions(document: Document, room: Room): void {
    if (isRawRoom(room)) return
    const counts = room.mentionCounts
    const fresh = collabMentionCounts(document)
    for (const [id, value] of fresh) counts.set(id, value)
    for (const [id] of [...counts]) if (!fresh.has(id)) counts.delete(id)
    for (const [id] of [...room.mentions])
      if ((counts.get(id) ?? 0) <= 0) room.mentions.delete(id)
  }
  function scheduleIdle(document: Document, room: Room) {
    if (room.idleTimer) clearTimeout(room.idleTimer)
    const revision = room.revision
    room.idleTimer = setTimeout(() => {
      void document.saveMutex
        .runExclusive(async () => {
          if (
            rooms.get(document.name) !== room ||
            room.revision !== revision ||
            stopping
          )
            return
          await store(document, room)
          // The idle timer ends a description session (S2/S3 semantics). An
          // artifact room must not finalize while its people are still
          // connected: a finalize records the session's version, so pausing
          // to think would emit one version and one event per pause, against
          // the ADR cadence (history at the last exit and at the domain's
          // ~10-minute checkpoint cadence, which the checkpoint command
          // itself applies). A room whose last connection already left
          // finalizes here like any other: that is the last exit.
          if (
            room.revision === revision &&
            (room.target.type !== "artifact" ||
              document.getConnectionsCount() === 0)
          )
            await finalize(room.target)
        })
        .catch(() =>
          logger({ type: "failure", key: "collab.idleFinalizeFailed" }),
        )
    }, idleMs)
    room.idleTimer.unref()
  }
  function discardRoom(document: Document, bytes: number) {
    const room = rooms.get(document.name)
    if (!room) return
    room.closed = true
    room.dirty = false
    if (room.idleTimer) clearTimeout(room.idleTimer)
    if (room.invalidTimer) clearTimeout(room.invalidTimer)
    clearDocumentPresence(document)
    logger({ type: "discard", bytes, ...roomRef(room.target) })
    closeDocument(document, "collab.tooLarge")
  }
  const releases = new WeakMap<Connection<CollabContext>, () => void>()
  const presence = new WeakMap<Connection<CollabContext>, Presence>()
  const awarenessPackets = new WeakMap<Connection<CollabContext>, Uint8Array>()
  const presenceOwners = new WeakMap<
    Document,
    Map<number, Connection<CollabContext>>
  >()
  const presenceDestroyBound = new WeakSet<Document>()
  function clearPendingPresence(presenceState: Presence) {
    if (presenceState.pendingTimer) clearTimeout(presenceState.pendingTimer)
    presenceState.pendingTimer = undefined
    presenceState.pending = undefined
    presenceState.pendingClientId = undefined
    presenceState.pendingHasState = undefined
  }
  function clearDocumentPresence(document: Document) {
    for (const connection of document.getConnections()) {
      const presenceState = presence.get(connection)
      if (presenceState) clearPendingPresence(presenceState)
      awarenessPackets.delete(connection)
    }
  }
  function schedulePendingPresence(options: PendingPresenceOptions) {
    const {
      clientId,
      connection,
      document,
      hasState,
      owners,
      presence: presenceState,
      update,
    } = options
    presenceState.pending = update.slice()
    presenceState.pendingClientId = clientId
    presenceState.pendingHasState = hasState
    if (presenceState.pendingTimer) return
    const delay = Math.max(0, presenceState.start + 1000 - Date.now())
    presenceState.pendingTimer = setTimeout(() => {
      presenceState.pendingTimer = undefined
      const pending = presenceState.pending
      const pendingClientId = presenceState.pendingClientId
      const pendingHasState = presenceState.pendingHasState
      presenceState.pending = undefined
      presenceState.pendingClientId = undefined
      presenceState.pendingHasState = undefined
      if (
        !pending ||
        connection.readOnly ||
        !document.hasConnection(connection) ||
        rooms.get(document.name)?.closed
      )
        return
      document.applyAwarenessUpdate(connection, pending)
      if (
        pendingClientId !== undefined &&
        pendingHasState === false &&
        !document.awareness.getStates().has(pendingClientId) &&
        owners.get(pendingClientId) === connection
      )
        owners.delete(pendingClientId)
    }, delay)
    presenceState.pendingTimer.unref()
  }
  function bindPresenceDestroy(document: Document) {
    if (presenceDestroyBound.has(document)) return
    presenceDestroyBound.add(document)
    document.on("destroy", () => clearDocumentPresence(document))
  }
  // The live-room read (CIN-89): the option answers only with both the
  // secret and the authorizer — a missing or empty secret is as good as
  // absent, and without the domain hook the hub would trust the signature
  // alone. When disabled, the exact RPC path stays the default 404.
  const liveRoom = options.liveRoomRpc
  const liveRoomEnabled =
    typeof liveRoom?.authorize === "function" &&
    (typeof liveRoom.secret === "string"
      ? liveRoom.secret.length > 0
      : liveRoom.secret instanceof Uint8Array && liveRoom.secret.byteLength > 0)
  const liveRoomReplay = createLiveRoomReplayGuard()
  /**
   * The actor behind a verified envelope: the injected authorizer answers
   * from the database, and the answer must be the accountable MCP identity
   * the envelope signed — an `ai_agent` actor whose `credentialId` is the
   * signed credential and whose `userId`/`workspaceId` match the envelope
   * (the WebSocket sessions of the room stay human; this identity is the
   * reader or writer on the other side of the seam). A null, a throw or any
   * other shape forbids, before any room lookup, so an unauthorized caller
   * learns nothing about rooms.
   */
  async function authorizedLiveRoomActor(
    request: LiveRoomRpcRequest,
  ): Promise<WorkspaceActor | null> {
    if (!liveRoom) return null
    let actor: WorkspaceActor | null
    try {
      actor = await liveRoom.authorize(request)
    } catch {
      actor = null
    }
    if (!actor) return null
    if (
      actor.kind !== "ai_agent" ||
      actor.credentialId !== request.credentialId ||
      actor.userId !== request.userId ||
      actor.workspaceId !== request.workspaceId
    )
      return null
    return actor
  }
  /**
   * The room a verified, authorized request addresses: this process must
   * hold it open under a session, its target must be the signed one, and
   * its workspace (the one its first session opened under) must be the
   * actor's. Any miss is the one absent state: no content, no identity.
   */
  function liveRoomRoom(
    request: LiveRoomRpcRequest,
    actor: WorkspaceActor,
  ): { document: Document; room: Room } | null {
    const name = roomKey({ id: request.target.id, type: request.target.kind })
    const room = rooms.get(name)
    const document = server.hocuspocus.documents.get(name)
    if (
      !room ||
      room.closed ||
      !document ||
      document.getConnections().length === 0 ||
      room.target.type !== request.target.kind ||
      room.target.id !== request.target.id ||
      room.contexts.values().next().value?.workspaceId !== actor.workspaceId
    )
      // Closed, detached or another workspace: for this actor that room is
      // simply not loaded here — one absent state, no content, no identity.
      return null
    return { document, room }
  }
  /**
   * The write behind a verified envelope, once a write hook exists: the
   * same actor and target resolution as the read, then the whole
   * base-compare → commit → publish step under the same `saveMutex` that
   * `beforeHandleMessage` and the checkpoint paths use, so a live-room write
   * never interleaves with a client update, a checkpoint or a lifecycle
   * effect. Inside the mutex the envelope's validity is re-decided (one that
   * lapsed while it queued answers expired, not an absence), the room's
   * identity is reconfirmed and the live canonical text is compared to the
   * envelope's base: a stale base or a payload the room's codec cannot
   * represent (or that pushes the state past the ceiling) refuses with the
   * room and the database untouched. The delta is prepared on a copy seeded
   * with the room's live state — the base the proposal was written against,
   * so text it already carries is never added a second time — reconciled in
   * place by the room's own codec routine; the domain hook — which receives
   * the SHA-256 of the room's persisted text for its own CAS and the
   * normalized request with its metadata untouched — must confirm before
   * anything reaches the document, and the prepared state becomes the room's
   * checkpoint. After a commit the delta publishes with
   * `SERVER_ORIGIN` (the room keeps its generation and presence), the
   * checkpoint baseline advances to the merged state and the persisted text
   * to the agent's body, and human contributions stay for the normal
   * checkpoint/finalization: a later store or exit snapshot carries the
   * agent's body as its base. Once the callback committed, no room-lifecycle
   * effect can turn the answer into an absence — every close or unload path
   * waits on this mutex and finds the write already applied and dirty.
   */
  async function handleLiveRoomWrite(
    request: Extract<LiveRoomRpcRequest, { action: "write" }>,
  ): Promise<LiveRoomRpcOutcome<LiveRoomOutput>> {
    const write = liveRoom?.write
    if (!write) return { output: { kind: "unsupported-action" }, status: "ok" }
    const actor = await authorizedLiveRoomActor(request)
    if (!actor) return { output: { kind: "forbidden" }, status: "ok" }
    const expired = { output: { kind: "expired" }, status: "ok" } as const
    if (request.expiresAtMs <= Date.now()) return expired
    const found = liveRoomRoom(request, actor)
    if (!found) return { status: "room-absent" }
    const { document, room } = found
    try {
      return await document.saveMutex.runExclusive(
        async (): Promise<LiveRoomRpcOutcome<LiveRoomOutput>> => {
          // An expired request cannot authorize a canonical fallback, even if
          // the room closed while this request waited for the lock.
          if (request.expiresAtMs <= Date.now()) return expired
          // The credential or membership may have changed while queued.
          const currentActor = await authorizedLiveRoomActor(request)
          if (!currentActor)
            return { output: { kind: "forbidden" }, status: "ok" }
          if (request.expiresAtMs <= Date.now()) return expired
          // Reconfirm the room's identity now that the mutex is held: a
          // close that raced the resolution is an absence, never a half-write.
          if (
            rooms.get(document.name) !== room ||
            room.closed ||
            document.getConnections().length === 0
          )
            return { status: "room-absent" }
          const liveState = Y.encodeStateAsUpdate(document)
          const liveText = TARGET_NORMALIZE[room.target.type](
            isRawRoom(room)
              ? rawTextStateToMarkdown(liveState)
              : collabStateToMarkdown(liveState),
          )
          // The base must name the room's live text in the target's canonical
          // format — the exact bytes the signed read returned.
          if ((await contentHash(liveText)) !== request.baseHash)
            throw liveRoomConflictError(room.target.type)
          // The domain's own normalization first: its ceilings refuse with
          // the domain's error before the codec or the database is touched.
          const description = TARGET_NORMALIZE[room.target.type](
            request.content,
          )
          // Validate and prepare the delta on a copy seeded with the room's
          // live state — the base the signed read returned and the proposal
          // was written against. The codec root is set on the copy first
          // (raw rooms need their text root materialized), then the room's
          // own in-place reconcile applies the snapshot: text the proposal
          // already carries (a human marker the agent read live) is never
          // added a second time, and a payload the codec cannot represent, or
          // one that pushes the prepared state past the ceiling, ends here
          // without a byte moved anywhere.
          const derived = new Y.Doc()
          try {
            if (isRawRoom(room)) prepareRawTextRoom(derived)
            Y.applyUpdate(derived, liveState)
            const before = Y.encodeStateVector(derived)
            const reconciled = isRawRoom(room)
              ? reconcileRawTextMarkdown(derived, description, SERVER_ORIGIN)
              : reconcileCollabMarkdown(derived, description, SERVER_ORIGIN)
            if (!reconciled)
              // The room cannot carry this payload: the target's conflict
              // answer, no effect.
              throw liveRoomConflictError(room.target.type)
            const prepared = Y.encodeStateAsUpdate(derived)
            if (prepared.byteLength > COLLAB_MAX_STATE_BYTES)
              throw new ValidationError(TARGET_TOO_LONG[room.target.type])
            // The command compares the persisted base and receives the same
            // content we prepared in the room. Nothing has been published.
            const canonicalHash = await contentHash(room.persisted)
            if (request.expiresAtMs <= Date.now()) return expired
            const normalizedRequest =
              request.content === description
                ? request
                : Object.freeze({ ...request, content: description })
            const result = await write({
              actor: currentActor,
              canonicalHash,
              request: normalizedRequest,
            })
            // Confirmed: publish inside this same mutex hold.
            Y.applyUpdate(
              document,
              Y.encodeStateAsUpdate(derived, before),
              SERVER_ORIGIN,
            )
            room.checkpointState = prepared
            room.persisted = description
            rescanRoomMentions(document, room)
            room.revision++
            room.dirty = true
            scheduleIdle(document, room)
            // The published delta is a SERVER_ORIGIN transaction: the
            // server's own update path skips store scheduling for it, so
            // this commit must schedule the debounced checkpoint itself,
            // exactly as the external poll does after merging a
            // server-origin change. Without it the room stays dirty with
            // no store ever coming: the last disconnect finds a dirty room,
            // `beforeUnloadDocument` refuses the unload (which is where the
            // description finalization lives) and the write waits for the
            // idle hook or the invalid-room TTL instead of finalizing at
            // the last exit like a human edit does. The domain text is
            // already durable through the write hook; this store advances
            // the room's checkpoint and clears the dirty flag.
            const storeContext = room.contexts.values().next().value
            if (storeContext)
              void server.hocuspocus.storeDocumentHooks(document, {
                clientsCount: document.getConnectionsCount(),
                document,
                documentName: document.name,
                instance: server.hocuspocus,
                lastContext: storeContext,
                lastTransactionOrigin: SERVER_ORIGIN,
              })
            return { output: { kind: "write", result }, status: "ok" }
          } finally {
            derived.destroy()
          }
        },
      )
    } catch (error) {
      // A business refusal (hub's own conflict, the domain's stale CAS, a
      // validation) answers typed with the class's status; any other error
      // is the contract's transport failure, without a message. Neither
      // touched the CRDT, and neither is a room absence.
      if (error instanceof AppError)
        return {
          output: {
            code: error.code,
            key: error.key,
            kind: "error",
            status: error.status,
          },
          status: "ok",
        }
      throw error
    }
  }
  /**
   * The route behind a verified envelope: reads answer the live text; a
   * write runs only with the injected write hook — without it the action
   * keeps the unsupported-action refusal, since a verified envelope alone
   * authorizes nothing.
   */
  async function handleLiveRoomRead(
    request: LiveRoomRpcRequest,
  ): Promise<LiveRoomRpcOutcome<LiveRoomOutput>> {
    if (request.action === "write") {
      if (!liveRoom?.write)
        return { output: { kind: "unsupported-action" }, status: "ok" }
      return handleLiveRoomWrite(request)
    }
    const actor = await authorizedLiveRoomActor(request)
    if (!actor) return { output: { kind: "forbidden" }, status: "ok" }
    const found = liveRoomRoom(request, actor)
    if (!found) return { status: "room-absent" }
    const state = Buffer.from(Y.encodeStateAsUpdate(found.document))
    const markdown = isRawRoom(found.room)
      ? rawTextStateToMarkdown(state)
      : collabStateToMarkdown(state)
    const content = TARGET_NORMALIZE[found.room.target.type](markdown)
    return {
      output: {
        content,
        contentHash: await contentHash(content),
        kind: "read",
      },
      status: "ok",
    }
  }
  const server = new Server<CollabContext>({
    websocketOptions: { maxPayload: COLLAB_MAX_PAYLOAD_BYTES },
    address: options.host ?? "127.0.0.1",
    port: options.port,
    quiet: true,
    stopOnSignals: false,
    debounce: options.storeDebounceMs ?? 2000,
    maxDebounce: options.storeMaxDebounceMs ?? 10_000,
    async onRequest({ request, response }) {
      if (
        liveRoomEnabled &&
        liveRoom &&
        request.method === "POST" &&
        request.url === LIVE_ROOM_RPC_PATH
      ) {
        respondLiveRoom(
          response,
          await executeLiveRoomRpc(liveRoomWebRequest(request), {
            handler: handleLiveRoomRead,
            nowMs: () => Date.now(),
            replay: liveRoomReplay,
            secret: liveRoom.secret,
          }),
        )
        // The response is written; `throw null` is how this listener tells
        // Hocuspocus not to answer again (its handler swallows a null).
        throw null
      }
      const health =
        request.method === "GET" && request.url === "/collab/health"
      response.writeHead(health ? 200 : 404, { "Content-Type": "text/plain" })
      response.end(health ? "ok" : "Not Found")
      throw null
    },
    async onAuthenticate({
      documentName,
      requestHeaders,
      connectionConfig,
      instance,
    }) {
      let context: CollabContext | undefined
      try {
        if (stopping) throw { reason: "collab.forbidden" }
        const now = Date.now()
        const rate = authRate.get(requestHeaders) ?? { count: 0, start: now }
        if (now - rate.start >= COLLAB_AUTH_WINDOW_MS) {
          rate.count = 0
          rate.start = now
        }
        rate.count += 1
        authRate.set(requestHeaders, rate)
        if (rate.count > COLLAB_AUTH_MAX_PER_WINDOW) {
          throw { reason: "collab.tooManyRequests" }
        }
        const identity = transport.identity(requestHeaders)
        if (!identity) throw { reason: "collab.forbidden" }
        // Refusal backoff: a user whose update was just refused is refused
        // the same document again for a while, without a database round
        // trip (the client already fell back to normal mode on
        // collab.forbidden; the backoff only delays its return).
        const backoff = refusalBackoff.get(
          `${identity.userId}\0${documentName}`,
        )
        if (backoff && Date.now() < backoff) {
          logger({
            type: "refused",
            document: logDocument(documentName),
            reason: "collab.forbidden",
            userId: identity.userId,
          })
          throw { reason: "collab.forbidden" }
        }
        const authenticated = await access.authorize(documentName, identity)
        context = authenticated.context
        connectionConfig.readOnly = authenticated.opened.readOnly
        // A room that does not exist yet must be seedable by its own format
        // (ADR 0006 decision 6): a rich description that would not survive
        // the editor round-trip, or an artifact body this format cannot hold
        // byte-identical, opens in the normal editor instead.
        const raw = context.target.type === "artifact"
        if (
          !instance.documents.has(documentName) &&
          (!authenticated.opened.cache ||
            !roomCacheValid(raw, authenticated.opened.cache)) &&
          !(
            raw
              ? markdownToRawTextState(authenticated.opened.description)
              : markdownToCollabState(authenticated.opened.description)
          ).ok
        )
          throw { reason: "collab.unsupported" }
        transport.admitDocument(requestHeaders, documentName)
        return context
      } catch (error) {
        const reason = refusalReason(error)
        logger({
          type: "refused",
          document: logDocument(documentName),
          reason,
          ...(context ? { userId: context.userId } : {}),
        })
        if (reason === "collab.tooManyRequests")
          transport.closeSocket(requestHeaders, 4403, reason)
        throw { reason }
      }
    },
    async onLoadDocument({ context, document, documentName }) {
      try {
        const { opened } = await access.revalidate(context)
        if (opened.pendingFinalize) await finalize(opened.target)
        const raw = opened.target.type === "artifact"
        const cache =
          opened.cache && roomCacheValid(raw, opened.cache)
            ? opened.cache
            : null
        // A cached state that decodes and applies fine but is invalid as a
        // state (a row written before a newer content rule) is treated as
        // no cache at all: the room seeds from the Markdown, which is the
        // canonical text, so nothing is lost. One log per load.
        if (opened.cache && !cache)
          logger({
            type: "failure",
            key: "collab.cacheInvalid",
            ...roomRef(opened.target),
          })
        const seed = cache
          ? cache
          : raw
            ? markdownToRawTextState(opened.description)
            : markdownToCollabState(opened.description)
        if ("ok" in seed && !seed.ok) throw { reason: "collab.unsupported" }
        const generation = "generation" in seed ? seed.generation : randomUUID()
        const update = "state" in seed ? seed.state : seed.update
        // A raw seed applied to a document whose roots were never prepared
        // decodes `markdown` as a bare AbstractType the projection cannot
        // read; the codec prepares the room's two roots first (S2's shadow
        // follows the same rule for `default`).
        if (raw) prepareRawTextRoom(document)
        Y.applyUpdate(document, update, SERVER_ORIGIN)
        if (document.getMap("cinzel").get("generation") !== generation)
          document.getMap("cinzel").set("generation", generation)
        rooms.set(documentName, {
          checkpointState: cache?.state ?? Y.encodeStateAsUpdate(document),
          closed: false,
          contexts: new Map([[context.userId, context]]),
          contributors: new Map(),
          dirty: !cache && !opened.readOnly,
          generation,
          mentions: new Map(),
          // The raw format holds no mentions; the rich room seeds its live
          // counts from the document, as since S2.
          mentionCounts: raw ? new Map() : collabMentionCounts(document),
          persisted: opened.description,
          revision: 0,
          target: opened.target,
        })
      } catch (error) {
        throw { reason: refusalReason(error) }
      }
    },
    async beforeHandleMessage({ connection, document, update }) {
      awarenessPackets.delete(connection)
      const packet = awarenessPayload(update)
      if (packet) awarenessPackets.set(connection, packet)
      if (!document.hasConnection(connection)) {
        logger({ type: "failure", key: "collab.detachedMessage" })
        connection.readOnly = true
        throw { reason: "collab.forbidden" }
      }
      if (rooms.get(document.name)?.closed) {
        logger({ type: "failure", key: "collab.closedRoomMessage" })
        closeConnection(connection, "collab.forbidden")
        throw { reason: "collab.forbidden" }
      }
      const release = await document.saveMutex.acquire()
      releases.set(connection, release)
    },
    async afterHandleMessage({ connection }) {
      awarenessPackets.delete(connection)
      releases.get(connection)?.()
      releases.delete(connection)
    },
    async beforeSync({ connection, document, type, payload }) {
      // Sync rate: step 1 (type 0) costs five units — its reply is a
      // full-document encodeStateAsUpdate — and step 2 and updates cost one.
      // The budget runs per connection and per user (summing every
      // connection of the user in this process, because one socket
      // addresses up to twenty document sessions); a breach of either closes
      // the whole socket with the rate's reason, before any validation.
      if (type === 0 || type === 1 || type === 2) {
        const now = Date.now()
        const cost = type === 0 ? COLLAB_SYNC_STEP1_COST : 1
        const rate = updateRate.get(connection) ?? { count: 0, start: now }
        if (now - rate.start >= COLLAB_UPDATE_WINDOW_MS) {
          rate.count = 0
          rate.start = now
        }
        rate.count += cost
        updateRate.set(connection, rate)
        if (rate.count > COLLAB_UPDATE_MAX_PER_WINDOW) {
          logger({ type: "failure", key: "collab.updateRate" })
          closeConnection(connection, "collab.tooManyRequests")
          throw { reason: "collab.tooManyRequests" }
        }
        if (now - userSyncSweptAt >= COLLAB_UPDATE_WINDOW_MS) {
          userSyncSweptAt = now
          for (const [key, window] of userSyncRate)
            if (now - window.start >= COLLAB_UPDATE_WINDOW_MS)
              userSyncRate.delete(key)
        }
        const userId = connection.context.userId
        const userRate = userSyncRate.get(userId) ?? { count: 0, start: now }
        if (now - userRate.start >= COLLAB_UPDATE_WINDOW_MS) {
          userRate.count = 0
          userRate.start = now
        }
        userRate.count += cost
        userSyncRate.set(userId, userRate)
        if (userRate.count > COLLAB_USER_SYNC_MAX_PER_WINDOW) {
          logger({ type: "failure", key: "collab.updateRate" })
          closeConnection(connection, "collab.tooManyRequests")
          throw { reason: "collab.tooManyRequests" }
        }
        // Broadcast bytes: step 2 and updates are sent to every peer of the
        // room, so their payload also weighs against the user's byte budget
        // (a 400 KB churn at 16 updates/s fits the unit budgets and alone
        // terminates a slow peer's socket). Step 1 consumes nothing: its
        // reply goes only to the asker and it already costs five units. A
        // breach closes the whole socket like the unit budgets, before any
        // shadow validation: an update cannot be dropped silently, because
        // the documents would diverge.
        if (type === 1 || type === 2) {
          if (!chargeUserBroadcast(userId, payload.byteLength, now)) {
            logger({ type: "failure", key: "collab.broadcastBudget" })
            closeConnection(connection, "collab.tooManyRequests")
            throw { reason: "collab.tooManyRequests" }
          }
        }
      }
      // Step 1 carries the client's state vector, not an update, and a
      // read-only peer sends none: neither is validated on the shadow.
      if (type === 0 || connection.readOnly) return
      const room = rooms.get(document.name)
      // A refusal left the shadow divergent from the live document: rebuild
      // once, at this next validation (refusals only mark the room, so
      // consecutive refusals cost a single rebuild).
      if (room?.shadowDirty) {
        room.shadowDirty = false
        rebuildShadow(document)
      }
      const shadow = shadowFor(document)
      // The room's format decides which codec's guards read this update; the
      // two verdict shapes share the refusal reasons, and only the rich one
      // carries a mention delta (the raw format has no mentions).
      const raw = room !== undefined && isRawRoom(room)
      let verdict: {
        allowed: boolean
        mentions?: Map<string, number>
        reason?: string
      }
      try {
        verdict = raw
          ? inspectRawTextShadowUpdate(shadow, payload)
          : inspectShadowUpdate(shadow, payload)
      } catch {
        verdict = { allowed: false, reason: "invalid" }
      }
      if (!verdict.allowed) {
        logger({
          type: "failure",
          key: `collab.rejectedUpdate.${verdict.reason ?? "invalid"}`,
        })
        // A refusal closes the whole socket (every session connection),
        // marks the shadow dirty for the lazy rebuild of the next
        // validation, and backs the user off for a while: the client
        // already falls back to normal mode, so the backoff only delays its
        // return to collaborative mode.
        if (room) room.shadowDirty = true
        recordRefusalBackoff(connection.context.userId, document.name)
        closeConnection(connection, "collab.forbidden")
        throw { reason: "collab.forbidden" }
      }
      // The shadow now carries the post-update state: record the mention
      // delta the trial read off the shadow so onChange can attribute the
      // absent-to-present transitions without a full-document scan. A raw
      // trial reads no mentions; its delta is the empty map.
      pendingMentions.set(connection, verdict.mentions ?? new Map())
      if (!room) return
      // State ceiling: the estimate is the last exact measure plus the
      // accepted work since it — the update bytes plus the DeleteSet weight
      // — and the exact measure of the shadow (which already carries the
      // trial) runs at most once per 64 KiB accepted since the last one, so
      // a live document sitting near the ceiling costs one full encode per
      // 64 KiB of accepted updates, not per update. Contract: the live
      // state never exceeds the ceiling + 64 KiB + one in-flight update.
      const weight = updateStateWeight(payload)
      room.shadowEstimate = (room.shadowEstimate ?? 0) + weight
      room.shadowSinceMeasure = (room.shadowSinceMeasure ?? 0) + weight
      if (
        room.shadowEstimate > COLLAB_MAX_STATE_BYTES &&
        (room.shadowSinceMeasure ?? 0) >= COLLAB_EXACT_MEASURE_INTERVAL_BYTES
      ) {
        const exact = Y.encodeStateAsUpdate(shadow).byteLength
        room.shadowEstimate = exact
        room.shadowSinceMeasure = 0
        if (exact > COLLAB_MAX_STATE_BYTES) {
          discardRoom(document, exact)
          throw { reason: "collab.tooLarge" }
        }
      }
    },
    async beforeHandleAwareness({
      connection,
      context,
      states,
      removedClients,
      document,
    }) {
      if (!connection || !context) {
        states.clear()
        removedClients.clear()
        return
      }
      bindPresenceDestroy(document)
      const now = Date.now()
      const prior = presence.get(connection) ?? {
        count: 0,
        start: now,
        violations: 0,
      }
      if (!prior.closeBound) {
        prior.closeBound = true
        connection.onClose(() => {
          clearPendingPresence(prior)
          awarenessPackets.delete(connection)
          presence.delete(connection)
        })
      }
      presence.set(connection, prior)
      if (
        states.size === 0 &&
        removedClients.size > 0 &&
        prior.clientId === undefined
      ) {
        // An unbound presence removal cannot remove any accepted state
        // unless it targets a client id another connection owns. A client
        // re-sends its empty state on every awareness round trip, so the
        // benign no-op is dropped without a strike; a hostile one counts.
        const owners = presenceOwners.get(document)
        const hostile = [...removedClients].some((id) => {
          const owner = owners?.get(id)
          return owner !== undefined && owner !== connection
        })
        if (!hostile) {
          removedClients.clear()
          return
        }
      }
      if (now - prior.start >= 1000) {
        prior.start = now
        prior.count = 0
      }
      prior.count++
      // A bare awareness frame carries no state and no removal: the sync
      // exchange sends one. It cannot violate anything, so it is dropped
      // without a strike (still counted against the message rate).
      if (states.size === 0 && removedClients.size === 0) return
      const ids = [...new Set([...states.keys(), ...removedClients])]
      const owners =
        presenceOwners.get(document) ??
        new Map<number, Connection<CollabContext>>()
      presenceOwners.set(document, owners)
      const rateLimited = prior.count > 10
      let valid = !connection.readOnly && ids.length === 1
      for (const id of ids)
        if (owners.has(id) && owners.get(id) !== connection) valid = false
      for (const [id, state] of states) {
        const claimedUser: unknown = state.user
        if (Buffer.byteLength(JSON.stringify(state)) > 8192) valid = false
        // A state without a user field is the client's anonymous local
        // state (the Y.Awareness default `{}`): it cannot claim anyone and
        // is forwarded without a strike. A state that carries a user must
        // claim this connection's authenticated user.
        else if (
          claimedUser !== undefined &&
          (typeof claimedUser !== "object" ||
            claimedUser === null ||
            !("id" in claimedUser) ||
            claimedUser.id !== context.userId)
        )
          valid = false
        if (prior.clientId !== undefined && prior.clientId !== id) valid = false
      }
      for (const id of removedClients) if (prior.clientId !== id) valid = false
      if (!valid) {
        states.clear()
        removedClients.clear()
        const violations = ++prior.violations
        logger({
          type: "awarenessRejected",
          document: document.name,
          reason: "invalid",
          violations,
          closes: violations >= 2,
        })
        if (violations >= 2) closeConnection(connection, "collab.forbidden")
      } else if (rateLimited) {
        const id = ids[0]
        const state = id === undefined ? null : (states.get(id) ?? null)
        states.clear()
        removedClients.clear()
        const packet = awarenessPackets.get(connection)
        const canonical =
          packet &&
          id !== undefined &&
          canonicalAwarenessPayload(packet, id, state)
        if (canonical && id !== undefined) {
          // The pending-presence path still broadcasts the accepted packet
          // to the room's other peers, so it consumes the byte budget too.
          // A breach drops it without a strike and without closing (the
          // states and removals are already cleared, so nothing reaches
          // the document).
          if (!chargeUserBroadcast(context.userId, packet.byteLength, now)) {
            logUserBroadcastDrop(context.userId, now)
            return
          }
          owners.set(id, connection)
          schedulePendingPresence({
            clientId: id,
            connection,
            document,
            hasState: state !== null,
            owners,
            presence: prior,
            update: canonical,
          })
        }
        prior.clientId = ids[0]
        prior.violations = 0
      } else {
        // The accepted awareness packet is broadcast to the room's other
        // peers, so its size consumes the user's byte budget (the raw
        // packet, or the JSON state when the message carried no packet).
        // A breach drops the packet without a strike and without closing:
        // the budget bounds the broadcast bytes, not the client.
        const acceptedPacket = awarenessPackets.get(connection)
        const chargeBytes = acceptedPacket
          ? acceptedPacket.byteLength
          : Buffer.byteLength(JSON.stringify(states.get(ids[0]) ?? null))
        if (!chargeUserBroadcast(context.userId, chargeBytes, now)) {
          states.clear()
          removedClients.clear()
          logUserBroadcastDrop(context.userId, now)
          return
        }
        prior.clientId = ids[0]
        for (const id of states.keys()) owners.set(id, connection)
        for (const id of removedClients) owners.delete(id)
        prior.violations = 0
      }
    },
    async onDisconnect({ document, documentName, requestHeaders }) {
      transport.releaseDocument(requestHeaders, documentName)
      const owners = presenceOwners.get(document)
      for (const [id, owner] of owners ?? [])
        if (!document.getConnections().includes(owner)) owners?.delete(id)
      const room = rooms.get(documentName)
      if (
        !room ||
        document.getConnectionsCount() !== 0 ||
        !room.dirty ||
        room.closed
      )
        return
      if (room.invalidTimer) clearTimeout(room.invalidTimer)
      room.invalidTimer = setTimeout(() => {
        void document.saveMutex
          .runExclusive(async () => {
            if (
              document.getConnectionsCount() ||
              rooms.get(documentName) !== room
            )
              return
            try {
              await store(document, room)
            } catch {
              /* Keep the last durable checkpoint. */
            }
            try {
              await finalize(room.target)
            } catch {
              logger({ type: "failure", key: "collab.finalizeFailed" })
            } finally {
              room.closed = true
              room.dirty = false
            }
          })
          .then(() => server.hocuspocus.unloadDocument(document))
          .catch(() =>
            logger({ type: "failure", key: "collab.finalizeFailed" }),
          )
      }, options.invalidRoomTtlMs ?? 600_000)
      room.invalidTimer.unref()
    },
    async afterLoadDocument({ context, document, instance }) {
      if (!rooms.get(document.name)?.dirty) return
      // Persist the seed lineage even when the first visitor makes no edit.
      await instance.storeDocumentHooks(document, {
        clientsCount: document.getConnectionsCount(),
        document,
        documentName: document.name,
        instance,
        lastContext: context,
        lastTransactionOrigin: SERVER_ORIGIN,
      })
    },
    async onChange({ connection, context, document, documentName }) {
      if (!connection || connection.readOnly) return
      const room = rooms.get(documentName)
      if (!room || room.closed) return
      room.revision++
      room.dirty = true
      room.contexts.set(context.userId, context)
      room.contributors.set(context.userId, {
        context,
        revision: room.revision,
      })
      if (isRawRoom(room)) {
        // A raw room has no mentions to attribute (its format admits no
        // structure the count scan reads): the contribution above is the
        // whole bookkeeping, and the domain credits the checkpoint's author.
        pendingMentions.delete(connection)
        scheduleIdle(document, room)
        return
      }
      let transitioned: ReadonlyMap<string, number>
      const delta = pendingMentions.get(connection) ?? null
      pendingMentions.delete(connection)
      const counts = room.mentionCounts
      if (delta) {
        // The shadow trial already read the touched nodes for this exact
        // message: apply the per-id delta without scanning the document.
        // The zero cleanup touches only the ids of this update's own
        // delta — an id that reached zero must be one the delta touched —
        // so no accepted update copies the whole map (O(mention ids) per
        // update).
        for (const [id, by] of delta) counts.set(id, (counts.get(id) ?? 0) + by)
        for (const id of delta.keys())
          if ((counts.get(id) ?? 0) <= 0) counts.delete(id)
        transitioned = delta
      } else {
        // A transaction the trial did not see (a read-only peer's update):
        // rescan the live document once, at the Yjs level, and diff it
        // against the known counts.
        try {
          const fresh = collabMentionCounts(document)
          const moved = new Map<string, number>()
          for (const [id, value] of fresh) {
            const before = counts.get(id) ?? 0
            if (value !== before) moved.set(id, value - before)
          }
          for (const [id, value] of counts)
            if (!fresh.has(id)) moved.set(id, -value)
          for (const [id, by] of moved)
            counts.set(id, (counts.get(id) ?? 0) + by)
          // The same delta-scoped cleanup: only the moved ids can have
          // newly reached zero (the invariant is that the map never holds a
          // zero entry).
          for (const id of moved.keys())
            if ((counts.get(id) ?? 0) <= 0) counts.delete(id)
          transitioned = moved
        } catch {
          room.closed = true
          closeDocument(document, "collab.unsupported")
          return
        }
      }
      // A mention is attributed to this connection exactly when its live
      // count goes from zero to positive by this update: a label edit, a
      // move or a re-applied formatting keeps the count positive and
      // attributes nothing, and a count that reaches zero drops the pending
      // authorship.
      for (const [id, by] of transitioned) {
        const now = counts.get(id) ?? 0
        if (by > 0 && now > 0 && now - by <= 0)
          room.mentions.set(id, {
            by: context.userId,
            revision: room.revision,
          })
        if (now <= 0) room.mentions.delete(id)
      }
      scheduleIdle(document, room)
    },
    async onStoreDocument({ document, documentName }) {
      const room = rooms.get(documentName)
      if (room) await store(document, room)
    },
    async beforeUnloadDocument({ documentName }) {
      const room = rooms.get(documentName)
      if (room?.dirty && !room.closed) throw null
      if (room) {
        unloading.set(documentName, room)
      }
    },
    async afterUnloadDocument({ documentName }) {
      const room = unloading.get(documentName)
      unloading.delete(documentName)
      if (room) {
        if (room.shadow) {
          room.shadow.destroy()
          room.shadow = undefined
        }
        const document = server.hocuspocus.documents.get(documentName)
        if (document) clearDocumentPresence(document)
        if (room.idleTimer) clearTimeout(room.idleTimer)
        if (room.invalidTimer) clearTimeout(room.invalidTimer)
        if (rooms.get(documentName) === room) rooms.delete(documentName)
        try {
          await finalize(room.target)
        } catch {
          // Pending effects remain durable for the next startup sweep.
          logger({ type: "failure", key: "collab.finalizeFailed" })
        }
      }
    },
    async onDestroy() {
      clearInterval(revalidation)
      clearInterval(externalPoll)
      for (const document of server.hocuspocus.documents.values())
        clearDocumentPresence(document)
      transport.close()
    },
  })
  const transport = installCollabTransport({
    access,
    env,
    server,
    ipHeader: options.ipHeader,
    logger,
    maxConnections: options.maxConnections,
  })
  const createDocument = server.hocuspocus.createDocument.bind(
    server.hocuspocus,
  )
  server.hocuspocus.createDocument = async (name, request, ...rest) => {
    try {
      return await createDocument(name, request, ...rest)
    } catch (error) {
      transport.releaseDocument(request.headers, name)
      throw error
    }
  }
  let polling = false
  const externalPoll = setInterval(() => {
    if (polling || stopping || rooms.size === 0) return
    polling = true
    const loaded = [...server.hocuspocus.documents.values()].flatMap(
      (document) => {
        const room = rooms.get(document.name)
        return room && !room.closed
          ? [{ document, room, observed: room.persisted }]
          : []
      },
    )
    void (async () => {
      const descriptions = await loadedDescriptions(
        loaded.map(({ room }) => room.target),
      )
      if (stopping) return
      for (const { document, room, observed } of loaded) {
        const row = descriptions.get(roomKey(room.target))
        if (!row || row.descriptionHash === (await contentHash(observed)))
          continue
        await document.saveMutex.runExclusive(() => {
          if (
            stopping ||
            room.closed ||
            rooms.get(document.name) !== room ||
            room.persisted !== observed
          )
            return
          if (!reconcileExternal(document, room, row.description)) return
          const context = room.contexts.values().next().value
          if (context)
            void server.hocuspocus.storeDocumentHooks(document, {
              clientsCount: document.getConnectionsCount(),
              document,
              documentName: document.name,
              instance: server.hocuspocus,
              lastContext: context,
              lastTransactionOrigin: SERVER_ORIGIN,
            })
        })
      }
    })()
      .catch(() =>
        logger({ type: "failure", key: "collab.externalPollFailed" }),
      )
      .finally(() => {
        polling = false
      })
  }, externalPollMs)
  externalPoll.unref()
  const checkAccess = createRevalidationQueue()
  const interval = Math.min(options.revalidateMs ?? 45000, 45000)
  let checking = false
  // Consecutive indeterminate rounds per connection: one round past its
  // deadline does not close; only the second one does.
  const indeterminateRounds = new WeakMap<Connection<CollabContext>, number>()
  // The per-id mention delta the trial read off the shadow for each
  // connection's last accepted sync message: onChange applies it to the
  // room's live counts instead of scanning the whole document.
  const pendingMentions = new WeakMap<
    Connection<CollabContext>,
    Map<string, number>
  >()
  const revalidation = setInterval(() => {
    if (checking || stopping) return
    // Abandoned checks that are still pending: past the ceiling a round
    // would only add more unanswered checks, so it is skipped and logged.
    // A skipped round is indeterminate for every connection (fail-closed):
    // a second consecutive indeterminate round (skip or timeout) closes.
    if (checkAccess.abandoned >= REVALIDATION_ABANDONED_CAP) {
      logger({ type: "failure", key: "collab.revalidationSkipped" })
      const skipped = [...server.hocuspocus.documents.values()].flatMap(
        (document) => document.getConnections(),
      )
      for (const connection of skipped) {
        const rounds = (indeterminateRounds.get(connection) ?? 0) + 1
        indeterminateRounds.set(connection, rounds)
        if (rounds >= 2) closeConnection(connection, "collab.forbidden")
      }
      return
    }
    checking = true
    const connections = [...server.hocuspocus.documents.values()].flatMap(
      (document) =>
        document
          .getConnections()
          .map((connection) => ({ document, connection })),
    )
    // Run at half the maximum window; queue time counts toward every deadline.
    void Promise.all(
      connections.map(async ({ document, connection }) => {
        let current: Awaited<ReturnType<typeof access.revalidate>>
        let opened: OpenCollabResult
        try {
          current = await checkAccess.check(
            () => access.revalidate(connection.context),
            interval / 2,
          )
          opened = current.opened
        } catch (error) {
          if (error === REVALIDATION_TIMEOUT) {
            // Inconclusive: the first round keeps the connection; a second
            // consecutive indeterminate round for the same connection closes.
            const rounds = (indeterminateRounds.get(connection) ?? 0) + 1
            indeterminateRounds.set(connection, rounds)
            if (rounds >= 2) closeConnection(connection, "collab.forbidden")
            return
          }
          // A definite failure (session gone, member removed or banned,
          // issue moved) still closes immediately. Authorization is never
          // cached, so there is no stale grant to drop: the next
          // authentication re-checks the database and is refused.
          closeConnection(connection, "collab.forbidden")
          return
        }
        indeterminateRounds.delete(connection)
        if (opened.readOnly !== connection.readOnly)
          closeConnection(connection, "collab.closed")
        else if (!opened.readOnly) {
          const room = rooms.get(document.name)
          if (
            room &&
            opened.description !== room.persisted &&
            !room.refreshing
          ) {
            room.refreshing = true
            void document.saveMutex
              .runExclusive(async () => {
                room.dirty = true
                await store(document, room)
              })
              .catch(() =>
                logger({ type: "failure", key: "collab.checkpointPending" }),
              )
              .finally(() => {
                room.refreshing = false
              })
          }
        }
      }),
    ).finally(() => {
      checking = false
    })
  }, interval / 2)
  revalidation.unref()
  let shuttingDown: Promise<void> | undefined
  lifecycle.set(server, {
    stats: () => ({
      userSyncWindows: userSyncRate.size,
      refusalBackoffs: refusalBackoff.size,
      mentionCountEntries: [...rooms.values()].reduce(
        (entries, room) => entries + room.mentionCounts.size,
        0,
      ),
      userBroadcastBuckets: userBroadcastBuckets.size,
    }),
    shutdown() {
      shuttingDown ??= (async () => {
        stopping = true
        clearInterval(revalidation)
        clearInterval(externalPoll)
        let failed = false
        try {
          for (const document of server.hocuspocus.documents.values()) {
            const room = rooms.get(document.name)
            if (!room) continue
            clearDocumentPresence(document)
            if (room.idleTimer) clearTimeout(room.idleTimer)
            if (room.invalidTimer) clearTimeout(room.invalidTimer)
            await document.saveMutex.runExclusive(async () => {
              try {
                await store(document, room)
              } catch {
                failed = true
                room.closed = true
                room.dirty = false
                logger({
                  type: "discard",
                  ...roomRef(room.target),
                  bytes: Y.encodeStateAsUpdate(document).byteLength,
                })
              }
              try {
                await finalize(room.target)
              } catch {
                failed = true
                logger({ type: "failure", key: "collab.finalizeFailed" })
              }
            })
          }
        } finally {
          for (const document of [...server.hocuspocus.documents.values()]) {
            const room = rooms.get(document.name)
            if (room) {
              room.closed = true
              room.dirty = false
            }
            clearDocumentPresence(document)
            closeDocument(document, "collab.closed")
            await server.hocuspocus.debouncer.executeNow(
              `onStoreDocument-${document.name}`,
            )
            await document.saveMutex.waitForUnlock()
            await server.hocuspocus.unloadDocument(document)
          }
          await server.destroy()
        }
        if (failed) throw { reason: "collab.shutdownFailed" }
      })()
      return shuttingDown
    },
  })
  return server
}

export function collabHubStats(
  server: Server<CollabContext>,
): CollabHubStats | undefined {
  return lifecycle.get(server)?.stats()
}

export async function shutdownCollabHub(
  server: Server<CollabContext>,
): Promise<void> {
  const state = lifecycle.get(server)
  if (state) await state.shutdown()
  else await server.destroy()
}
