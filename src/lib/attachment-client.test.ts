/**
 * Client transport for native attachments: real bytes through a local fake
 * `fetch` that emulates the frozen `/attachments` contract (begin/list/
 * metadata/chunk/complete/cancel/content with Range). The tests observe
 * bytes and results (oracle SHA256 via `node:crypto`), not call counts
 * alone. The fake server is a test double for the transport implemented in
 * `src/server/attachment-http.ts`; it is not a substitute for the E2E run
 * against the real product.
 */
import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachmentTargetType,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import {
  ATTACHMENT_DOWNLOAD_RANGE_BYTES,
  AttachmentClientError,
  type AttachmentDetail,
  buildAttachmentIdempotencyKey,
  downloadAttachment,
  getAttachmentDetail,
  hashAttachmentBlob,
  isAttachmentAbort,
  listAttachments,
  parseAttachmentDetail,
  parseAttachmentListPage,
  reconcileAttachmentCancel,
  uploadAttachment,
} from "./attachment-client"

// --- fixtures -------------------------------------------------------------

const RANGE = ATTACHMENT_DOWNLOAD_RANGE_BYTES
const ONE_MIB_TAIL = RANGE + 5 // 1 MiB + 5 bytes: crosses the range limit
const CHUNKS = 6 // 5 full 192 KiB blocks + a 65 541-byte tail

function patternBytes(total: number): Uint8Array {
  const bytes = new Uint8Array(total)
  for (let i = 0; i < total; i += 1) bytes[i] = (i * 31 + 7) & 0xff
  return bytes
}

/**
 * Byte-exact comparison for large buffers. Vitest's `toEqual` walks a typed
 * array element by element: ~11 s for 1 MiB (measured), which blew the 5 s
 * test timeout under load. `Buffer.compare` is a native memcmp (~1 ms) and
 * proves the same thing: same length and every byte equal.
 */
function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength)
  expect(Buffer.compare(actual, expected)).toBe(0)
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function makeFile(
  name: string,
  bytes: Uint8Array,
  type = "application/octet-stream",
): File {
  return new File([bytes as BlobPart], name, { type })
}

const TARGET = { id: "iss-1", type: "issue" as AttachmentTargetType }

interface FakeLogEntry {
  method: string
  path: string
  range: string | null
}

interface FakeRow {
  chunks: Map<number, Uint8Array>
  createdBy: string
  id: string
  idempotencyKey: string | null
  status: "uploading" | "ready"
  targetId: string
  targetType: string
}

/**
 * In-memory emulation of the `/attachments` transport: cookie session in
 * `sessionWorkspace`, keyset list over `ready` rows, immutable 192 KiB
 * chunks, exact Range semantics (206 with `Content-Range`, 416 with the
 * `bytes star / TOTAL` marker), idempotent begin by `(workspace,
 * idempotencyKey)` and the digest refusal on `complete`. Test-only knobs
 * mutate the behaviour one at a time (corrupt/tamper/flip), each asserted
 * by its own case.
 */
class FakeAttachmentsServer {
  readonly fetchImpl: typeof fetch
  readonly log: FakeLogEntry[] = []
  putAttempts = new Map<number, number>()
  /** Test-only access to the stored rows (the fake is not a product copy). */
  readonly rows = new Map<string, FakeRow>()
  private idCounter = 0
  private keyIndex = new Map<string, string>()
  /** Targets readable by the session, as `type:id`. */
  allowedTargets = new Set<string>(["issue:iss-1"])
  canUpload = true
  corruptLastRangeByte = false
  failPutIndex: number | null = null
  flipToReadyBeforeDelete = false
  malformedList = false
  sessionWorkspace = "ws-1"
  truncateRangeBody = false
  wrongContentRange = false
  wrongContentRangeTotal = false

  constructor(private readonly workspaceId = "ws-1") {
    this.fetchImpl = (input, init) => this.handle(input, init)
  }

  // --- test-only access -----------------------------------------------------

  detailOf(rowId: string): AttachmentDetail {
    const row = this.rows.get(rowId)
    if (!row) throw new Error(`no row ${rowId}`)
    const total = this.totalOf(row)
    return {
      byteSize: total,
      chunkBytes: ATTACHMENT_CHUNK_BYTES,
      chunkCount: Math.ceil(total / ATTACHMENT_CHUNK_BYTES),
      createdAt: new Date(2026, 0, 1).toISOString(),
      createdByUserId: row.createdBy,
      filename: this.filenameOf(row),
      id: row.id,
      idempotencyKey: row.idempotencyKey,
      mediaType: this.mediaTypeOf(row),
      receivedChunkIndexes: [...row.chunks.keys()].sort((a, b) => a - b),
      sha256: this.shaOf(row),
      status: row.status,
      targetId: row.targetId,
      targetType: row.targetType as AttachmentDetail["targetType"],
      updatedAt: new Date(2026, 0, 2).toISOString(),
      workspaceId: this.workspaceId,
    }
  }

  private begin(
    filename: string,
    mediaType: string,
    sha: string,
    byteSize: number,
    key: string | null,
    createdBy = "u1",
  ): string {
    this.idCounter += 1
    const id = `att-${this.idCounter}`
    this.rows.set(id, {
      chunks: new Map(),
      createdBy,
      id,
      idempotencyKey: key,
      status: "uploading",
      targetId: TARGET.id,
      targetType: TARGET.type,
    })
    this.metadata.set(id, { byteSize, filename, mediaType, sha })
    if (key !== null) this.keyIndex.set(`${this.workspaceId}\u0000${key}`, id)
    return id
  }

  /** Per-row begin metadata (the fake keeps it beside the row). */
  readonly metadata = new Map<
    string,
    { byteSize: number; filename: string; mediaType: string; sha: string }
  >()

  private filenameOf(row: FakeRow): string {
    return this.metadata.get(row.id)?.filename ?? "x"
  }

  private mediaTypeOf(row: FakeRow): string {
    return this.metadata.get(row.id)?.mediaType ?? "application/octet-stream"
  }

  private shaOf(row: FakeRow): string {
    return this.metadata.get(row.id)?.sha ?? "0".repeat(64)
  }

  private totalOf(row: FakeRow): number {
    return this.metadata.get(row.id)?.byteSize ?? 0
  }

  private fileBytes(row: FakeRow): Uint8Array {
    const total = this.totalOf(row)
    const out = new Uint8Array(total)
    for (const [index, chunk] of row.chunks) {
      out.set(chunk, index * ATTACHMENT_CHUNK_BYTES)
    }
    return out
  }

  private targetOk(row: FakeRow): boolean {
    return this.allowedTargets.has(`${row.targetType}:${row.targetId}`)
  }

