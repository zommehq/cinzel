/**
 * The authenticated local envelope between the app/MCP process and the collab
 * hub (CIN-89, the live room). The app signs one short-lived read or write
 * over an internal shared secret; the hub verifies the MAC over the exact
 * body bytes, checks the time window and the nonce, and hands the validated
 * request to an injected handler. No listener is opened here and no domain
 * write happens here: the handler of a later slice revalidates credential,
 * membership and permission and calls the domain commands — the verified
 * signature alone authorizes nothing.
 *
 * The module takes no Node API: WebCrypto, Request, Headers, TextEncoder and
 * zod run in the app's node process, in the hub runtime and in tests alike.
 * Browser headers, cookies, URLs, SQL and a raw user key are never RPC
 * parameters — the signed envelope carries identifiers the app already
 * verified, and nothing else crosses the boundary.
 */
import * as z from "zod"
import { ARTIFACT_KINDS, ARTIFACT_STATUSES } from "@/lib/artifact-fields"
import { initiativeStatuses } from "@/lib/initiative-fields"
import { issuePriorities } from "@/lib/issue-fields"
import { isProjectTargetDate, projectStatuses } from "@/lib/project-fields"

/** The protocol version this slice speaks; any other version refuses. */
export const LIVE_ROOM_RPC_VERSION = 1
/**
 * Domain separation: the MAC covers `DOMAIN 0x00 body-bytes`, so a MAC from
 * another service that shares the secret cannot be replayed into this channel.
 */
export const LIVE_ROOM_RPC_DOMAIN = "cinzel:live-room-rpc:v1"
/** The path the future route will mount; the contract checks the request path. */
export const LIVE_ROOM_RPC_PATH = "/live-room"
/** The one field outside the MAC: the HMAC digest, lowercase hex, 64 chars. */
export const LIVE_ROOM_RPC_MAC_HEADER = "x-cinzel-live-rpc-mac"
/**
 * Budget checked before the body is parsed or fully consumed: the worst body
 * this protocol signs — a full 200,000-unit content (the artifact cap) at six
 * bytes per UTF-16 unit of JSON escape (1,200,000), the 16 KiB of document
 * fields the domain stores (16,384), and 8 KiB for the envelope, the typed
 * metadata and the JSON structure itself. Every legitimate body fits inside
 * it; oversized traffic is refused before its bytes are read or parsed.
 */
export const LIVE_ROOM_RPC_MAX_BODY_BYTES = 1_200_000 + 16_384 + 8_192
/** The signed lifetime ceiling: `exp - iat` must fit inside it. */
export const LIVE_ROOM_RPC_MAX_WINDOW_MS = 30_000
/** A request may come from the future by at most this clock skew. */
export const LIVE_ROOM_RPC_MAX_SKEW_MS = 5_000
/** A shorter secret is as good as absent; an HMAC cannot amplify it. */
export const LIVE_ROOM_RPC_MIN_SECRET_BYTES = 32

const TARGET_KIND_VALUES = ["artifact", "initiative", "project"] as const
export type LiveRoomTargetKind = (typeof TARGET_KIND_VALUES)[number]
export const LIVE_ROOM_RPC_TARGET_KINDS = TARGET_KIND_VALUES

const REJECT_REASONS = ["mac", "replayed", "secret", "shape", "size"] as const
export type LiveRoomRpcRejectReason = (typeof REJECT_REASONS)[number]
/** What a refusal throws or reports: one reason slug, never a body dump. */
export interface LiveRoomRpcRefusal {
  reason: LiveRoomRpcRejectReason
}
export function isLiveRoomRpcRefusal(
  value: unknown,
): value is LiveRoomRpcRefusal {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, "reason") &&
    REJECT_REASONS.includes((value as LiveRoomRpcRefusal).reason)
  )
}

/** The internal hub↔app secret, never a user key and never echoed back. */
export type LiveRoomRpcSecret = Uint8Array | string

const encoder = new TextEncoder()
const HMAC_ALGORITHM = { hash: "SHA-256", name: "HMAC" } as const
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/
const HASH_PATTERN = /^[a-f0-9]{64}$/
const MAC_PATTERN = /^[a-f0-9]{64}$/

