import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import { isTrustedOrigin, resolveTrustedOrigins } from "@/lib/trusted-origins"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  getAttachment,
  listAttachments,
  putAttachmentChunk,
} from "@/server/commands/attachment"
import type { AttachmentDetail } from "@/server/commands/attachment-store"
import { type ApiActor, extractApiKey, resolveApiActor } from "./api-actor"
import { mapApiError } from "./api-response"
import {
  assertAttachmentBaseScope,
  assertAttachmentScope,
  canUploadFor,
  type TransportActor,
} from "./attachment-access"
import {
  ATTACHMENT_RESPONSE_MAX,
  downloadRepresentationHeaders,
  parseAttachmentRange,
  rangeNotSatisfiable,
  readAttachmentRange,
} from "./attachment-http-download"
import {
  assertAttachmentNotAborted,
  BEGIN_BODY_MAX_BYTES,
  COMPLETE_BODY_MAX_BYTES,
  isStrictEmptyJsonObject,
  parseAttachmentListQuery,
  parseAttachmentRoute,
  parseBeginBody,
  ROUTE_METHODS,
  readBoundedBody,
  WRITE_METHODS,
} from "./attachment-http-input"
import type { AuthEnv } from "./auth"
import type { WorkspaceActor } from "./commands/actor"
import type { AppDatabase } from "./commands/types"
import { getDb } from "./db-provider"
import { getEnv } from "./env"
import {
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
} from "./errors"
import { attachmentChunkUrlTemplate } from "./mcp/tools/urls"
import { requireWorkspaceMember } from "./session"

/**
 * The private attachment HTTP boundary: `/attachments` (begin, list) and
 * `/attachments/<id>/{metadata,complete,content,chunks/<index>}` plus the
 * cancel of `<id>`. Two thin route adapters (`src/routes/attachments`) hand
 * the raw `Request` here; this handler owns, in order:
 *
 *   1. `Origin` — checked BEFORE any auth: a present but untrusted origin is
 *      a 403, trusted or absent continues;
 *   2. the credential — an `Authorization`/`x-api-key` present means the API
 *      actor is resolved and a failure is a 401 that NEVER falls back to a
 *      cookie; otherwise the session membership resolves;
 *   3. the closed path and its method — unknown paths are 404, a known path
 *      with a foreign method is 405 with `Allow`;
 *   4. for cookie (human) writes, an explicit trusted `Origin`;
 *   5. the bounded body, then the domain command (the only path to the
 *      database), then the scoped response.
 *
 * No CORS headers exist on any response. Metadata and error responses are
 * `private, no-store`; downloads are `private, no-store, no-transform` with
 * a 1 MiB per-response cap (see `attachment-http-download.ts`). No secret,
 * scope list, filename or chunk ever appears in a log or error body: errors
 * travel through the repo's `{ code, key }` mapping.
 */

export interface AttachmentHttpDeps {
  db: AppDatabase
  env: AuthEnv
  /** Injectable for tests; production resolves the live API actor. */
  resolveApiActor: (request: Request, env: AuthEnv) => Promise<ApiActor>
  /** Injectable for tests; production resolves the session membership. */
  requireMember: (request: Request) => Promise<{ actor: WorkspaceActor }>
}

/** Production wiring: the real env, db and credential resolvers. */
export function attachmentHttpDeps(): AttachmentHttpDeps {
  const env = getEnv()
  return {
    db: getDb(env),
    env,
    resolveApiActor,
    requireMember: async (request) => {
      const { actor } = await requireWorkspaceMember(request.headers)
      return { actor }
    },
  }
}

function jsonBody(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    headers: { "Cache-Control": "private, no-store", ...extraHeaders },
    status,
  })
}

/** The repo error mapping, plus the no-store posture on every error body. */
function errorResponse(error: unknown): Response {
  const mapped = mapApiError(error)
  // A denied fixed window is a 429 the caller can back off on: the same
  // `{ code, key }` body as the 401, plus the `Retry-After` seconds.
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
  }
  if (error instanceof RateLimitedError) {
    headers["Retry-After"] = String(error.retryAfterSeconds)
  }
  return Response.json(mapped.body, {
    headers,
    status: mapped.status,
  })
}

function forbiddenResponse(): Response {
  return jsonBody({ code: "FORBIDDEN" }, 403)
}

