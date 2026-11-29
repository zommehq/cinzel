/**
 * The transfers of the shared Anexos section, at the consumer level: the
 * one active upload (a cancel before the begin answer reconciles the
 * reservation by id, a target change during the cancel/ready race does not
 * paint the previous target's row, a lost begin keeps the retry explicit,
 * the same file reselects cleanly) and the one active download (an aborted
 * attempt's finally does not clear a newer download). The entry points are
 * the real ones (`onFileSelected`, `cancelUpload`, `retryUpload`,
 * `downloadRow`, `reset`, `cancelDownload`) against a fake fetch that
 * emulates the frozen `/attachments` contract the way the server commits
 * it: the row exists before the begin answer crosses, the list only
 * returns ready rows, and the cancel reconciles the reservation by id.
 */
import { describe, expect, test, vi } from "vitest"
import {
  AttachmentClientError,
  type AttachmentDetail,
  buildAttachmentIdempotencyKey,
  hashAttachmentBlob,
  uploadAttachment,
} from "@/lib/attachment-client"
import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachmentTargetType,
  attachmentChunkCount,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import { createAttachmentDownloadState } from "@/lib/attachment-panel-download"
import { createAttachmentPanelState } from "@/lib/attachment-panel-state"
import {
  type AttachmentPanelTarget,
  createAttachmentUploadState,
} from "@/lib/attachment-panel-upload"
import { createTranslate, type MessageKey } from "@/lib/i18n/dictionary"
import { isKnownErrorKey, translateErrorKey } from "@/lib/i18n/errors"

const TARGET = { id: "iss-a", type: "issue" as AttachmentTargetType }

function makeFile(name: string, byteSize: number): File {
  const bytes = new Uint8Array(byteSize)
  for (let i = 0; i < byteSize; i += 1) bytes[i] = (i * 31 + 7) & 0xff
  return new File([bytes as BlobPart], name, {
    type: "application/octet-stream",
  })
}

/** One committed row of the fake server. */
interface PanelRow {
  byteSize: number
  chunkBytes: Map<number, Uint8Array>
  filename: string
  id: string
  idempotencyKey: string | null
  mediaType: string
  sha: string
  status: "ready" | "uploading"
}

function detailOf(row: PanelRow): AttachmentDetail {
  return {
    byteSize: row.byteSize,
    chunkBytes: ATTACHMENT_CHUNK_BYTES,
    chunkCount: attachmentChunkCount(row.byteSize),
    createdAt: new Date(2026, 0, 1).toISOString(),
    createdByUserId: "u1",
    filename: row.filename,
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    mediaType: row.mediaType,
    receivedChunkIndexes: [...row.chunkBytes.keys()].sort((a, b) => a - b),
    sha256: row.sha,
    status: row.status,
    targetId: TARGET.id,
    targetType: TARGET.type,
    updatedAt: new Date(2026, 0, 2).toISOString(),
    workspaceId: "ws-1",
  }
}

/**
 * A single-target fake of the frozen transport. One knob at a time, each
 * asserted by its own case: `holdBegin` commits the reservation before the
 * answer crosses; `lostBegin` commits it and then drops the answer;
 * `flipToReadyBeforeDelete` races the row to ready inside the reconcile;
 * `contentHang` holds a content read until the reader's signal aborts.
 */
class PanelFakeServer {
  readonly fetchImpl: typeof fetch
  readonly log: Array<{ method: string; path: string }> = []
  readonly rows = new Map<string, PanelRow>()
  lostBegin = false
  flipToReadyBeforeDelete = false
  contentHang = false
  /** The begin answer is never delivered until the begin's own signal aborts. */
  hangBegin = false
  /** The chunk PUT is held before it is processed (an in-flight chunk). */
  slowChunkMs = 0
  /** The begin is refused before any commit (a 401/403 of the real server). */
  beginRefuse: { key: string; status: number } | null = null
  private beginHold: Promise<void> | null = null
  private beginRelease: (() => void) | null = null
  private metadataHold: Promise<void> | null = null
  private metadataRelease: (() => void) | null = null
  private keyIndex = new Map<string, string>()
  private idCounter = 0

  constructor() {
    this.fetchImpl = (input, init) => this.handle(input, init)
  }