const idField = z.string().regex(ID_PATTERN)
const timeField = z.number().int().nonnegative()
const sharedFields = {
  action: z.enum(["read", "write"]),
  cred: idField,
  exp: timeField,
  iat: timeField,
  id: idField,
  kind: z.enum(TARGET_KIND_VALUES),
  nonce: z.string().regex(NONCE_PATTERN),
  usr: idField,
  v: z.literal(LIVE_ROOM_RPC_VERSION),
  ws: idField,
}
/**
 * The strict wire protocol. Every field is signed; unknown keys, a read body
 * with fields, a write body without the content base, an action this slice
 * does not know and any larger version all refuse with `shape`.
 */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
/** A real calendar day `YYYY-MM-DD`; windows and ordering stay the command's. */
const isoDateField = z
  .string()
  .regex(DATE_PATTERN)
  .refine(isProjectTargetDate, { message: "not a calendar date" })
const metadataName = z.string().min(1).max(80)
/** The document-fields cap the domain enforces, measured on the same bytes. */
const ARTIFACT_FIELDS_MAX_BYTES = 16_384

/**
 * The typed metadata a write may carry: the fields the matching `update_*`
 * tool moves, with that tool's shape limits. The target, its kind, the
 * caller's identities, the body and the body base are never metadata — the
 * schema gives them no place to enter, so a metadata object cannot redirect
 * the write, rename the body or move its base. Date windows, the resulting
 * date order and the membership checks stay the command's: its rejection is
 * the adapter's `AppError`, not a wire refusal.
 */
const projectMetadataSchema = z
  .object({
    leadUserId: idField.nullable().optional(),
    name: metadataName.optional(),
    primaryTeamId: idField.nullable().optional(),
    priority: z.enum(issuePriorities).optional(),
    startDate: isoDateField.nullable().optional(),
    status: z.enum(projectStatuses).optional(),
    targetDate: isoDateField.nullable().optional(),
  })
  .strict()
const initiativeMetadataSchema = z
  .object({
    name: metadataName.optional(),
    ownerUserId: idField.nullable().optional(),
    priority: z.enum(issuePriorities).optional(),
    status: z.enum(initiativeStatuses).optional(),
    targetDate: isoDateField.nullable().optional(),
  })
  .strict()
const artifactMetadataSchema = z
  .object({
    expectedVersion: z.number().int().optional(),
    fields: z.record(z.string(), z.json()).optional(),
    kind: z.enum(ARTIFACT_KINDS).optional(),
    ownerUserId: idField.nullable().optional(),
    status: z.enum(ARTIFACT_STATUSES).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .superRefine((metadata, ctx) => {
    if (metadata.fields === undefined) return
    if (
      encoder.encode(JSON.stringify(metadata.fields)).byteLength >
      ARTIFACT_FIELDS_MAX_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        message: "document fields exceed 16 KiB serialized",
      })
    }
  })
export type LiveRoomProjectMetadata = z.infer<typeof projectMetadataSchema>
export type LiveRoomInitiativeMetadata = z.infer<
  typeof initiativeMetadataSchema
>
export type LiveRoomArtifactMetadata = z.infer<typeof artifactMetadataSchema>
export type LiveRoomWriteMetadata =
  | LiveRoomProjectMetadata
  | LiveRoomInitiativeMetadata
  | LiveRoomArtifactMetadata

/** The content caps are the commands' own: descriptions 20,000, bodies 200,000. */
const descriptionContent = z.string().max(20_000)
const artifactContent = z.string().max(200_000)

function writeBody<M extends Record<string, unknown>>(
  content: z.ZodType<string>,
  metadata: z.ZodType<M>,
) {
  return z
    .object({
      // null is the explicit absence of a base: the hub decides what a room
      // without a valid base may do; the envelope only carries it.
      baseHash: z.string().regex(HASH_PATTERN).nullable(),
      content,
      metadata: metadata.optional(),
    })
    .strict()
}

/**
 * The strict wire protocol. Every field is signed; unknown keys, a read body
 * with fields, a write body without the content base (null or not), metadata
 * that does not match the target kind, an action this slice does not know and
 * any larger version all refuse with `shape`.
 */
const envelopeSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...sharedFields,
      action: z.literal("read"),
      body: z.object({}).strict(),
    })
    .strict(),
  z.discriminatedUnion("kind", [
    z
      .object({
        ...sharedFields,
        action: z.literal("write"),
        body: writeBody(descriptionContent, projectMetadataSchema),
        kind: z.literal("project"),
      })
      .strict(),
    z
      .object({
        ...sharedFields,
        action: z.literal("write"),
        body: writeBody(descriptionContent, initiativeMetadataSchema),
        kind: z.literal("initiative"),
      })
      .strict(),
    z
      .object({
        ...sharedFields,
        action: z.literal("write"),
        body: writeBody(artifactContent, artifactMetadataSchema),
        kind: z.literal("artifact"),
      })
      .strict(),
  ]),
])
type ParsedEnvelope = z.infer<typeof envelopeSchema>

/** The wire object in canonical form: keys in ASCII order, no extra field. */
interface ReadWire {
  action: "read"
  body: Record<string, never>
  cred: string
  exp: number
  iat: number
  id: string
  kind: LiveRoomTargetKind
  nonce: string
  usr: string
  v: number
  ws: string
}
interface WriteWire extends Omit<ReadWire, "action" | "body"> {
  action: "write"
  body: {
    baseHash: string | null
    content: string
    metadata?: Record<string, unknown>
  }
}
type WireEnvelope = ReadWire | WriteWire

const PROJECT_METADATA_KEYS = [
  "leadUserId",
  "name",
  "primaryTeamId",
  "priority",
  "startDate",
  "status",
  "targetDate",
] as const
const INITIATIVE_METADATA_KEYS = [
  "name",
  "ownerUserId",
  "priority",
  "status",
  "targetDate",
] as const
const ARTIFACT_METADATA_KEYS = [
  "expectedVersion",
  "fields",
  "kind",
  "ownerUserId",
  "status",
  "title",
] as const

/**
 * Metadata in canonical wire form: the present keys only, in ASCII order.
 * The schema already refused anything the kind does not carry, so no key can
 * be lost here and no key a sender invented can reach the MAC.
 */
function metadataWire(
  kind: LiveRoomTargetKind,
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const keys: readonly string[] =
    kind === "project"
      ? PROJECT_METADATA_KEYS
      : kind === "initiative"
        ? INITIATIVE_METADATA_KEYS
        : ARTIFACT_METADATA_KEYS
  const out: Record<string, unknown> = {}
  for (const key of keys)
    if (Object.hasOwn(metadata, key)) out[key] = metadata[key]
  return out
}

function toWire(env: ParsedEnvelope): WireEnvelope {
  const shared = {
    cred: env.cred,
    exp: env.exp,
    iat: env.iat,
    id: env.id,
    kind: env.kind,
    nonce: env.nonce,
    usr: env.usr,
    v: env.v,
    ws: env.ws,
  }
  return env.action === "write"
    ? {
        action: "write",
        body: {
          baseHash: env.body.baseHash,
          content: env.body.content,
          ...(env.body.metadata === undefined
            ? {}
            : { metadata: metadataWire(env.kind, env.body.metadata) }),
        },
        ...shared,
      }
    : { action: "read", body: {}, ...shared }
}

interface VerifiedBase<K extends LiveRoomTargetKind = LiveRoomTargetKind> {
  readonly credentialId: string
  readonly expiresAtMs: number
  readonly issuedAtMs: number
  readonly nonce: string
  readonly target: { readonly id: string; readonly kind: K }
  readonly userId: string
  readonly workspaceId: string
}
interface WriteState<K extends LiveRoomTargetKind, Metadata>
  extends VerifiedBase<K> {
  readonly action: "write"
  readonly baseHash: string | null
  readonly content: string
  /** The signed kind, top-level so a handler narrows the state by switching. */
  readonly kind: K
  readonly metadata?: Metadata
}
/**
 * The validated state a handler acts on: what was signed, deep-frozen, so
 * nothing shifts between the MAC check and the domain command. The write
 * variant carries the content, its base (an explicit null says the sender
 * named no base) and the kind's metadata, which is what the domain command
 * applies alongside the content.
 */
export type LiveRoomWriteRequest =
  | WriteState<"project", LiveRoomProjectMetadata>
  | WriteState<"initiative", LiveRoomInitiativeMetadata>
  | WriteState<"artifact", LiveRoomArtifactMetadata>