  private static json(
    body: unknown,
    init: { status: number } = { status: 200 },
  ) {
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
      status: init.status,
    })
  }

  private static error(key: string, status: number, code: string) {
    return FakeAttachmentsServer.json(
      { code, key },
      { status: status === 416 ? 416 : status },
    )
  }

  // --- request handling ------------------------------------------------------

  private async handle(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : String(input),
      "http://fake",
    )
    const method = (init?.method ?? "GET").toUpperCase()
    const range =
      method === "GET"
        ? ((init?.headers as Record<string, string> | null)?.range ?? null)
        : null
    this.log.push({ method, path: url.pathname, range })
    const signal = init?.signal ?? undefined
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError")

    const segments = url.pathname.split("/").filter(Boolean)
    if (segments[0] !== "attachments")
      return new Response("not found", { status: 404 })

    if (method === "POST" && segments.length === 1)
      return this.beginRequest(init)
    if (method === "GET" && segments.length === 1) return this.listRequest(url)
    if (segments.length >= 2) {
      const id = segments[1]
      const row = this.rows.get(id)
      const found = row !== undefined
      if (
        method === "GET" &&
        segments.length === 3 &&
        segments[2] === "metadata"
      ) {
        if (!found || !this.targetOk(row))
          return FakeAttachmentsServer.error(
            "errors.common.notFound",
            404,
            "NOT_FOUND",
          )
        if (row.status === "uploading" && row.createdBy !== "u1")
          return FakeAttachmentsServer.error(
            "errors.common.forbidden",
            403,
            "FORBIDDEN",
          )
        return FakeAttachmentsServer.json(this.detailOf(id))
      }
      if (method === "PUT" && segments.length === 4 && segments[2] === "chunks")
        return this.putChunk(id, segments[3] ?? "", init, signal)
      if (
        method === "POST" &&
        segments.length === 3 &&
        segments[2] === "complete"
      )
        return this.complete(id)
      if (
        (method === "GET" || method === "HEAD") &&
        segments.length === 3 &&
        segments[2] === "content"
      )
        return method === "HEAD"
          ? this.headRequest(id)
          : this.contentRequest(id, range)
      if (method === "DELETE" && segments.length === 2) return this.cancel(id)
    }
    return new Response("not found", { status: 404 })
  }

  private target404(): Response {
    const keyByType: Record<string, string> = {
      artifact: "errors.artifact.notFound",
      initiative: "errors.initiative.notFound",
      issue: "errors.issue.notFound",
      project: "errors.project.notFound",
    }
    return FakeAttachmentsServer.error(
      keyByType[TARGET.type] ?? "errors.common.notFound",
      404,
      "NOT_FOUND",
    )
  }

  private async beginRequest(init?: RequestInit): Promise<Response> {
    // The client transport sends a bounded JSON string body.
    const json = JSON.parse(init?.body as string) as {
      byteSize: number
      filename: string
      idempotencyKey?: string
      mediaType: string
      sha256: string
      target: { id: string; type: string }
    }
    const {
      byteSize,
      filename,
      idempotencyKey,
      mediaType,
      sha256: sha,
      target,
    } = json
    const targetKey = `${target.type}:${target.id}`
    if (!this.allowedTargets.has(targetKey)) return this.target404()
    if (
      typeof byteSize !== "number" ||
      byteSize < 1 ||
      byteSize > 64 * 1024 * 1024 ||
      typeof filename !== "string" ||
      filename.length === 0 ||
      filename.length > 255 ||
      typeof mediaType !== "string" ||
      !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType) ||
      typeof sha !== "string" ||
      !/^[0-9a-f]{64}$/.test(sha) ||
      (idempotencyKey !== undefined &&
        (typeof idempotencyKey !== "string" || idempotencyKey.length > 200))
    ) {
      return FakeAttachmentsServer.error(
        "errors.common.unknown",
        400,
        "VALIDATION",
      )
    }
    const key = idempotencyKey ?? null
    if (key !== null) {
      const existingId = this.keyIndex.get(`${this.workspaceId}\u0000${key}`)
      const existing = existingId ? this.rows.get(existingId) : undefined
      if (existing) {
        const meta = this.metadata.get(existing.id)
        if (
          meta === undefined ||
          meta.byteSize !== byteSize ||
          meta.filename !== filename ||
          meta.mediaType !== mediaType ||
          meta.sha !== sha ||
          existing.targetId !== target.id ||
          existing.targetType !== target.type
        ) {
          return FakeAttachmentsServer.error(
            "errors.common.conflict",
            409,
            "CONFLICT",
          )
        }
        return FakeAttachmentsServer.json(this.detailOf(existing.id), {
          status: 200,
        })
      }
    }
    const id = this.begin(filename, mediaType, sha, byteSize, key)
    return FakeAttachmentsServer.json(this.detailOf(id), { status: 201 })
  }

  private listRequest(url: URL): Response {
    const type = url.searchParams.get("targetType")
    const id = url.searchParams.get("targetId")
    if (!type || !id)
      return FakeAttachmentsServer.error(
        "errors.common.unknown",
        400,
        "VALIDATION",
      )
    if (!this.allowedTargets.has(`${type}:${id}`)) return this.target404()
    const limitRaw = url.searchParams.get("limit")
    const limit = limitRaw === null ? 100 : Number(limitRaw)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      return FakeAttachmentsServer.error(
        "errors.common.unknown",
        400,
        "VALIDATION",
      )
    const key = url.searchParams.get("idempotencyKey")
    const ready = [...this.rows.values()]
      .filter(
        (row) =>
          row.status === "ready" &&
          row.targetType === type &&
          row.targetId === id &&
          (key === null || row.idempotencyKey === key),
      )
      .sort(
        (a, b) =>
          (this.metadata.get(b.id)?.byteSize ?? 0) -
            (this.metadata.get(a.id)?.byteSize ?? 0) ||
          b.id.localeCompare(a.id),
      )
    const cursorRaw = url.searchParams.get("cursor")
    const start = cursorRaw
      ? Number(Buffer.from(cursorRaw, "base64url").toString("utf8"))
      : 0
    const page = ready.slice(start, start + limit)
    const body: {
      canUpload: boolean
      items: AttachmentDetail[]
      nextCursor: string | null
    } = {
      canUpload: this.canUpload,
      items: page.map((row) => this.detailOf(row.id)),
      nextCursor:
        start + limit < ready.length
          ? Buffer.from(String(start + limit), "utf8").toString("base64url")
          : null,
    }
    if (this.malformedList) {
      ;(body.items[0] as { status: string }).status = "weird"
    }
    return FakeAttachmentsServer.json(body)
  }

  private contentRequest(id: string, range: string | null): Response {
    const row = this.rows.get(id)
    if (!row || row.status !== "ready" || !this.targetOk(row))
      return FakeAttachmentsServer.error(
        "errors.common.notFound",
        404,
        "NOT_FOUND",
      )
    const total = this.totalOf(row)
    const file = this.fileBytes(row)
    if (range === null) {
      if (total > RANGE)
        return new Response(null, {
          headers: { "content-range": `bytes */${total}` },
          status: 416,
        })
      return new Response(file as BlobPart, {
        headers: {
          "accept-ranges": "bytes",
          "content-length": String(total),
          "content-type": "application/octet-stream",
        },
        status: 200,
      })
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)
    if (!match)
      return new Response(null, {
        headers: { "content-range": `bytes */${total}` },
        status: 416,
      })
    const start = Number(match[1])
    const end = Number(match[2])
    if (
      end < start ||
      start >= total ||
      end - start + 1 > RANGE ||
      start < 0 ||
      end < 0
    ) {
      return new Response(null, {
        headers: { "content-range": `bytes */${total}` },
        status: 416,
      })
    }
    const body = file.subarray(start, end + 1)
    const out = new Uint8Array(body)
    if (this.corruptLastRangeByte && end + 1 === total) {
      out[out.length - 1] ^= 0xff
    }
    const payload = this.truncateRangeBody
      ? out.subarray(0, Math.max(0, out.length - 1))
      : out
    const reportedEnd = this.wrongContentRange ? end + 1 : end
    const reportedTotal = this.wrongContentRangeTotal ? total + 1 : total
    return new Response(payload, {
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(payload.length),
        "content-range": `bytes ${start}-${reportedEnd}/${reportedTotal}`,
        "content-type": "application/octet-stream",
      },
      status: 206,
    })
  }

  private headRequest(id: string): Response {
    const row = this.rows.get(id)
    if (!row || row.status !== "ready")
      return FakeAttachmentsServer.error(
        "errors.common.notFound",
        404,
        "NOT_FOUND",
      )
    return new Response(null, {
      headers: {
        "accept-ranges": "bytes",
        "content-length": String(this.totalOf(row)),
        "content-range": `bytes */${this.totalOf(row)}`,
        "content-type": "application/octet-stream",
      },
      status: 200,
    })
  }

  private async putChunk(
    id: string,
    indexRaw: string,
    init: RequestInit | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const row = this.rows.get(id)
    const index = Number(indexRaw)
    if (!row || !Number.isSafeInteger(index))
      return FakeAttachmentsServer.error(
        "errors.common.notFound",
        404,
        "NOT_FOUND",
      )
    if (this.failPutIndex === index && !row.chunks.has(index)) {
      this.failPutIndex = null
      await abortableWait(signal)
      throw new TypeError("fetch failed")
    }
    const total = this.totalOf(row)
    const expected = attachmentChunkSize(total, index)
    if (
      row.status !== "uploading" ||
      !this.targetOk(row) ||
      row.createdBy !== "u1" ||
      expected === 0
    ) {
      if (row.status !== "uploading")
        return FakeAttachmentsServer.error(
          "errors.common.conflict",
          409,
          "CONFLICT",
        )
      return this.target404()
    }
    let bytes: Uint8Array
    try {
      const body = init?.body
      if (!(body instanceof Blob)) throw new TypeError("no body")
      bytes = new Uint8Array(await abortableRead(body, signal))
    } catch (error) {
      if (isAbort(error)) throw error
      return FakeAttachmentsServer.error(
        "errors.common.unknown",
        400,
        "VALIDATION",
      )
    }
    this.putAttempts.set(index, (this.putAttempts.get(index) ?? 0) + 1)
    if (bytes.length !== expected)
      return FakeAttachmentsServer.error(
        "errors.common.unknown",
        400,
        "VALIDATION",
      )
    const stored = row.chunks.get(index)
    if (stored !== undefined) {
      if (bytesEqual(stored, bytes))
        return FakeAttachmentsServer.json({ attachmentId: id, index })
      return FakeAttachmentsServer.error(
        "errors.common.conflict",
        409,
        "CONFLICT",
      )
    }
    row.chunks.set(index, bytes.slice())
    return FakeAttachmentsServer.json({ attachmentId: id, index })
  }

  private complete(id: string): Response {
    const row = this.rows.get(id)
    if (!row || !this.targetOk(row))
      return FakeAttachmentsServer.error(
        "errors.common.notFound",
        404,
        "NOT_FOUND",
      )
    if (row.status === "ready")
      return FakeAttachmentsServer.json(this.detailOf(id))
    const total = this.totalOf(row)
    const count = Math.ceil(total / ATTACHMENT_CHUNK_BYTES)
    for (let i = 0; i < count; i += 1) {
      if (!row.chunks.has(i))
        return FakeAttachmentsServer.error(
          "errors.common.conflict",
          409,
          "CONFLICT",
        )
    }
    const digest = sha256Hex(this.fileBytes(row))
    if (digest !== this.shaOf(row))
      return FakeAttachmentsServer.error(
        "errors.common.conflict",
        409,
        "CONFLICT",
      )
    row.status = "ready"
    return FakeAttachmentsServer.json(this.detailOf(id))
  }

  private cancel(id: string): Response {
    const row = this.rows.get(id)
    if (!row)
      return FakeAttachmentsServer.error(
        "errors.common.notFound",
        404,
        "NOT_FOUND",
      )
    if (this.flipToReadyBeforeDelete) {
      this.flipToReadyBeforeDelete = false
      row.status = "ready"
    }
    if (row.status === "ready")
      return FakeAttachmentsServer.error(
        "errors.common.conflict",
        409,
        "CONFLICT",
      )
    this.rows.delete(id)
    if (row.idempotencyKey !== null)
      this.keyIndex.delete(`${this.workspaceId}\u0000${row.idempotencyKey}`)
    return new Response(null, { status: 204 })
  }
}