  /** The begin answer is held after the row is committed. */
  holdBegin(): void {
    this.beginHold = new Promise<void>((resolve) => {
      this.beginRelease = resolve
    })
  }

  releaseBegin(): void {
    this.beginRelease?.()
    this.beginHold = null
  }

  /** The metadata read answer is held (the reconcile's first read). */
  holdMetadata(): void {
    this.metadataHold = new Promise<void>((resolve) => {
      this.metadataRelease = resolve
    })
  }

  releaseMetadata(): void {
    this.metadataRelease?.()
    this.metadataHold = null
  }

  private static json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
      status,
    })
  }

  private static error(key: string, status: number, code: string): Response {
    return PanelFakeServer.json({ code, key }, status)
  }

  private async handle(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : String(input)
    const url = new URL(raw, "http://fake")
    const method = (init?.method ?? "GET").toUpperCase()
    const signal = init?.signal ?? undefined
    this.log.push({ method, path: url.pathname })
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    const segments = url.pathname.split("/").filter(Boolean)
    if (segments[0] !== "attachments")
      return new Response("not found", { status: 404 })
    if (method === "POST" && segments.length === 1)
      return this.beginRequest(init, signal)
    if (method === "GET" && segments.length === 1) return this.listRequest()
    const row = this.rows.get(segments[1])
    if (
      method === "GET" &&
      segments.length === 3 &&
      segments[2] === "metadata"
    ) {
      if (!row)
        return PanelFakeServer.error("errors.common.notFound", 404, "NOT_FOUND")
      if (this.metadataHold !== null) await this.metadataHold
      return PanelFakeServer.json(detailOf(row))
    }
    if (method === "PUT" && segments.length === 4 && segments[2] === "chunks")
      return this.putChunk(row, Number(segments[3] ?? ""), init, signal)
    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[2] === "complete"
    )
      return this.complete(row)
    if (method === "GET" && segments.length === 3 && segments[2] === "content")
      return this.contentRequest(row, signal)
    if (method === "DELETE" && segments.length === 2)
      return this.cancel(segments[1], row)
    return new Response("not found", { status: 404 })
  }

  /** The server commits the reservation inside the request, before the
   * answer crosses: the row exists while the response is still in flight. */
  private async beginRequest(
    init: RequestInit | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const body = JSON.parse(init?.body as string) as {
      byteSize: number
      filename: string
      idempotencyKey?: string
      mediaType: string
      sha256: string
      target: { id: string; type: string }
    }
    // A refusal (401/403) precedes the commit: no row is ever created.
    if (this.beginRefuse !== null)
      return PanelFakeServer.error(
        this.beginRefuse.key,
        this.beginRefuse.status,
        "REFUSED",
      )
    const key = body.idempotencyKey ?? null
    let row =
      key === null ? undefined : this.rows.get(this.keyIndex.get(key) ?? "")
    const status = row === undefined ? 201 : 200
    if (row === undefined) {
      this.idCounter += 1
      const id = `att-${this.idCounter}`
      row = {
        byteSize: body.byteSize,
        chunkBytes: new Map(),
        filename: body.filename,
        id,
        idempotencyKey: key,
        mediaType: body.mediaType,
        sha: body.sha256,
        status: "uploading",
      }
      this.rows.set(id, row)
      if (key !== null) this.keyIndex.set(key, id)
    }
    const response = PanelFakeServer.json(detailOf(row), status)
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (this.beginHold !== null) await this.beginHold
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (this.hangBegin)
      // The answer never crosses; only the begin's own watchdog abort ends
      // the wait (real fetch semantics on an abandoned request).
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        )
      })
    if (this.lostBegin) throw new TypeError("fetch failed")
    return response
  }

  private listRequest(): Response {
    // The real list only returns ready rows: a pending upload is invisible
    // to it, so the panel never resolves a cancel by searching the list.
    const items = [...this.rows.values()]
      .filter((row) => row.status === "ready")
      .map((row) => detailOf(row))
    return PanelFakeServer.json({
      canUpload: true,
      items,
      nextCursor: null,
    })
  }

  private async putChunk(
    row: PanelRow | undefined,
    index: number,
    init: RequestInit | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    if (row?.status !== "uploading" || !Number.isSafeInteger(index))
      return PanelFakeServer.error("errors.common.notFound", 404, "NOT_FOUND")
    if (this.slowChunkMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.slowChunkMs))
    const body = init?.body
    if (!(body instanceof Blob))
      return PanelFakeServer.error("errors.common.unknown", 400, "VALIDATION")
    const bytes = new Uint8Array(await body.arrayBuffer())
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
    if (bytes.byteLength !== attachmentChunkSize(row.byteSize, index))
      return PanelFakeServer.error("errors.common.unknown", 400, "VALIDATION")
    row.chunkBytes.set(index, bytes)
    return PanelFakeServer.json({ attachmentId: row.id, index })
  }

  private complete(row: PanelRow | undefined): Response {
    if (!row)
      return PanelFakeServer.error("errors.common.notFound", 404, "NOT_FOUND")
    if (row.status === "ready") return PanelFakeServer.json(detailOf(row))
    const count = attachmentChunkCount(row.byteSize)
    for (let i = 0; i < count; i += 1) {
      if (!row.chunkBytes.has(i))
        return PanelFakeServer.error("errors.common.conflict", 409, "CONFLICT")
    }
    row.status = "ready"
    return PanelFakeServer.json(detailOf(row))
  }

  private contentRequest(
    row: PanelRow | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    if (row?.status !== "ready")
      return Promise.resolve(
        PanelFakeServer.error("errors.common.notFound", 404, "NOT_FOUND"),
      )
    if (this.contentHang) {
      // The read is in flight and only the reader's abort ends it (real
      // fetch semantics on an abandoned request).
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        )
      })
    }
    const total = row.byteSize
    const file = new Uint8Array(total)
    for (const [index, bytes] of row.chunkBytes)
      file.set(bytes, index * ATTACHMENT_CHUNK_BYTES)
    return Promise.resolve(
      new Response(file as BlobPart, {
        headers: {
          "content-length": String(total),
          "content-type": row.mediaType,
        },
        status: 200,
      }),
    )
  }

  private cancel(id: string, row: PanelRow | undefined): Response {
    if (!row)
      return PanelFakeServer.error("errors.common.notFound", 404, "NOT_FOUND")
    if (this.flipToReadyBeforeDelete) {
      this.flipToReadyBeforeDelete = false
      row.status = "ready"
    }
    if (row.status === "ready")
      return PanelFakeServer.error("errors.common.conflict", 409, "CONFLICT")
    this.rows.delete(id)
    if (row.idempotencyKey !== null) this.keyIndex.delete(row.idempotencyKey)
    return new Response(null, { status: 204 })
  }
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error(`timed out waiting for: ${what}`)
}