function methodNotAllowed(allowed: readonly string[]): Response {
  return jsonBody({ code: "METHOD_NOT_ALLOWED" }, 405, {
    Allow: allowed.join(", "),
  })
}

/**
 * Resolves the actor. An API credential present means the API path alone —
 * a failed credential is the 401 (never a cookie fallback); otherwise the
 * session membership path. Both resolvers see the live database, so a
 * revoked membership or key is a refusal, not a cached actor.
 */
async function resolveActor(
  request: Request,
  deps: AttachmentHttpDeps,
): Promise<TransportActor> {
  const credential = extractApiKey(request.headers)
  if (credential !== null) {
    return await deps.resolveApiActor(request, deps.env)
  }
  const { actor } = await deps.requireMember(request)
  return actor
}

async function handleList(
  url: URL,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  const query = parseAttachmentListQuery(url)
  assertAttachmentScope(actor, query.target.type, "read")
  const page = await listAttachments(deps.db, actor, {
    cursor: query.cursor,
    idempotencyKey: query.idempotencyKey,
    limit: query.limit,
    target: query.target,
  })
  return jsonBody(
    {
      canUpload: canUploadFor(actor, query.target.type),
      items: page.items,
      nextCursor: page.nextCursor,
    },
    200,
  )
}

async function handleBegin(
  request: Request,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  const body = await readBoundedBody(request, BEGIN_BODY_MAX_BYTES)
  const metadata = parseBeginBody(body)
  assertAttachmentScope(actor, metadata.target.type, "write")
  assertAttachmentNotAborted(request)
  const detail = await beginAttachment(deps.db, actor, { ...metadata })
  const chunkUrlTemplate = attachmentChunkUrlTemplate(
    deps.env.APP_URL,
    detail.id,
  )
  // The core does not distinguish a fresh begin from an idempotent retry in
  // its return; the transport does not infer it — a begun upload is a 201.
  return jsonBody(
    {
      ...detail,
      ...(chunkUrlTemplate === undefined ? {} : { chunkUrlTemplate }),
    },
    201,
  )
}

async function handleMetadata(
  id: string,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  assertAttachmentBaseScope(actor, "read")
  const detail = await getAttachment(deps.db, actor, id)
  assertAttachmentScope(actor, detail.targetType, "read")
  return jsonBody(detail, 200)
}

async function handlePutChunk(
  request: Request,
  id: string,
  index: number,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  assertAttachmentBaseScope(actor, "write")
  const contentType = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase()
  if (contentType !== "application/octet-stream") {
    throw new ValidationError("errors.common.unknown")
  }
  // Raw octet-stream, streamed with the block cap: an oversized or aborted
  // body is refused before any byte is persisted.
  const data = await readBoundedBody(request, ATTACHMENT_CHUNK_BYTES)
  if (data.length === 0) throw new ValidationError("errors.common.unknown")
  const detail = await getAttachment(deps.db, actor, id)
  assertAttachmentScope(actor, detail.targetType, "write")
  assertAttachmentNotAborted(request)
  await putAttachmentChunk(deps.db, actor, {
    attachmentId: id,
    data,
    index,
  })
  // The domain returns the detail; the transport projects the receipt.
  return jsonBody({ attachmentId: id, index }, 200)
}

async function handleComplete(
  request: Request,
  id: string,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  assertAttachmentBaseScope(actor, "write")
  const body = await readBoundedBody(request, COMPLETE_BODY_MAX_BYTES)
  if (!isStrictEmptyJsonObject(body)) {
    throw new ValidationError("errors.common.unknown")
  }
  const detail = await getAttachment(deps.db, actor, id)
  assertAttachmentScope(actor, detail.targetType, "write")
  assertAttachmentNotAborted(request)
  const ready = await completeAttachment(deps.db, actor, {
    attachmentId: id,
  })
  return jsonBody(ready, 200)
}

async function handleCancel(
  request: Request,
  id: string,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  assertAttachmentBaseScope(actor, "write")
  const detail = await getAttachment(deps.db, actor, id)
  assertAttachmentScope(actor, detail.targetType, "write")
  assertAttachmentNotAborted(request)
  await cancelAttachmentUpload(deps.db, actor, { attachmentId: id })
  return new Response(null, {
    headers: { "Cache-Control": "private, no-store" },
    status: 204,
  })
}