function abortableRead(body: Blob, signal: AbortSignal | undefined) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
    signal?.addEventListener("abort", onAbort, { once: true })
    body
      .arrayBuffer()
      .then((buffer) => {
        signal?.removeEventListener("abort", onAbort)
        resolve(buffer)
      })
      .catch((error) => {
        signal?.removeEventListener("abort", onAbort)
        reject(error)
      })
  })
}

function abortableWait(signal: AbortSignal | undefined) {
  if (!signal) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
    setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, 0)
  })
}

function isAbort(error: unknown): boolean {
  return (
    error instanceof Error && (error as { name?: string }).name === "AbortError"
  )
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

async function readJson(response: Response): Promise<unknown> {
  return (await response.json()) as unknown
}

// --- hash ------------------------------------------------------------------

describe("hashAttachmentBlob", () => {
  test("streams the file in 192 KiB blocks and matches the oracle", async () => {
    const total = 3 * ATTACHMENT_CHUNK_BYTES + 1 // 589 825 bytes
    const bytes = patternBytes(total)
    const file = makeFile("boundary.bin", bytes)
    const seen: number[] = []
    const digest = await hashAttachmentBlob(file, {
      onProgress: (done) => seen.push(done),
    })
    expect(digest).toBe(sha256Hex(bytes))
    // Three full 192 KiB blocks, then the final 1-byte block: four progress
    // updates, the last one landing exactly on the file size.
    expect(seen).toEqual([
      ATTACHMENT_CHUNK_BYTES,
      2 * ATTACHMENT_CHUNK_BYTES,
      3 * ATTACHMENT_CHUNK_BYTES,
      total,
    ])
  })

  test("a file larger than 1 MiB + tail hashes across the range boundary", async () => {
    const bytes = patternBytes(ONE_MIB_TAIL)
    const digest = await hashAttachmentBlob(makeFile("big.bin", bytes))
    expect(digest).toBe(sha256Hex(bytes))
  })

  test("refuses an empty or oversize file before hashing", async () => {
    await expect(
      hashAttachmentBlob(makeFile("empty.bin", new Uint8Array(0))),
    ).rejects.toMatchObject({ code: "invalid" })
    const over = new Uint8Array(ATTACHMENT_MAX_BYTES_TEST + 1)
    await expect(
      hashAttachmentBlob(makeFile("over.bin", over)),
    ).rejects.toMatchObject({
      code: "invalid",
    })
  })

  test("an already-aborted signal aborts before any progress", async () => {
    const controller = new AbortController()
    controller.abort()
    const seen: number[] = []
    const error = await hashAttachmentBlob(
      makeFile("a.bin", patternBytes(100)),
      {
        onProgress: (done) => seen.push(done),
        signal: controller.signal,
      },
    ).catch((caught: unknown) => caught)
    expect(isAttachmentAbort(error)).toBe(true)
    expect(seen).toHaveLength(0)
  })
})

const ATTACHMENT_MAX_BYTES_TEST = 64 * 1024 * 1024

// --- idempotency key ----------------------------------------------------------

describe("buildAttachmentIdempotencyKey", () => {
  const input = {
    byteSize: ONE_MIB_TAIL,
    filename: "relatório final.pdf",
    mediaType: "application/pdf",
    sha256: "ab".repeat(32),
    target: TARGET,
    workspaceId: "ws-1",
  }

  test("is deterministic, bounded and namespaced", () => {
    const a = buildAttachmentIdempotencyKey(input)
    const b = buildAttachmentIdempotencyKey({ ...input })
    expect(a).toBe(b)
    expect(a).toMatch(/^ui-attachment:[0-9a-f]{64}$/)
    expect(a.length).toBeLessThanOrEqual(200)
  })

  test("diverges with every identity the contract names", () => {
    const base = buildAttachmentIdempotencyKey(input)
    expect(
      buildAttachmentIdempotencyKey({ ...input, workspaceId: "ws-2" }),
    ).not.toBe(base)
    expect(
      buildAttachmentIdempotencyKey({
        ...input,
        target: { id: "iss-2", type: "issue" },
      }),
    ).not.toBe(base)
    expect(
      buildAttachmentIdempotencyKey({ ...input, sha256: "cd".repeat(32) }),
    ).not.toBe(base)
    expect(buildAttachmentIdempotencyKey({ ...input, byteSize: 10 })).not.toBe(
      base,
    )
    expect(
      buildAttachmentIdempotencyKey({ ...input, filename: "outro.pdf" }),
    ).not.toBe(base)
  })

  test("refuses an identity the server would refuse", () => {
    expect(() =>
      buildAttachmentIdempotencyKey({ ...input, sha256: "nope" }),
    ).toThrow(AttachmentClientError)
    expect(() =>
      buildAttachmentIdempotencyKey({ ...input, byteSize: 0 }),
    ).toThrow(AttachmentClientError)
  })
})

// --- parsers -------------------------------------------------------------------

const VALID_DETAIL: Record<string, unknown> = {
  byteSize: ONE_MIB_TAIL,
  chunkBytes: ATTACHMENT_CHUNK_BYTES,
  chunkCount: CHUNKS,
  createdAt: "2026-10-06T12:00:00.000Z",
  createdByUserId: "u1",
  filename: "big.bin",
  id: "att-1",
  idempotencyKey: `ui-attachment:${"ab".repeat(32)}`,
  mediaType: "application/octet-stream",
  receivedChunkIndexes: [0, 1],
  sha256: "ab".repeat(32),
  status: "uploading",
  targetId: "iss-1",
  targetType: "issue",
  updatedAt: "2026-10-06T12:00:00.000Z",
  workspaceId: "ws-1",
}

describe("parseAttachmentDetail", () => {
  test("accepts the frozen wire shape (ISO dates)", () => {
    const detail = parseAttachmentDetail(VALID_DETAIL)
    expect(detail.id).toBe("att-1")
    expect(detail.status).toBe("uploading")
    expect(detail.receivedChunkIndexes).toEqual([0, 1])
  })

  test("rejects a malformed field instead of guessing", () => {
    const breakField = (patch: Record<string, unknown>) =>
      parseAttachmentDetail({ ...VALID_DETAIL, ...patch })
    expect(() => breakField({ status: "done" })).toThrow(AttachmentClientError)
    expect(() => breakField({ byteSize: 0 })).toThrow(AttachmentClientError)
    // chunkCount that does not derive from byteSize: a drifted shape.
    expect(() =>
      breakField({ byteSize: 5 * ATTACHMENT_CHUNK_BYTES, chunkCount: CHUNKS }),
    ).toThrow(AttachmentClientError)
    expect(() => breakField({ receivedChunkIndexes: [1, 0] })).toThrow(
      AttachmentClientError,
    )
    expect(() => breakField({ receivedChunkIndexes: [0, CHUNKS] })).toThrow(
      AttachmentClientError,
    )
    expect(() => breakField({ sha256: "G".repeat(64) })).toThrow(
      AttachmentClientError,
    )
    expect(() => breakField({ mediaType: "text/html; charset=utf-8" })).toThrow(
      AttachmentClientError,
    )
    expect(() => breakField({ targetType: "board" })).toThrow(
      AttachmentClientError,
    )
    expect(() => breakField({ targetId: "" })).toThrow(AttachmentClientError)
    expect(() => breakField({ filename: "a/b.txt" })).toThrow(
      AttachmentClientError,
    )
  })
})

describe("parseAttachmentListPage", () => {
  test("accepts items, cursor and canUpload", () => {
    const page = parseAttachmentListPage({
      canUpload: true,
      items: [VALID_DETAIL],
      nextCursor: "c-2",
    })
    expect(page.items).toHaveLength(1)
    expect(page.nextCursor).toBe("c-2")
    expect(page.canUpload).toBe(true)
  })

  test("rejects the whole page when one item or flag is off contract", () => {
    const page = {
      canUpload: true,
      items: [VALID_DETAIL],
      nextCursor: null,
    }
    expect(() =>
      parseAttachmentListPage({
        ...page,
        items: [{ ...VALID_DETAIL, status: "weird" }],
      }),
    ).toThrow(AttachmentClientError)
    expect(() =>
      parseAttachmentListPage({ ...page, canUpload: "yes" }),
    ).toThrow(AttachmentClientError)
    expect(() => parseAttachmentListPage({ ...page, nextCursor: 42 })).toThrow(
      AttachmentClientError,
    )
    expect(() => parseAttachmentListPage({ ...page, items: "no" })).toThrow(
      AttachmentClientError,
    )
  })
})

// --- upload ---------------------------------------------------------------------

describe("uploadAttachment", () => {
  test("lands a multi-block file byte-exact and completes ready", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const file = makeFile("multi.bin", bytes)
    const progress: string[] = []
    const result = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      onProgress: (p) => progress.push(p.phase),
      target: TARGET,
      workspaceId: "ws-1",
    })
    expect(result.detail.status).toBe("ready")
    expect(result.detail.sha256).toBe(sha256Hex(bytes))
    expect(result.resumed).toBe(false)
    // Every block stored exactly once, at the exact sizes the domain derives.
    for (let index = 0; index < CHUNKS; index += 1) {
      expect(server.putAttempts.get(index)).toBe(1)
    }
    const row = [...server.rows.values()][0]
    expect(row.chunks.get(0)?.byteLength).toBe(ATTACHMENT_CHUNK_BYTES)
    expect(row.chunks.get(CHUNKS - 1)?.byteLength).toBe(
      ONE_MIB_TAIL - (CHUNKS - 1) * ATTACHMENT_CHUNK_BYTES,
    )
    expect(
      server.log.filter(
        (entry) => entry.method === "POST" && entry.path === "/attachments",
      ).length,
    ).toBe(1)
    expect(progress[0]).toBe("preparing")
    expect(progress).toContain("uploading")
    expect(progress.at(-1)).toBe("completing")
  })

  test("an empty file type falls back to application/octet-stream on begin", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(1000)
    const file = makeFile("plain.bin", bytes, "")
    const result = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    expect(result.detail.mediaType).toBe("application/octet-stream")
  })

  test("a parameterized media type is refused before any request", async () => {
    const server = new FakeAttachmentsServer()
    const file = makeFile(
      "page.html",
      patternBytes(10),
      "text/html; charset=utf-8",
    )
    await expect(
      uploadAttachment({
        fetchImpl: server.fetchImpl,
        file,
        target: TARGET,
        workspaceId: "ws-1",
      }),
    ).rejects.toMatchObject({ code: "invalid" })
    expect(server.log).toHaveLength(0)
  })

  test("an oversize file is refused before any request", async () => {
    const server = new FakeAttachmentsServer()
    const file = makeFile(
      "huge.bin",
      new Uint8Array(ATTACHMENT_MAX_BYTES_TEST + 1),
    )
    await expect(
      uploadAttachment({
        fetchImpl: server.fetchImpl,
        file,
        target: TARGET,
        workspaceId: "ws-1",
      }),
    ).rejects.toMatchObject({ code: "invalid" })
    expect(server.log).toHaveLength(0)
  })

  test("a trashed target refuses the begin with the real per-type key", async () => {
    const server = new FakeAttachmentsServer()
    server.allowedTargets = new Set()
    const error = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file: makeFile("x.bin", patternBytes(10)),
      target: TARGET,
      workspaceId: "ws-1",
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AttachmentClientError)
    expect((error as AttachmentClientError).key).toBe("errors.issue.notFound")
    expect((error as AttachmentClientError).status).toBe(404)
  })

  test("a same-name file with different bytes is a separate upload", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(2000)
    const file = makeFile("dup.bin", bytes)
    const first = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    // Same name, different bytes: the derived key differs, so this is a new
    // upload, not a retry of the old row.
    const other = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file: makeFile("dup.bin", patternBytes(2000 + 1)),
      target: TARGET,
      workspaceId: "ws-1",
    })
    expect(other.detail.id).not.toBe(first.detail.id)
    const page = await listAttachments({
      fetchImpl: server.fetchImpl,
      target: TARGET,
    })
    expect(page.items).toHaveLength(2)
    expect(page.items.map((item) => item.id).sort()).toEqual(
      [first.detail.id, other.detail.id].sort(),
    )
  })

  test("a digest refusal at complete surfaces the conflict key", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const file = makeFile("tainted.bin", bytes)
    const sha = sha256Hex(bytes)
    const key = buildAttachmentIdempotencyKey({
      byteSize: ONE_MIB_TAIL,
      filename: "tainted.bin",
      mediaType: "application/octet-stream",
      sha256: sha,
      target: TARGET,
      workspaceId: "ws-1",
    })
    const begin = await server.fetchImpl("/attachments", {
      body: JSON.stringify({
        byteSize: ONE_MIB_TAIL,
        filename: "tainted.bin",
        idempotencyKey: key,
        mediaType: "application/octet-stream",
        sha256: sha,
        target: TARGET,
      }),
      method: "POST",
    })
    const detail = (await begin.json()) as AttachmentDetail
    // Block 0 is already "stored" with the wrong bytes: the client skips it
    // (the server confirmed it), and the complete-time rehash must refuse.
    server.rows.get(detail.id)?.chunks.set(0, new Uint8Array(1).fill(0xaa))
    const error = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    }).catch((caught: unknown) => caught)
    expect((error as AttachmentClientError).key).toBe("errors.common.conflict")
    expect((error as AttachmentClientError).status).toBe(409)
    // The row is not ready: a refused complete is never reported as success.
    expect(server.rows.get(detail.id)?.status).toBe("uploading")
  })

  test("aborting mid-upload stops with an abort, not a success", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const file = makeFile("aborted.bin", bytes)
    const controller = new AbortController()
    const promise = uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      onProgress: (p) => {
        // After two blocks are ACKed the caller gives up.
        if (p.phase === "uploading" && p.fraction >= 2 / CHUNKS)
          controller.abort()
      },
      signal: controller.signal,
      target: TARGET,
      workspaceId: "ws-1",
    })
    const error = await promise.catch((caught: unknown) => caught)
    expect(isAttachmentAbort(error)).toBe(true)
    const row = [...server.rows.values()][0]
    expect(row.status).toBe("uploading")
    expect(row.chunks.size).toBe(2)
  })

  test("retry resumes from the server-confirmed blocks without re-sending them", async () => {
    const server = new FakeAttachmentsServer()
    server.failPutIndex = 2 // the first attempt dies on block 2 (nothing stored)
    const bytes = patternBytes(ONE_MIB_TAIL)
    const file = makeFile("resume.bin", bytes)
    const first = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    }).catch((caught: unknown) => caught)
    expect(first).toBeInstanceOf(AttachmentClientError)
    expect((first as AttachmentClientError).code).toBe("network")

    const second = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    expect(second.detail.status).toBe("ready")
    expect(second.detail.sha256).toBe(sha256Hex(bytes))
    expect(second.resumed).toBe(true)
    // Confirmed blocks (0, 1) are sent exactly once overall. Block 2's first
    // attempt was a lost request (network failure: it never reached the
    // server, so it is not counted) and the retry lands it once.
    expect(server.putAttempts.get(0)).toBe(1)
    expect(server.putAttempts.get(1)).toBe(1)
    expect(server.putAttempts.get(2)).toBe(1)
    expect(server.putAttempts.get(5)).toBe(1)
  })

  test("a begin that resolves an already-ready row uploads nothing", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const file = makeFile("again.bin", bytes)
    const first = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    expect(first.detail.status).toBe("ready")
    const putsBefore = server.log.filter(
      (entry) => entry.method === "PUT",
    ).length
    const second = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    expect(second.detail.status).toBe("ready")
    expect(second.resumed).toBe(true)
    expect(server.log.filter((entry) => entry.method === "PUT").length).toBe(
      putsBefore,
    )
    expect(second.detail.id).toBe(first.detail.id)
  })

  test("complete racing a ready row still returns the ready detail", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ATTACHMENT_CHUNK_BYTES + 10)
    const file = makeFile("race.bin", bytes)
    const result = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    // The fake completes idempotently: a second complete answers the ready row.
    const again = (await readJson(
      await server.fetchImpl(`/attachments/${result.detail.id}/complete`, {
        method: "POST",
      }),
    )) as AttachmentDetail
    expect(again.status).toBe("ready")
  })
})