/** A ready row seeded through the real upload transport (bytes + digest). */
async function seedReadyRow(
  server: PanelFakeServer,
  filename: string,
  byteSize: number,
): Promise<AttachmentDetail> {
  const result = await uploadAttachment({
    fetchImpl: server.fetchImpl,
    file: makeFile(filename, byteSize),
    target: TARGET,
    workspaceId: "ws-1",
  })
  return result.detail
}

const t = createTranslate(() => "pt-BR")

function errorText(error: unknown, fallback: MessageKey): string {
  const key = error instanceof AttachmentClientError ? error.key : undefined
  if (key !== undefined && isKnownErrorKey(key))
    return translateErrorKey(key, t)
  return t(fallback)
}

function select(
  upload: ReturnType<typeof createAttachmentUploadState>,
  file: File,
) {
  const input = { files: [file], value: "x" }
  upload.onFileSelected({ currentTarget: input } as unknown as Event)
}

function targetA(): AttachmentPanelTarget {
  return { id: "iss-a", type: "issue", workspaceId: "ws-1" }
}

function targetB(): AttachmentPanelTarget {
  return { id: "iss-b", type: "issue", workspaceId: "ws-1" }
}

describe("upload state of the section", () => {
  test("a cancel before the begin answer reconciles the reservation by id", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    const file = makeFile("held.bin", 400_000)
    select(upload, file)
    // Explicit phase signal: the row is committed (the begin request is in
    // flight) before the user cancels.
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const cancelling = upload.cancelUpload()
    server.releaseBegin()
    await cancelling
    // The reservation is really removed, nothing was chunked, and the cancel
    // neither reports a success nor hides an error: a clean cancel.
    expect(server.rows.size).toBe(0)
    expect(server.log.filter((entry) => entry.method === "PUT")).toHaveLength(0)
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadError()).toBeNull()
    expect(surfaced).toHaveLength(0)
  })

  test("a row that raced to ready during the cancel is surfaced on the original target", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.flipToReadyBeforeDelete = true
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    select(upload, makeFile("race.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const cancelling = upload.cancelUpload()
    server.releaseBegin()
    await cancelling
    expect(surfaced).toHaveLength(1)
    expect(surfaced[0].status).toBe("ready")
    expect(server.rows.size).toBe(1)
  })

  test("a target change during the reconcile does not paint the previous target's row", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.flipToReadyBeforeDelete = true
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    select(upload, makeFile("mid-reconcile.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const cancelling = upload.cancelUpload()
    server.releaseBegin()
    server.holdMetadata()
    // The begin answer has crossed (id learned) and the reconcile's first
    // read is in flight and held: the identity is still the original one.
    await waitFor(
      () =>
        server.log.some(
          (entry) => entry.method === "GET" && entry.path.includes("/metadata"),
        ),
      "the reconcile's first metadata read",
    )
    // The user moves to the next record while the reconcile is in flight.
    targetRef.current = targetB()
    server.releaseMetadata()
    await cancelling
    expect(surfaced).toHaveLength(0)
    expect(server.rows.size).toBe(1)
  })

  test("a target change during the cancel/ready race does not paint the previous target's row", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.flipToReadyBeforeDelete = true
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    select(upload, makeFile("leaves.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const cancelling = upload.cancelUpload()
    // The user moves to the next record while the reconcile is in flight.
    targetRef.current = targetB()
    server.releaseBegin()
    await cancelling
    expect(surfaced).toHaveLength(0)
    expect(server.rows.size).toBe(1)
  })

  test("a lost begin answer keeps a resumable error, never a false success", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.lostBegin = true
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    const file = makeFile("lost.bin", 400_000)
    select(upload, file)
    // The user cancels while the begin answer is in flight (no id yet);
    // the release drops the answer right after the cancel is observed.
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const cancelling = upload.cancelUpload()
    server.releaseBegin()
    await cancelling
    // No false success: the error stays with the file and the deterministic
    // key, so the retry resolves the same identity explicitly.
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadError()).not.toBeNull()
    expect(upload.uploadFile()).not.toBeNull()
    expect(surfaced).toHaveLength(0)
    expect(server.rows.size).toBe(1)
    server.lostBegin = false
    upload.retryUpload()
    await waitFor(
      () => upload.uploadError() === null && surfaced.length === 1,
      "the retry to land ready",
    )
    expect(surfaced[0].status).toBe("ready")
    expect(server.rows.size).toBe(1)
    expect(server.rows.get(surfaced[0].id)?.status).toBe("ready")
  })

  test("a failed begin keeps the file for a retry and resolves the same row", async () => {
    const server = new PanelFakeServer()
    server.lostBegin = true
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    select(upload, makeFile("fails.bin", 400_000))
    // No cancel: the attempt just fails with the lost answer.
    await waitFor(() => upload.uploadError() !== null, "the failure state")
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadFile()).not.toBeNull()
    expect(server.rows.size).toBe(1)
    server.lostBegin = false
    upload.retryUpload()
    await waitFor(
      () => upload.uploadError() === null && surfaced.length === 1,
      "the retry to land ready",
    )
    // The idempotent begin resolved the committed row: no second reservation.
    expect(surfaced[0].status).toBe("ready")
    expect(server.rows.size).toBe(1)
  })

  test("reselecting the same file after a clean cancel uploads again", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    const file = makeFile("again.bin", 400_000)
    select(upload, file)
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const firstId = [...server.rows.keys()][0]
    const cancelling = upload.cancelUpload()
    server.releaseBegin()
    await cancelling
    expect(server.rows.size).toBe(0)
    // The exact same file, selected again: a fresh, complete upload.
    select(upload, file)
    await waitFor(() => surfaced.length === 1, "the reselect to land ready")
    expect(surfaced[0].status).toBe("ready")
    expect(surfaced[0].id).not.toBe(firstId)
    expect(server.rows.size).toBe(1)
  })

  test("a second file during the cancel deletes the first committed reservation by id", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    const file1 = makeFile("primeiro.bin", 400_000)
    const file2 = makeFile("segundo.bin", 400_000)
    select(upload, file1)
    await waitFor(
      () => server.rows.size === 1,
      "the first committed reservation",
    )
    const firstId = [...server.rows.keys()][0]
    const cancelling = upload.cancelUpload()
    // The cancel cleared the UI: the second file starts while the first
    // begin is still in flight.
    expect(upload.uploading()).toBe(false)
    select(upload, file2)
    expect(upload.uploadName()).toBe("segundo.bin")
    server.releaseBegin()
    await cancelling
    // The first reservation is really deleted by id — the list would
    // never show it (pending is invisible), so the row map is the proof.
    await waitFor(
      () => !server.rows.has(firstId),
      "the first reservation's delete",
    )
    expect(
      server.log.filter(
        (entry) =>
          entry.method === "DELETE" && entry.path === `/attachments/${firstId}`,
      ),
    ).toHaveLength(1)
    // The second upload ran intact, with no row, error or finally from
    // the first: its bytes land ready under its own id.
    await waitFor(
      () => surfaced.length === 1,
      "the second upload to land ready",
    )
    expect(surfaced[0].filename).toBe("segundo.bin")
    expect(surfaced[0].id).not.toBe(firstId)
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadError()).toBeNull()
    expect(server.rows.size).toBe(1)
    // Nothing was chunked for the first file.
    expect(
      server.log.filter(
        (entry) =>
          entry.method === "PUT" &&
          entry.path.startsWith(`/attachments/${firstId}/`),
      ),
    ).toHaveLength(0)
  })

  test("a second file on a new target during the cancel deletes the first committed reservation by id", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    const file1 = makeFile("de-a.bin", 400_000)
    const file2 = makeFile("de-b.bin", 400_000)
    select(upload, file1)
    await waitFor(
      () => server.rows.size === 1,
      "the first committed reservation",
    )
    const firstId = [...server.rows.keys()][0]
    const cancelling = upload.cancelUpload()
    // The user moves to the next record and attaches there while the
    // first begin is still in flight.
    targetRef.current = targetB()
    select(upload, file2)
    server.releaseBegin()
    await cancelling
    await waitFor(
      () => !server.rows.has(firstId),
      "the first reservation's delete",
    )
    expect(
      server.log.filter(
        (entry) =>
          entry.method === "DELETE" && entry.path === `/attachments/${firstId}`,
      ),
    ).toHaveLength(1)
    // The second file lands on the new target, and nothing of the first
    // was painted on it.
    await waitFor(
      () => surfaced.length === 1,
      "the second upload to land ready",
    )
    expect(surfaced[0].filename).toBe("de-b.bin")
    expect(surfaced[0].id).not.toBe(firstId)
    expect(upload.uploadError()).toBeNull()
    expect(server.rows.size).toBe(1)
  })

  test("a row that raced to ready during a stale cancel is preserved and not painted on the newer attempt", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.flipToReadyBeforeDelete = true
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    select(upload, makeFile("race-stale.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const firstId = [...server.rows.keys()][0]
    const cancelling = upload.cancelUpload()
    select(upload, makeFile("race-stale-two.bin", 400_000))
    server.releaseBegin()
    await cancelling
    // The first row raced to ready inside the reconcile: it is preserved
    // (never deleted) — and not painted on the newer attempt's UI.
    expect(server.rows.has(firstId)).toBe(true)
    expect(server.rows.get(firstId)?.status).toBe("ready")
    await waitFor(
      () => surfaced.length === 1,
      "the second upload to land ready",
    )
    expect(surfaced[0].filename).toBe("race-stale-two.bin")
    expect(surfaced[0].id).not.toBe(firstId)
    expect(upload.uploadError()).toBeNull()
  })

  test("a second file keeps its own key while the older begin crosses stale", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    const file1 = makeFile("id-um.bin", 400_000)
    const file2 = makeFile("id-dois.bin", 400_000)
    select(upload, file1)
    await waitFor(
      () => server.rows.size === 1,
      "the first committed reservation",
    )
    const firstId = [...server.rows.keys()][0]
    const cancelling = upload.cancelUpload()
    select(upload, file2)
    // The second file's hash completed: its own deterministic key is what
    // the UI shows — never the older attempt's.
    await waitFor(() => upload.uploadKey() !== null, "the second file's key")
    const expectedKey = buildAttachmentIdempotencyKey({
      byteSize: file2.size,
      filename: file2.name,
      mediaType: "application/octet-stream",
      sha256: await hashAttachmentBlob(file2),
      target: { id: TARGET.id, type: TARGET.type },
      workspaceId: "ws-1",
    })
    expect(upload.uploadKey()).toBe(expectedKey)
    server.releaseBegin()
    await cancelling
    await waitFor(
      () => surfaced.length === 1,
      "the second upload to land ready",
    )
    expect(surfaced[0].filename).toBe("id-dois.bin")
    expect(upload.uploadError()).toBeNull()
    // The first reservation was reconciled from the older attempt's own
    // binding, not from the UI slot the second start zeroed.
    expect(server.rows.has(firstId)).toBe(false)
  })

  test("a reset while the protected begin is in flight deletes the pending row when the answer crosses", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    select(upload, makeFile("reset-voo.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const firstId = [...server.rows.keys()][0]
    upload.reset()
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadFile()).toBeNull()
    expect(upload.uploadKey()).toBeNull()
    server.releaseBegin()
    // The protected begin kept running (detached, bounded by its watchdog);
    // when it crossed, the pending row was reconciled by id.
    await waitFor(() => !server.rows.has(firstId), "the pending row's delete")
    expect(
      server.log.filter(
        (entry) =>
          entry.method === "DELETE" && entry.path === `/attachments/${firstId}`,
      ),
    ).toHaveLength(1)
    expect(upload.uploadError()).toBeNull()
    expect(surfaced).toHaveLength(0)
  })

  test("a reset while the protected begin is in flight does not paint a row that raced to ready", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.flipToReadyBeforeDelete = true
    const targetRef: { current: AttachmentPanelTarget } = { current: targetA() }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetRef.current,
      t,
    })
    select(upload, makeFile("reset-race.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const firstId = [...server.rows.keys()][0]
    upload.reset()
    // A navigation to the next record: the section belongs to another
    // target by the time the reconcile settles.
    targetRef.current = targetB()
    server.releaseBegin()
    await waitFor(
      () =>
        server.log.filter(
          (entry) =>
            entry.method === "GET" &&
            entry.path === `/attachments/${firstId}/metadata`,
        ).length >= 2,
      "the reconcile's re-read after the ready race",
    )
    // The row raced to ready inside the reconcile: it is preserved, and no
    // setter ran on the new target (no painted row, no error).
    expect(server.rows.has(firstId)).toBe(true)
    expect(server.rows.get(firstId)?.status).toBe("ready")
    expect(surfaced).toHaveLength(0)
    expect(upload.uploadError()).toBeNull()
  })

  test("a reset while the protected begin is lost keeps no retry state and no false success", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.lostBegin = true
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    select(upload, makeFile("reset-perdido.bin", 400_000))
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const firstId = [...server.rows.keys()][0]
    upload.reset()
    server.releaseBegin()
    // Enough macrotasks for the lost answer and the bounded settle.
    await new Promise((resolve) => setTimeout(resolve, 20))
    // No id crossed: nothing to reconcile — the reservation stays (this
    // slice has no reaper) and nothing is painted or claimed: no retry
    // state, no error, no success.
    expect(server.rows.has(firstId)).toBe(true)
    expect(server.rows.get(firstId)?.status).toBe("uploading")
    expect(upload.uploadFile()).toBeNull()
    expect(upload.uploadKey()).toBeNull()
    expect(upload.uploadError()).toBeNull()
    expect(upload.uploading()).toBe(false)
    expect(surfaced).toHaveLength(0)
    expect(
      server.log.filter(
        (entry) =>
          entry.method === "DELETE" && entry.path === `/attachments/${firstId}`,
      ),
    ).toHaveLength(0)
  })

  test("a reset after the begin id, during the chunks, deletes the pending row by id", async () => {
    const server = new PanelFakeServer()
    server.slowChunkMs = 100
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    select(upload, makeFile("reset-chunk.bin", 400_000))
    await waitFor(
      () =>
        server.log.some(
          (entry) =>
            entry.method === "PUT" && entry.path.startsWith("/attachments/"),
        ),
      "the in-flight chunk",
    )
    const firstId = [...server.rows.keys()][0]
    upload.reset()
    // The chunks and the complete are aborted; the begin already answered,
    // so the pending row is reconciled by its own id.
    await waitFor(() => !server.rows.has(firstId), "the pending row's delete")
    expect(
      server.log.filter(
        (entry) =>
          entry.method === "DELETE" && entry.path === `/attachments/${firstId}`,
      ),
    ).toHaveLength(1)
    expect(upload.uploadError()).toBeNull()
    expect(upload.uploadFile()).toBeNull()
    expect(surfaced).toHaveLength(0)
  })

  test("a dismiss of a settled lost failure clears the retry state and the same file resumes the row", async () => {
    const server = new PanelFakeServer()
    server.holdBegin()
    server.lostBegin = true
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    const file = makeFile("dispersa.bin", 400_000)
    select(upload, file)
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    const firstId = [...server.rows.keys()][0]
    const cancelling = upload.cancelUpload()
    server.releaseBegin()
    await cancelling
    // The lost begin keeps the explicit retry state (file + key + error).
    expect(upload.uploadError()).not.toBeNull()
    expect(upload.uploadFile()).not.toBeNull()
    expect(upload.uploadKey()).not.toBeNull()
    // The dismiss clears the row and never re-sets the retry state.
    upload.cancelUpload()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(upload.uploadError()).toBeNull()
    expect(upload.uploadFile()).toBeNull()
    expect(upload.uploadKey()).toBeNull()
    // The row is untouched: no id ever crossed, so nothing was deleted.
    expect(server.rows.has(firstId)).toBe(true)
    // The explicit retry by the same identity resumes the same row.
    server.lostBegin = false
    select(upload, file)
    await waitFor(() => surfaced.length === 1, "the resume to land ready")
    expect(surfaced[0].id).toBe(firstId)
    expect(server.rows.size).toBe(1)
    expect(server.rows.get(firstId)?.status).toBe("ready")
  })

  test("a hung begin is bounded by the watchdog and keeps the explicit retry state", async () => {
    const server = new PanelFakeServer()
    server.hangBegin = true
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      beginTimeoutMs: 50,
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    const file = makeFile("parado.bin", 400_000)
    select(upload, file)
    await waitFor(() => server.rows.size === 1, "the committed reservation")
    // No user cancel in between: the bounded wait refuses the hung begin
    // on its own, with the explicit retry state — never a false success
    // and never a claimed free quota.
    await waitFor(() => upload.uploadError() !== null, "the bounded refusal")
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadFile()).toBe(file)
    expect(upload.uploadKey()).not.toBeNull()
    expect(surfaced).toHaveLength(0)
    expect(server.rows.size).toBe(1)
    expect(
      server.log.filter((entry) => entry.method === "DELETE"),
    ).toHaveLength(0)
  })

  test("a begin refused by the server keeps the file for an explicit retry and never auto-reposts", async () => {
    const server = new PanelFakeServer()
    server.beginRefuse = { key: "errors.common.forbidden", status: 403 }
    const surfaced: AttachmentDetail[] = []
    const upload = createAttachmentUploadState({
      errorText,
      fetchImpl: server.fetchImpl,
      surfaceReadyRow: (row) => {
        surfaced.push(row)
      },
      target: () => targetA(),
      t,
    })
    const file = makeFile("recusado.bin", 400_000)
    select(upload, file)
    await waitFor(() => upload.uploadError() !== null, "the refusal")
    // The server's catalog key is translated, never the raw code.
    expect(upload.uploadError()).toBe("Sem permissão")
    expect(upload.uploading()).toBe(false)
    expect(upload.uploadFile()).toBe(file)
    expect(upload.uploadKey()).not.toBeNull()
    // The refusal precedes the commit: no row, no delete, one begin POST —
    // the error never turns into an automatic retry.
    expect(server.rows.size).toBe(0)
    expect(
      server.log.filter(
        (entry) => entry.method === "POST" && entry.path === "/attachments",
      ),
    ).toHaveLength(1)
    server.beginRefuse = null
    upload.retryUpload()
    await waitFor(
      () => surfaced.length === 1,
      "the explicit retry to land ready",
    )
    expect(surfaced[0].status).toBe("ready")
    expect(
      server.log.filter(
        (entry) => entry.method === "POST" && entry.path === "/attachments",
      ),
    ).toHaveLength(2)
  })
})