export type LiveRoomRpcRequest =
  | (VerifiedBase & { readonly action: "read" })
  | LiveRoomWriteRequest

function toVerified(env: ParsedEnvelope): LiveRoomRpcRequest {
  const base = {
    credentialId: env.cred,
    expiresAtMs: env.exp,
    issuedAtMs: env.iat,
    nonce: env.nonce,
    target: { id: env.id, kind: env.kind },
    userId: env.usr,
    workspaceId: env.ws,
  }
  if (env.action === "read")
    return deepFreeze({ action: "read" as const, ...base })
  return deepFreeze({
    action: "write" as const,
    baseHash: env.body.baseHash,
    content: env.body.content,
    kind: env.kind,
    ...(env.body.metadata === undefined ? {} : { metadata: env.body.metadata }),
    ...base,
  }) as LiveRoomWriteRequest
}

/**
 * What the handler reports after it revalidated membership and permission and
 * ran the domain command. `transport-error` is the handler's own failure to
 * reach or run its effect; `room-absent` is a target the hub has no live room
 * for. A business refusal of the action itself is the handler's `ok` output
 * shaped by the domain command, not a state of this contract.
 */
export type LiveRoomRpcOutcome<Output> =
  | { status: "ok"; output: Output }
  | { status: "room-absent" }
  | { status: "transport-error" }
export type LiveRoomRpcHandler<Output> = (
  request: LiveRoomRpcRequest,
) => LiveRoomRpcOutcome<Output> | Promise<LiveRoomRpcOutcome<Output>>

/**
 * The five outcomes the contract distinguishes: a valid result, a refusal
 * (one reason slug), an expired envelope, a missing room and a transport
 * failure after authentication. Rejections carry no body, no secret and no
 * crypto internals — only the slug.
 */
export type LiveRoomRpcResult<Output> =
  | { status: "ok"; output: Output; request: LiveRoomRpcRequest }
  | { status: "rejected"; reason: LiveRoomRpcRejectReason }
  | { status: "expired" }
  | { status: "room-absent" }
  | { status: "transport-error" }

/**
 * Single-use nonces, bounded: an entry lives no longer than its own envelope
 * window, which the protocol caps at `LIVE_ROOM_RPC_MAX_WINDOW_MS`, and every
 * claim prunes what the current clock has already outlived.
 */
export interface LiveRoomReplayGuard {
  /** True the first time a nonce is seen at a live instant. */
  claim(nonce: string, expiresAtMs: number, nowMs: number): boolean
  size(): number
}
export function createLiveRoomReplayGuard(): LiveRoomReplayGuard {
  const seen = new Map<string, number>()
  return {
    claim(nonce, expiresAtMs, nowMs) {
      for (const [seenNonce, expires] of seen)
        if (expires <= nowMs) seen.delete(seenNonce)
      if (seen.has(nonce)) return false
      seen.set(nonce, expiresAtMs)
      return true
    },
    size() {
      return seen.size
    },
  }
}

export interface LiveRoomRpcSignBase {
  credentialId: string
  expiresAtMs: number
  issuedAtMs: number
  nonce: string
  secret: LiveRoomRpcSecret | null | undefined
  target: { id: string; kind: LiveRoomTargetKind }
  userId: string
  workspaceId: string
}
/** What the app/MCP side signs. The write body carries the new content, the
 * base it replaces (`null` names no base) and the target kind's metadata; a
 * read has no payload to carry. */
export type LiveRoomRpcSignInput =
  | (LiveRoomRpcSignBase & { action: "read" })
  | (LiveRoomRpcSignBase & {
      action: "write"
      baseHash: string | null
      content: string
      metadata?: LiveRoomWriteMetadata
    })

export interface LiveRoomRpcExecuteOptions<Output> {
  handler: LiveRoomRpcHandler<Output>
  /** Injected clock so the window and the replay prune are testable. */
  nowMs: () => number
  replay: LiveRoomReplayGuard
  secret: LiveRoomRpcSecret | null | undefined
}