// --- begin phase under cancel --------------------------------------------------
//
// The begin answer is the identity of the reservation: a cancel before the
// answer must still learn the id (the begin request is not aborted away),
// a lost answer keeps the reservation reachable for an explicit resume, and
// a hung begin is refused after a bounded wait instead of holding the
// section.

describe("uploadAttachment begin phase under cancel", () => {
  /**
   * A begin whose row is committed on the server before the answer crosses
   * (the real server commits the reservation inside the request). One knob
   * at a time: `holdBegin` (the answer is held after the commit),
   * `lostBegin` (the commit lands and the answer is dropped) or
   * `hangBegin` (the request never answers; only an abort of the signal it
   * was handed can stop it — real `fetch` semantics).
   */
  class HeldBeginServer {
    lostBegin = false
    hangBegin = false
    private gate: Promise<void> | null = null
    private releaseGate: (() => void) | null = null
    private readonly inner = new FakeAttachmentsServer()
    readonly fetchImpl: typeof fetch

    constructor() {
      this.fetchImpl = async (input, init) => {
        const path =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : String(input)
        const isBegin = init?.method === "POST" && path === "/attachments"
        if (isBegin && this.hangBegin) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            )
          })
        }
        const flight = this.inner.fetchImpl(input, init)
        if (!isBegin) return flight
        // The in-flight window: an abort of the carried signal rejects the
        // request, otherwise the row is committed and the answer is held.
        const signal = init?.signal
        const aborted = signal
          ? new Promise<never>((_, reject) => {
              signal.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              )
            })
          : (Promise.resolve() as Promise<never>)
        const response = await Promise.race([flight, aborted])
        if (this.lostBegin) throw new TypeError("fetch failed")
        if (this.gate !== null) await this.gate
        return response
      }
    }

    /** Hold the begin answer after the row is committed. */
    holdBegin(): void {
      this.gate = new Promise<void>((resolve) => {
        this.releaseGate = resolve
      })
    }

    releaseBegin(): void {
      this.releaseGate?.()
      this.gate = null
    }

    get rows() {
      return this.inner.rows
    }

    get log() {
      return this.inner.log
    }
  }

  test("a cancel before the begin answer still lands the answer with the id", async () => {
    const held = new HeldBeginServer()
    held.holdBegin()
    const file = makeFile("held.bin", patternBytes(ONE_MIB_TAIL))
    const controller = new AbortController()
    let beginId: string | null = null
    const promise = uploadAttachment({
      fetchImpl: held.fetchImpl,
      file,
      onBegin: (detail) => {
        beginId = detail.id
      },
      signal: controller.signal,
      target: TARGET,
      workspaceId: "ws-1",
    })
    // Explicit phase signal: the row is committed on the server (the begin
    // request is in flight) before the user cancels.
    for (let i = 0; i < 2000 && held.rows.size === 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 1))
    expect(held.rows.size).toBe(1)
    controller.abort()
    held.releaseBegin()
    const error = (await promise.catch((caught: unknown) => caught)) as unknown
    expect(isAttachmentAbort(error)).toBe(true)
    // The answer still crossed with the id, so the caller can reconcile the
    // reservation by id; nothing was uploaded past begin.
    expect(beginId).not.toBeNull()
    expect(held.rows.has(beginId ?? "")).toBe(true)
    expect(held.log.filter((entry) => entry.method === "PUT")).toHaveLength(0)
  })

  test("a lost begin answer is a network refusal that keeps the reservation", async () => {
    const held = new HeldBeginServer()
    held.lostBegin = true
    const error = (await uploadAttachment({
      fetchImpl: held.fetchImpl,
      file: makeFile("lost.bin", patternBytes(ONE_MIB_TAIL)),
      target: TARGET,
      workspaceId: "ws-1",
    }).catch((caught: unknown) => caught)) as AttachmentClientError
    expect(error).toBeInstanceOf(AttachmentClientError)
    expect(error.code).toBe("network")
    // The row was committed before the answer was lost: the reservation
    // remains, reachable by its idempotency key for an explicit resume.
    expect(held.rows.size).toBe(1)
    expect(held.log.filter((entry) => entry.method === "PUT")).toHaveLength(0)
  })

  test("a hung begin is refused with a network error after the bounded wait", async () => {
    const held = new HeldBeginServer()
    held.hangBegin = true
    const error = (await uploadAttachment({
      beginTimeoutMs: 50,
      fetchImpl: held.fetchImpl,
      file: makeFile("hung.bin", patternBytes(ONE_MIB_TAIL)),
      target: TARGET,
      workspaceId: "ws-1",
    }).catch((caught: unknown) => caught)) as AttachmentClientError
    expect(error).toBeInstanceOf(AttachmentClientError)
    expect(error.code).toBe("network")
  })

  test("a cancel during the hash stops before any begin request", async () => {
    const held = new HeldBeginServer()
    const file = makeFile("hash.bin", patternBytes(ONE_MIB_TAIL))
    const controller = new AbortController()
    let began = false
    const error = (await uploadAttachment({
      fetchImpl: held.fetchImpl,
      file,
      onBegin: () => {
        began = true
      },
      onProgress: (progress) => {
        if (progress.phase === "preparing" && progress.fraction >= 1 / CHUNKS)
          controller.abort()
      },
      signal: controller.signal,
      target: TARGET,
      workspaceId: "ws-1",
    }).catch((caught: unknown) => caught)) as unknown
    expect(isAttachmentAbort(error)).toBe(true)
    expect(began).toBe(false)
    expect(held.rows.size).toBe(0)
    expect(held.log).toHaveLength(0)
  })
})