/**
 * GET/HEAD of a ready attachment's content. Pending and foreign ids answer
 * the same 404 as a missing one: `getAttachment`'s forbidden shape for a
 * non-creator's pending row is folded into the not-found, and a pending row
 * of the creator too — the content endpoint only serves ready files.
 */
async function resolveReadyDetail(
  id: string,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<AttachmentDetail> {
  assertAttachmentBaseScope(actor, "read")
  let detail: AttachmentDetail
  try {
    detail = await getAttachment(deps.db, actor, id)
  } catch (error) {
    if (error instanceof ForbiddenError) {
      throw new NotFoundError("errors.common.notFound")
    }
    throw error
  }
  if (detail.status !== "ready") {
    throw new NotFoundError("errors.common.notFound")
  }
  assertAttachmentScope(actor, detail.targetType, "read")
  return detail
}

async function handleContent(
  request: Request,
  id: string,
  actor: TransportActor,
  deps: AttachmentHttpDeps,
): Promise<Response> {
  const detail = await resolveReadyDetail(id, actor, deps)

  // HEAD: the full representation, no body, no BLOB read, Range ignored
  // (RFC 9110 §14.2 applies Range to GET only).
  if (request.method === "HEAD") {
    return new Response(null, {
      headers: downloadRepresentationHeaders(detail),
      status: 200,
    })
  }

  const rangeHeader = request.headers.get("range")
  if (rangeHeader === null) {
    if (detail.byteSize > ATTACHMENT_RESPONSE_MAX) {
      return rangeNotSatisfiable(detail.byteSize)
    }
    const data = await readAttachmentRange(
      deps.db,
      actor,
      detail,
      0,
      detail.byteSize - 1,
      request.signal,
    )
    return new Response(data, {
      headers: downloadRepresentationHeaders(detail),
      status: 200,
    })
  }
  const range = parseAttachmentRange(rangeHeader, detail.byteSize)
  if (range === null) return rangeNotSatisfiable(detail.byteSize)
  const ranged = await readAttachmentRange(
    deps.db,
    actor,
    detail,
    range.start,
    range.end,
    request.signal,
  )
  return new Response(ranged, {
    headers: {
      ...downloadRepresentationHeaders(detail),
      "Content-Range": `bytes ${range.start}-${range.end}/${detail.byteSize}`,
      "Content-Length": String(range.end - range.start + 1),
    },
    status: 206,
  })
}

export async function handleAttachmentRequest(
  request: Request,
  deps: AttachmentHttpDeps = attachmentHttpDeps(),
): Promise<Response> {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return errorResponse(new NotFoundError("errors.common.notFound"))
  }

  // 1. Origin first, before any auth: present and untrusted is a 403.
  const origin = request.headers.get("origin")
  const originTrusted =
    origin !== null && isTrustedOrigin(origin, resolveTrustedOrigins(deps.env))
  if (origin !== null && !originTrusted) {
    return forbiddenResponse()
  }

  try {
    // 2. The closed path (unknown shapes are 404, nothing is guessed).
    const route = parseAttachmentRoute(url)
    // 3. The credential: API never falls back to the cookie, and vice versa.
    let actor: TransportActor
    try {
      actor = await resolveActor(request, deps)
    } catch (error) {
      return errorResponse(error)
    }
    assertAttachmentNotAborted(request)
    const method = request.method.toUpperCase()
    const allowed = ROUTE_METHODS[route.kind]
    if (!allowed.includes(method)) {
      return methodNotAllowed(allowed)
    }
    // 4. A cookie write must come from an explicit trusted origin (a
    //    browser always sends one for these methods; none or untrusted is a
    //    403). API keys may call without an origin, the way MCP does.
    if (
      extractApiKey(request.headers) === null &&
      WRITE_METHODS.has(method) &&
      origin === null
    ) {
      return forbiddenResponse()
    }
    // 5. Body bounds, then the command, then the scoped response.
    switch (route.kind) {
      case "index":
        return method === "GET"
          ? await handleList(url, actor, deps)
          : await handleBegin(request, actor, deps)
      case "metadata":
        return await handleMetadata(route.id, actor, deps)
      case "chunk":
        return await handlePutChunk(request, route.id, route.index, actor, deps)
      case "complete":
        return await handleComplete(request, route.id, actor, deps)
      case "content":
        return await handleContent(request, route.id, actor, deps)
      case "cancel":
        return await handleCancel(request, route.id, actor, deps)
    }
  } catch (error) {
    return errorResponse(error)
  }
}
