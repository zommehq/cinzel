import { md5 } from "@noble/hashes/legacy.js"
import { AwsClient } from "aws4fetch"
import type { S3BlobConfig } from "./config"
import {
  assertBlobCondition,
  assertBlobKey,
  type BlobCondition,
  type BlobMetadata,
  type BlobObject,
  type BlobStore,
  isStrongEtag,
} from "./types"
import { parseXml, xmlEscape, xmlField } from "./xml"

const XML_LIMIT = 1048576
const OBJECT_LIMIT = 196608
/** R2 has been recorded refusing a DeleteObjects above 128 keys. */
const DELETE_LIMIT = 100

async function boundedBody(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw new Error("BLOB_RESPONSE")
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

function metadata(sizeText: string, dateText: string): BlobMetadata {
  const size = Number(sizeText)
  const uploaded = new Date(dateText)
  if (
    !/^\d+$/.test(sizeText) ||
    !Number.isSafeInteger(size) ||
    !Number.isFinite(uploaded.getTime())
  )
    throw new Error("BLOB_RESPONSE")
  return { size, uploaded }
}

/** Path-style S3, signed in-process; never follows redirects or leaks raw errors. */
export class S3Blob implements BlobStore {
  private readonly client: AwsClient
  constructor(
    private readonly config: S3BlobConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
      service: "s3",
      retries: 0,
    })
  }
  private url(key?: string): URL {
    if (key !== undefined) assertBlobKey(key)
    return new URL(
      `${this.config.endpoint}/${encodeURIComponent(this.config.bucket)}${key === undefined ? "" : `/${key.split("/").map(encodeURIComponent).join("/")}`}`,
    )
  }
  private async request(url: URL, init: RequestInit): Promise<Response> {
    // The Cloudflare edge in front of R2 gzips text-like objects for a client
    // that accepts gzip, and then answers a weak ETag with no Content-Length.
    const headers = new Headers(init.headers)
    headers.set("Accept-Encoding", "identity")
    try {
      const signed = await this.client.sign(url.toString(), {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        aws: { allHeaders: true },
      })
      return await this.fetchImpl(signed)
    } catch {
      throw new Error("BLOB_REQUEST")
    }
  }
  private async discard(response: Response): Promise<void> {
    await response.body?.cancel().catch(() => {})
  }
  private async requireOk(response: Response): Promise<void> {
    if (!response.ok) {
      await this.discard(response)
      throw new Error("BLOB_REQUEST")
    }
  }
  async put(
    key: string,
    bytes: Uint8Array,
    condition: BlobCondition,
  ): Promise<"created" | "exists" | "replaced" | "changed"> {
    assertBlobCondition(condition)
    const { ifMatch } = condition
    // R2 evaluates the precondition atomically with the write.
    const response = await this.request(this.url(key), {
      method: "PUT",
      // Opaque bytes: R2 would otherwise keep a type it guessed (`<?xml` turns
      // into `application/xml`), which the edge then compresses.
      headers: {
        "Content-Type": "application/octet-stream",
        ...(ifMatch === undefined
          ? { "If-None-Match": "*" }
          : { "If-Match": ifMatch }),
      },
      body: new Uint8Array(bytes),
    })
    if (response.status === 412) {
      await this.discard(response)
      return ifMatch === undefined ? "exists" : "changed"
    }
    await this.requireOk(response)
    await this.discard(response)
    return ifMatch === undefined ? "created" : "replaced"
  }
  async get(key: string): Promise<BlobObject | null> {
    const response = await this.request(this.url(key), { method: "GET" })
    if (response.status === 404) {
      await this.discard(response)
      return null
    }
    await this.requireOk(response)
    const etag = response.headers.get("etag") ?? ""
    if (!isStrongEtag(etag)) {
      await this.discard(response)
      throw new Error("BLOB_RESPONSE")
    }
    try {
      return { bytes: await boundedBody(response, OBJECT_LIMIT), etag }
    } catch {
      throw new Error("BLOB_RESPONSE")
    }
  }
  async head(key: string): Promise<BlobMetadata | null> {
    const response = await this.request(this.url(key), { method: "HEAD" })
    if (response.status === 404) {
      await this.discard(response)
      return null
    }
    await this.requireOk(response)
    await this.discard(response)
    return metadata(
      response.headers.get("content-length") ?? "",
      response.headers.get("last-modified") ?? "",
    )
  }
  async deleteMany(keys: string[]): Promise<void> {
    keys.forEach(assertBlobKey)
    for (let start = 0; start < keys.length; start += DELETE_LIMIT) {
      const body = `<Delete>${keys
        .slice(start, start + DELETE_LIMIT)
        .map((key) => `<Object><Key>${xmlEscape(key)}</Key></Object>`)
        .join("")}<Quiet>true</Quiet></Delete>`
      const digest = md5(new TextEncoder().encode(body))
      const checksum = btoa(String.fromCharCode(...digest))
      const url = this.url()
      url.searchParams.set("delete", "")
      const response = await this.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/xml", "Content-MD5": checksum },
        body,
      })
      await this.requireOk(response)
      const root = await this.xml(response)
      if (
        root.name !== "DeleteResult" ||
        root.text.trim() ||
        root.children.some((node) => node.name !== "Deleted")
      )
        throw new Error("BLOB_DELETE")
    }
  }
  private async xml(response: Response) {
    try {
      return parseXml(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await boundedBody(response, XML_LIMIT),
        ),
      )
    } catch {
      throw new Error("BLOB_RESPONSE")
    }
  }
  async list(options: { prefix: string; cursor?: string }) {
    const url = this.url()
    url.searchParams.set("list-type", "2")
    url.searchParams.set("max-keys", "1000")
    url.searchParams.set("prefix", options.prefix)
    if (options.cursor !== undefined)
      url.searchParams.set("continuation-token", options.cursor)
    const response = await this.request(url, { method: "GET" })
    await this.requireOk(response)
    const root = await this.xml(response)
    if (root.name !== "ListBucketResult" || root.text.trim())
      throw new Error("BLOB_RESPONSE")
    const truncated = xmlField(root, "IsTruncated")
    if (truncated !== "true" && truncated !== "false")
      throw new Error("BLOB_RESPONSE")
    const contents = root.children.filter((node) => node.name === "Contents")
    if (contents.length > 1000) throw new Error("BLOB_RESPONSE")
    const seen = new Set<string>()
    const items = contents.map((node) => {
      const key = xmlField(node, "Key")
      try {
        assertBlobKey(key)
      } catch {
        throw new Error("BLOB_RESPONSE")
      }
      if (!key.startsWith(options.prefix) || seen.has(key) || node.text.trim())
        throw new Error("BLOB_RESPONSE")
      seen.add(key)
      return {
        key,
        ...metadata(xmlField(node, "Size"), xmlField(node, "LastModified")),
      }
    })
    const cursor =
      truncated === "true" ? xmlField(root, "NextContinuationToken") : null
    if (cursor !== null && (!cursor || cursor === options.cursor))
      throw new Error("BLOB_RESPONSE")
    return { items, cursor }
  }
}