// --- cancel reconciliation -------------------------------------------------------

describe("reconcileAttachmentCancel", () => {
  /** A deterministic pending row: a direct begin plus two landed blocks. */
  async function pendingRow(server: FakeAttachmentsServer): Promise<string> {
    const bytes = patternBytes(ONE_MIB_TAIL)
    const sha = sha256Hex(bytes)
    const key = buildAttachmentIdempotencyKey({
      byteSize: ONE_MIB_TAIL,
      filename: "c.bin",
      mediaType: "application/octet-stream",
      sha256: sha,
      target: TARGET,
      workspaceId: "ws-1",
    })
    const begin = await server.fetchImpl("/attachments", {
      body: JSON.stringify({
        byteSize: ONE_MIB_TAIL,
        filename: "c.bin",
        idempotencyKey: key,
        mediaType: "application/octet-stream",
        sha256: sha,
        target: TARGET,
      }),
      method: "POST",
    })
    expect(begin.status).toBe(201)
    const detail = (await begin.json()) as AttachmentDetail
    for (let index = 0; index < 2; index += 1) {
      const start = index * ATTACHMENT_CHUNK_BYTES
      const chunk = bytes.subarray(
        start,
        Math.min(start + ATTACHMENT_CHUNK_BYTES, ONE_MIB_TAIL),
      )
      const put = await server.fetchImpl(
        `/attachments/${detail.id}/chunks/${index}`,
        { body: new Blob([chunk as BlobPart]), method: "PUT" },
      )
      expect(put.status).toBe(200)
    }
    return detail.id
  }

  test("deletes a pending row and reports the absence", async () => {
    const server = new FakeAttachmentsServer()
    const id = await pendingRow(server)
    const result = await reconcileAttachmentCancel({
      fetchImpl: server.fetchImpl,
      id,
    })
    expect(result).toBeNull()
    expect(server.rows.has(id)).toBe(false)
  })

  test("never deletes a row that raced to ready: it reconciles the detail", async () => {
    const server = new FakeAttachmentsServer()
    const id = await pendingRow(server)
    server.flipToReadyBeforeDelete = true
    const result = await reconcileAttachmentCancel({
      fetchImpl: server.fetchImpl,
      id,
    })
    expect(result).not.toBeNull()
    expect(result?.status).toBe("ready")
    expect(server.rows.has(id)).toBe(true)
  })

  test("a row already gone reconciles to the absence", async () => {
    const server = new FakeAttachmentsServer()
    const id = "att-missing"
    const result = await reconcileAttachmentCancel({
      fetchImpl: server.fetchImpl,
      id,
    })
    expect(result).toBeNull()
  })
})