/**
 * Builds the signed request: canonical body bytes (keys in ASCII order), the
 * domain-prefixed HMAC-SHA-256 in `LIVE_ROOM_RPC_MAC_HEADER`, POST to the
 * fixed path. A missing, empty, short or otherwise unusable secret and an
 * input outside the strict protocol throw a `LiveRoomRpcRefusal` — sign never
 * produces an envelope the hub would refuse.
 */
export async function signLiveRoomRpc(
  input: LiveRoomRpcSignInput,
): Promise<Request> {
  const keyBytes = secretBytes(input.secret)
  if (!keyBytes) throw { reason: "secret" } satisfies LiveRoomRpcRefusal
  const shared = {
    cred: input.credentialId,
    exp: input.expiresAtMs,
    iat: input.issuedAtMs,
    id: input.target.id,
    kind: input.target.kind,
    nonce: input.nonce,
    usr: input.userId,
    v: LIVE_ROOM_RPC_VERSION as number,
    ws: input.workspaceId,
  }
  const wire: WireEnvelope =
    input.action === "write"
      ? {
          action: "write",
          body: {
            baseHash: input.baseHash,
            content: input.content,
            ...(input.metadata === undefined
              ? {}
              : { metadata: input.metadata }),
          },
          ...shared,
        }
      : { action: "read", body: {}, ...shared }
  const parsed = envelopeSchema.safeParse(wire)
  if (!parsed.success) throw { reason: "shape" } satisfies LiveRoomRpcRefusal
  if (!windowOk(parsed.data))
    throw { reason: "shape" } satisfies LiveRoomRpcRefusal
  const body = encoder.encode(JSON.stringify(toWire(parsed.data)))
  let signature: ArrayBuffer
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      HMAC_ALGORITHM,
      false,
      ["sign"],
    )
    signature = await crypto.subtle.sign("HMAC", key, signedBytes(body))
  } catch {
    throw { reason: "secret" } satisfies LiveRoomRpcRefusal
  }
  return new Request(`http://cinzel.internal${LIVE_ROOM_RPC_PATH}`, {
    body,
    headers: {
      "content-type": "application/json",
      [LIVE_ROOM_RPC_MAC_HEADER]: toHex(new Uint8Array(signature)),
    },
    method: "POST",
  })
}

/**
 * The hub side: reads the body under the budget (the declared length is
 * checked before reading, the stream is capped even without one), verifies
 * the MAC through the WebCrypto verify API over the exact bytes, checks the
 * window, claims the nonce, and calls the handler exactly once — never on a
 * refusal. The handler's own throw maps to `transport-error`; nothing it or
 * the crypto layer raises escapes to the caller.
 */
