/**
 * HTTP plumbing and the read operations of the attachments client:
 * bounded `fetch` with the cookie session, `{ code, key }` error bodies,
 * and the list / metadata / cancel-reconcile operations. The upload and
 * download transports share this plumbing; none of it may reach the panel
 * unvalidated — every answer is parsed before it is returned.
 */

import {
  AttachmentClientError,
  type AttachmentDetail,
  type AttachmentListPage,
  type AttachmentTarget,
  abortError,
  invalid,
  isAttachmentAbort,
  malformed,
  parseAttachmentDetail,
  parseAttachmentListPage,
} from "@/lib/attachment-client-metadata"
import { isAttachmentTargetType } from "@/lib/attachment-fields"

/** The endpoint of one attachment; shared by the upload/download transports. */
export function endpoint(id: string, suffix = ""): string {
  return `/attachments/${encodeURIComponent(id)}${suffix}`
} /**
 * Reads a `{ code, key }` error body when the response carries one; the key
 * is carried through for the i18n surface, never interpolated blindly.
 * Exported for the download transport, which must refuse a wrong body with
 * the same shape.
 */
export async function readError(
  response: Response,
  code: "http" | "network" = "http",
): Promise<AttachmentClientError> {
  let key: string | undefined
  try {
    const body: unknown = await response.clone().json()
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const candidate = (body as { key?: unknown }).key
      if (typeof candidate === "string" && candidate.startsWith("errors."))
        key = candidate
    }
  } catch {
    // an unreadable body falls back to the status below
  }
  return new AttachmentClientError(code, key ?? "attachment.request-failed", {
    key,
    status: response.status,
  })
}

/**
 * One JSON call through the cookie session: `same-origin` credentials,
 * `redirect: "error"` so an escaped Location is a network refusal, not a
 * follow, and the parsed answer is handed to the caller's validator.
 * Exported for the upload/download transports — the only fetch path they
 * may use.
 */
export async function requestJson(
  fetchImpl: typeof fetch,
  path: string,
  init: {
    body?: BodyInit | null
    headers?: Record<string, string>
    method: string
    signal?: AbortSignal
  },
  parse: (value: unknown) => unknown,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(path, {
      credentials: "same-origin",
      headers: init.headers,
      method: init.method,
      redirect: "error",
      signal: init.signal,
      ...(init.body === undefined ? {} : { body: init.body }),
    })
  } catch (error) {
    if (isAttachmentAbort(error)) throw error
    throw new AttachmentClientError("network", "attachment.request-failed")
  }
  if (!response.ok) {
    if (init.signal?.aborted) throw abortError()
    throw await readError(response)
  }
  if (init.signal?.aborted) throw abortError()
  let json: unknown
  try {
    json = await response.json()
  } catch {
    throw malformed("attachment response is not JSON")
  }
  return parse(json)
}

/**
 * One page (≤100) of the ready attachments of a target. `cursor` is opaque
 * to the client; `idempotencyKey` narrows the page to that exact upload.
 */
export async function listAttachments(input: {
  cursor?: string | null
  fetchImpl?: typeof fetch
  idempotencyKey?: string
  limit?: number
  signal?: AbortSignal
  target: AttachmentTarget
}): Promise<AttachmentListPage> {
  const fetchImpl = input.fetchImpl ?? fetch
  if (!isAttachmentTargetType(input.target.type))
    throw invalid("attachment target type is invalid")
  const params = new URLSearchParams({
    targetId: input.target.id,
    targetType: input.target.type,
  })
  if (input.cursor !== null && input.cursor !== undefined)
    params.set("cursor", input.cursor)
  if (input.idempotencyKey !== undefined)
    params.set("idempotencyKey", input.idempotencyKey)
  if (input.limit !== undefined) {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100
    )
      throw invalid("attachment page limit is out of bounds")
    params.set("limit", String(input.limit))
  }
  return requestJson(
    fetchImpl,
    `/attachments?${params.toString()}`,
    { method: "GET", signal: input.signal },
    (value) => parseAttachmentListPage(value),
  ) as Promise<AttachmentListPage>
}

/**
 * The metadata of one attachment (a pending row for the creator, a ready
 * row for any member). No bytes cross the wire.
 */
export async function getAttachmentDetail(input: {
  fetchImpl?: typeof fetch
  id: string
  signal?: AbortSignal
}): Promise<AttachmentDetail> {
  const fetchImpl = input.fetchImpl ?? fetch
  return requestJson(
    fetchImpl,
    endpoint(input.id, "/metadata"),
    { method: "GET", signal: input.signal },
    (value) => parseAttachmentDetail(value),
  ) as Promise<AttachmentDetail>
}

/**
 * Cancels a pending upload from the caller's side: after the in-flight
 * operations have settled, the row is re-read and deleted only while it is
 * still `uploading`. A row that raced to `ready` is never deleted — the
 * detail is returned so the UI reconciles to the completed file; a row
 * that is already gone reconciles to the absence.
 */
export async function reconcileAttachmentCancel(input: {
  fetchImpl?: typeof fetch
  id: string
  signal?: AbortSignal
}): Promise<AttachmentDetail | null> {
  const fetchImpl = input.fetchImpl ?? fetch
  const read = () =>
    getAttachmentDetail({ fetchImpl, id: input.id, signal: input.signal })
  let detail: AttachmentDetail
  try {
    detail = await read()
  } catch (error) {
    if (isAttachmentAbort(error)) throw error
    if (error instanceof AttachmentClientError && error.status === 404)
      return null
    throw error
  }
  if (detail.status === "ready") return detail
  let deleted: Response
  try {
    deleted = await fetchImpl(endpoint(input.id), {
      credentials: "same-origin",
      method: "DELETE",
      redirect: "error",
      signal: input.signal,
    })
  } catch (error) {
    if (isAttachmentAbort(error)) throw error
    throw new AttachmentClientError("network", "attachment.request-failed")
  }
  if (deleted.status === 204) return null
  if (deleted.status === 404) return null
  // 409: the row flipped to ready between the read and the delete.
  if (deleted.status === 409) {
    const fresh = await read().catch((error: unknown) => {
      if (isAttachmentAbort(error)) throw error
      if (error instanceof AttachmentClientError && error.status === 404)
        return null
      throw error
    })
    if (fresh !== null && fresh.status === "ready") return fresh
    throw await readError(deleted)
  }
  throw await readError(deleted)
}