describe("download state of the section", () => {
  test("an aborted download's finally does not clear a newer download", async () => {
    const server = new PanelFakeServer()
    const rowA = await seedReadyRow(server, "a.bin", 4096)
    const rowB = await seedReadyRow(server, "b.bin", 8192)
    const download = createAttachmentDownloadState({
      errorText,
      fetchImpl: server.fetchImpl,
    })
    server.contentHang = true
    download.downloadRow(rowA)
    await waitFor(() => download.downloading().id === rowA.id, "download A")
    // A navigation re-targets the section: attempt A is aborted and its
    // finally will run; attempt B starts while A's finally is still due.
    download.reset()
    download.downloadRow(rowB)
    await waitFor(() => download.downloading().id === rowB.id, "download B")
    // Enough macrotasks for A's finally to have run.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(download.downloading().id).toBe(rowB.id)
    // The newer download is still cancellable (its controller is intact).
    download.cancelDownload()
    await waitFor(() => download.downloading().id === null, "download B done")
    expect(download.downloadError()).toBeNull()
  })

  test("cancelling a download clears the row it cancelled", async () => {
    const server = new PanelFakeServer()
    const rowA = await seedReadyRow(server, "solo.bin", 4096)
    const download = createAttachmentDownloadState({
      errorText,
      fetchImpl: server.fetchImpl,
    })
    server.contentHang = true
    download.downloadRow(rowA)
    await waitFor(() => download.downloading().id === rowA.id, "download A")
    download.cancelDownload()
    await waitFor(
      () => download.downloading().id === null,
      "the cancel to clear",
    )
    expect(download.downloadError()).toBeNull()
  })
})