// --- download ----------------------------------------------------------------------

describe("downloadAttachment", () => {
  async function readyFile(
    server: FakeAttachmentsServer,
    bytes: Uint8Array,
    name = "dl.bin",
  ): Promise<AttachmentDetail> {
    const file = makeFile(name, bytes)
    const result = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    return result.detail
  }

  test("a 1 MiB file downloads once, without Range, byte-exact", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(RANGE)
    const detail = await readyFile(server, bytes)
    const blob = await downloadAttachment({
      detail,
      fetchImpl: server.fetchImpl,
    })
    expectBytesEqual(new Uint8Array(await blob.arrayBuffer()), bytes)
    const contents = server.log.filter(
      (entry) => entry.path === `/attachments/${detail.id}/content`,
    )
    expect(contents).toHaveLength(1)
    expect(contents[0].range).toBeNull()
  })

  test("a larger file downloads in 1 MiB closed ranges crossing chunk edges", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const detail = await readyFile(server, bytes)
    const seen: number[] = []
    const blob = await downloadAttachment({
      detail,
      fetchImpl: server.fetchImpl,
      onProgress: (done) => seen.push(done),
    })
    const out = new Uint8Array(await blob.arrayBuffer())
    expectBytesEqual(out, bytes)
    const ranges = server.log
      .filter((entry) => entry.path === `/attachments/${detail.id}/content`)
      .map((entry) => entry.range)
    expect(ranges).toEqual(["bytes=0-1048575", "bytes=1048576-1048580"])
    expect(seen).toEqual([RANGE, ONE_MIB_TAIL])
  })

  test("a wrong Content-Range end refuses the file", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(RANGE + 4096)
    const detail = await readyFile(server, bytes)
    server.wrongContentRange = true
    await expect(
      downloadAttachment({ detail, fetchImpl: server.fetchImpl }),
    ).rejects.toMatchObject({ code: "malformed" })
  })

  test("a wrong Content-Range total refuses the file", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(RANGE + 4096)
    const detail = await readyFile(server, bytes)
    server.wrongContentRangeTotal = true
    await expect(
      downloadAttachment({ detail, fetchImpl: server.fetchImpl }),
    ).rejects.toMatchObject({ code: "malformed" })
  })

  test("a truncated range body refuses the file", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(RANGE + 4096)
    const detail = await readyFile(server, bytes)
    server.truncateRangeBody = true
    await expect(
      downloadAttachment({ detail, fetchImpl: server.fetchImpl }),
    ).rejects.toMatchObject({ code: "malformed" })
  })

  test("a corrupted final byte is caught by the digest, never delivered", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(RANGE + 4096)
    const detail = await readyFile(server, bytes)
    server.corruptLastRangeByte = true
    const error = await downloadAttachment({
      detail,
      fetchImpl: server.fetchImpl,
    }).catch((caught: unknown) => caught)
    expect((error as AttachmentClientError).code).toBe("hash")
    expect((error as AttachmentClientError).key).toBeUndefined()
  })

  test("a 200 instead of 206 on a ranged request is refused", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(RANGE + 4096)
    const detail = await readyFile(server, bytes)
    const fetch200: typeof fetch = async (input, init) => {
      const response = await server.fetchImpl(input, init)
      if (response.status === 206) {
        return new Response(await response.arrayBuffer(), {
          headers: { "content-type": "application/octet-stream" },
          status: 200,
        })
      }
      return response
    }
    await expect(
      downloadAttachment({ detail, fetchImpl: fetch200 }),
    ).rejects.toMatchObject({ code: "http", status: 200 })
  })

  test("an abort mid-download discards the partial bytes", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(3 * RANGE + 100)
    const detail = await readyFile(server, bytes)
    const controller = new AbortController()
    const error = await downloadAttachment({
      detail,
      fetchImpl: server.fetchImpl,
      onProgress: (done) => {
        if (done >= RANGE) controller.abort()
      },
      signal: controller.signal,
    }).catch((caught: unknown) => caught)
    expect(isAttachmentAbort(error)).toBe(true)
  })

  test("a foreign attachment is an indistinguishable 404", async () => {
    const source = new FakeAttachmentsServer("ws-1")
    const detail = await readyFile(source, patternBytes(5000))
    // A session of another workspace: the same id, no row here.
    const other = new FakeAttachmentsServer("ws-2")
    const error = await downloadAttachment({
      detail,
      fetchImpl: other.fetchImpl,
    }).catch((caught: unknown) => caught)
    expect((error as AttachmentClientError).code).toBe("http")
    expect((error as AttachmentClientError).status).toBe(404)
    expect((error as AttachmentClientError).key).toBe("errors.common.notFound")
  })
})