export async function executeLiveRoomRpc<Output>(
  request: Request,
  options: LiveRoomRpcExecuteOptions<Output>,
): Promise<LiveRoomRpcResult<Output>> {
  const refuse = async (
    reason: LiveRoomRpcRejectReason,
  ): Promise<LiveRoomRpcResult<Output>> => {
    // An early refusal releases the body, so a rejected request never leaves
    // an unconsumed stream behind.
    try {
      await request.body?.cancel()
    } catch {
      // A stream that will not cancel holds nothing the refusal may reuse.
    }
    return { status: "rejected", reason }
  }
  try {
    if (request.method !== "POST") return refuse("shape")
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return refuse("shape")
    }
    if (url.pathname !== LIVE_ROOM_RPC_PATH) return refuse("shape")
    if (request.headers.get("content-type") !== "application/json")
      return refuse("shape")
    const declared = declaredLength(request.headers.get("content-length"))
    if (declared === "invalid") return refuse("shape")
    if (declared !== null && declared > LIVE_ROOM_RPC_MAX_BODY_BYTES)
      return refuse("size")
    const macBytes = fromHex(
      request.headers.get(LIVE_ROOM_RPC_MAC_HEADER) ?? "",
    )
    if (!macBytes) return refuse("mac")
    const keyBytes = secretBytes(options.secret)
    if (!keyBytes) return refuse("secret")
    const read = await readCapped(request.body, LIVE_ROOM_RPC_MAX_BODY_BYTES)
    // A stream that breaks mid-read (or cannot be opened: a consumed body)
    // is an incomplete request — a shape refusal, not a crypto or domain state.
    if ("failed" in read)
      return refuse(read.failed === "size" ? "size" : "shape")
    if (declared !== null && read.bytes.byteLength !== declared)
      return refuse("shape")
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes)
    } catch {
      return refuse("shape")
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(text)
    } catch {
      return refuse("shape")
    }
    const parsed = envelopeSchema.safeParse(parsedJson)
    if (!parsed.success) return refuse("shape")
    // What passed the parse must re-serialize to the exact signed bytes, so
    // the handler acts on the canonical form the MAC covered — reordered or
    // duplicate keys, floats and stray whitespace are protocol violations.
    if (JSON.stringify(toWire(parsed.data)) !== text) return refuse("shape")
    if (!windowOk(parsed.data)) return refuse("shape")
    let key: CryptoKey
    try {
      key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        HMAC_ALGORITHM,
        false,
        ["verify"],
      )
    } catch {
      return refuse("secret")
    }
    let authentic: boolean
    try {
      authentic = await crypto.subtle.verify(
        "HMAC",
        key,
        macBytes,
        signedBytes(read.bytes),
      )
    } catch {
      return refuse("mac")
    }
    if (!authentic) return refuse("mac")
    const now = options.nowMs()
    if (!Number.isSafeInteger(now)) return refuse("shape")
    if (now >= parsed.data.exp) return { status: "expired" }
    if (parsed.data.iat > now + LIVE_ROOM_RPC_MAX_SKEW_MS)
      return refuse("shape")
    if (!options.replay.claim(parsed.data.nonce, parsed.data.exp, now))
      return refuse("replayed")
    const validated = toVerified(parsed.data)
    let outcome: LiveRoomRpcOutcome<Output>
    try {
      outcome = await options.handler(validated)
    } catch {
      return { status: "transport-error" }
    }
    switch (outcome?.status) {
      case "ok":
        return { status: "ok", output: outcome.output, request: validated }
      case "room-absent":
        return { status: "room-absent" }
      default:
        return { status: "transport-error" }
    }
  } catch {
    // A failure inside this function itself (no WebCrypto, no URL, a bug) is
    // a transport failure; no internals of it reach the caller.
    return { status: "transport-error" }
  }
}

function secretBytes(
  secret: LiveRoomRpcSecret | null | undefined,
): Uint8Array<ArrayBuffer> | null {
  const bytes =
    typeof secret === "string"
      ? encoder.encode(secret)
      : secret instanceof Uint8Array
        ? // The copy keeps a later mutation of the caller's array from
          // changing a key the signature path is already working with.
          new Uint8Array(secret)
        : null
  if (!bytes || bytes.byteLength < LIVE_ROOM_RPC_MIN_SECRET_BYTES) return null
  return bytes
}

function windowOk(env: { exp: number; iat: number }): boolean {
  return env.exp > env.iat && env.exp - env.iat <= LIVE_ROOM_RPC_MAX_WINDOW_MS
}

/** The MAC message: `DOMAIN 0x00 body-bytes` — the domain binds the purpose. */
function signedBytes(body: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const domain = encoder.encode(LIVE_ROOM_RPC_DOMAIN)
  const out = new Uint8Array(domain.byteLength + 1 + body.byteLength)
  out.set(domain, 0)
  out[domain.byteLength] = 0
  out.set(body, domain.byteLength + 1)
  return out
}

function declaredLength(raw: string | null): number | null | "invalid" {
  if (raw === null) return null
  if (!/^\d{1,15}$/.test(raw)) return "invalid"
  return Number.parseInt(raw, 10)
}

/**
 * Reads at most `maxBytes`, cancelling the stream the moment the budget
 * passes so an oversized body is never fully consumed; a stream that breaks
 * mid-read or cannot be opened reports `stream` (an incomplete request), not
 * a stack trace.
 */
async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer> } | { failed: "size" | "stream" }> {
  if (!stream) return { bytes: new Uint8Array(0) }
  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = stream.getReader()
  } catch {
    return { failed: "stream" }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return { failed: "size" }
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => {})
    return { failed: "stream" }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes }
}

function toHex(bytes: Uint8Array): string {
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

function fromHex(text: string): Uint8Array<ArrayBuffer> | null {
  if (!MAC_PATTERN.test(text)) return null
  const bytes = new Uint8Array(text.length / 2)
  for (let i = 0; i < bytes.length; i += 1)
    bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child)
  }
  return value
}