test("reload da lista preserva upload em andamento e não aborta download", async () => {
  const server = new PanelFakeServer()
  const ready = await seedReadyRow(server, "antes.bin", 4096)
  let holdList = false
  let releaseList: (() => void) | undefined
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await server.fetchImpl(input, init)
      if (
        holdList &&
        String(input).split("?")[0].endsWith("/attachments") &&
        (!init?.method || init.method === "GET")
      ) {
        holdList = false
        await new Promise<void>((resolve) => {
          releaseList = resolve
        })
      }
      return response
    },
  )
  const state = createAttachmentPanelState(() => targetA(), {
    t,
    locale: "pt-BR",
    formatNumber: String,
    formatDateTime: String,
  })
  try {
    state.activate()
    await waitFor(() => state.rows().length === 1, "initial list")
    server.contentHang = true
    const download = state.downloadRow(ready)
    await waitFor(() => state.downloading().id === ready.id, "active download")
    const remote = await seedReadyRow(server, "remoto.bin", 4096)
    server.holdBegin()
    const file = makeFile("em-andamento.bin", 4096)
    const input = { files: [file], value: "x" }
    state.onFileSelected({ currentTarget: input } as unknown as Event)
    await waitFor(() => server.rows.size === 3, "reserved upload")
    await state.reload()
    expect(state.rows().map((row) => row.id)).toContain(remote.id)
    expect(state.uploading()).toBe(true)
    expect(state.uploadFile()).toBe(file)
    expect(state.downloading().id).toBe(ready.id)
    holdList = true
    const pendingReload = state.reload()
    await waitFor(() => releaseList !== undefined, "list snapshot held")
    server.releaseBegin()
    await waitFor(() => !state.uploading(), "upload continues to ready")
    releaseList?.()
    await pendingReload
    expect(
      state.rows().some((row) => row.filename === "em-andamento.bin"),
    ).toBe(true)
    state.cancelDownload()
    await download
  } finally {
    releaseList?.()
    server.releaseBegin()
    state.deactivate()
    vi.unstubAllGlobals()
  }
})