// --- list -------------------------------------------------------------------------

describe("listAttachments", () => {
  test("pages newest-first at 100 per page and carries canUpload", async () => {
    const server = new FakeAttachmentsServer()
    for (let i = 0; i < 250; i += 1) {
      const file = makeFile(`f${i}.bin`, patternBytes(3000 + i))
      await uploadAttachment({
        fetchImpl: server.fetchImpl,
        file,
        target: TARGET,
        workspaceId: "ws-1",
      })
    }
    const page1 = await listAttachments({
      fetchImpl: server.fetchImpl,
      target: TARGET,
    })
    expect(page1.items).toHaveLength(100)
    expect(page1.canUpload).toBe(true)
    expect(page1.nextCursor).not.toBeNull()
    const page2 = await listAttachments({
      cursor: page1.nextCursor ?? undefined,
      fetchImpl: server.fetchImpl,
      target: TARGET,
    })
    expect(page2.items).toHaveLength(100)
    const page3 = await listAttachments({
      cursor: page2.nextCursor ?? undefined,
      fetchImpl: server.fetchImpl,
      target: TARGET,
    })
    expect(page3.items).toHaveLength(50)
    expect(page3.nextCursor).toBeNull()
    // No duplicate or missing row across the pages.
    const ids = [...page1.items, ...page2.items, ...page3.items].map(
      (item) => item.id,
    )
    expect(new Set(ids).size).toBe(250)
    const sizes = page1.items.map((item) => item.byteSize)
    expect(sizes).toEqual([...sizes].sort((a, b) => b - a))
  })

  test("an explicit limit narrows the page", async () => {
    const server = new FakeAttachmentsServer()
    for (let i = 0; i < 5; i += 1) {
      await uploadAttachment({
        fetchImpl: server.fetchImpl,
        file: makeFile(`l${i}.bin`, patternBytes(1000 + i)),
        target: TARGET,
        workspaceId: "ws-1",
      })
    }
    const page = await listAttachments({
      fetchImpl: server.fetchImpl,
      limit: 50,
      target: TARGET,
    })
    expect(page.items).toHaveLength(5)
  })

  test("an idempotencyKey narrows to that exact upload", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(2500)
    const file = makeFile("only.bin", bytes)
    const upload = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file,
      target: TARGET,
      workspaceId: "ws-1",
    })
    const other = await uploadAttachment({
      fetchImpl: server.fetchImpl,
      file: makeFile("other.bin", patternBytes(2600)),
      target: TARGET,
      workspaceId: "ws-1",
    })
    const page = await listAttachments({
      fetchImpl: server.fetchImpl,
      idempotencyKey: upload.detail.idempotencyKey ?? undefined,
      target: TARGET,
    })
    expect(page.items).toHaveLength(1)
    expect(page.items[0].id).toBe(upload.detail.id)
    expect(other.detail.idempotencyKey).not.toBe(upload.detail.idempotencyKey)
  })

  test("a pending upload never appears in the list", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const controller = new AbortController()
    const pending = uploadAttachment({
      fetchImpl: server.fetchImpl,
      file: makeFile("p.bin", bytes),
      onProgress: (p) => {
        if (p.phase === "uploading" && p.fraction >= 1 / CHUNKS)
          controller.abort()
      },
      signal: controller.signal,
      target: TARGET,
      workspaceId: "ws-1",
    })
    await pending.catch(() => {})
    const page = await listAttachments({
      fetchImpl: server.fetchImpl,
      target: TARGET,
    })
    expect(page.items).toHaveLength(0)
  })
})

// --- metadata -------------------------------------------------------------------------

describe("getAttachmentDetail", () => {
  test("returns the resume map of a pending row", async () => {
    const server = new FakeAttachmentsServer()
    const bytes = patternBytes(ONE_MIB_TAIL)
    const controller = new AbortController()
    const pending = uploadAttachment({
      fetchImpl: server.fetchImpl,
      file: makeFile("m.bin", bytes),
      onProgress: (p) => {
        if (p.phase === "uploading" && p.fraction >= 3 / CHUNKS)
          controller.abort()
      },
      signal: controller.signal,
      target: TARGET,
      workspaceId: "ws-1",
    })
    await pending.catch(() => {})
    const row = [...server.rows.values()][0]
    const detail = await getAttachmentDetail({
      fetchImpl: server.fetchImpl,
      id: row.id,
    })
    expect(detail.status).toBe("uploading")
    expect(detail.receivedChunkIndexes).toEqual([0, 1, 2])
  })
})
