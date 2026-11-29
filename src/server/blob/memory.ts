import { md5 } from "@noble/hashes/legacy.js"
import {
  assertBlobCondition,
  assertBlobKey,
  type BlobCondition,
  type BlobMetadata,
  type BlobObject,
  type BlobStore,
} from "./types"

/** Like R2 for a single-part object: the quoted MD5 of the content. */
function etagOf(bytes: Uint8Array): string {
  const hex = Array.from(md5(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  )
  return `"${hex.join("")}"`
}

export class MemoryBlob implements BlobStore {
  private readonly objects = new Map<
    string,
    { bytes: Uint8Array; uploaded: Date }
  >()
  constructor(
    private readonly options: { now?: () => Date; pageSize?: number } = {},
  ) {
    if (
      options.pageSize !== undefined &&
      (!Number.isSafeInteger(options.pageSize) ||
        options.pageSize < 1 ||
        options.pageSize > 1000)
    )
      throw new Error("BLOB_CONFIG")
  }
  async put(
    key: string,
    bytes: Uint8Array,
    condition: BlobCondition,
  ): Promise<"created" | "exists" | "replaced" | "changed"> {
    assertBlobKey(key)
    assertBlobCondition(condition)
    const current = this.objects.get(key)
    if (condition.ifMatch !== undefined) {
      if (!current || etagOf(current.bytes) !== condition.ifMatch)
        return "changed"
    } else if (current) return "exists"
    this.objects.set(key, {
      bytes: new Uint8Array(bytes),
      uploaded: new Date(this.options.now?.() ?? Date.now()),
    })
    return current ? "replaced" : "created"
  }
  async get(key: string): Promise<BlobObject | null> {
    assertBlobKey(key)
    const bytes = this.objects.get(key)?.bytes
    return bytes ? { bytes: new Uint8Array(bytes), etag: etagOf(bytes) } : null
  }
  async head(key: string): Promise<BlobMetadata | null> {
    assertBlobKey(key)
    const object = this.objects.get(key)
    return object
      ? { size: object.bytes.length, uploaded: new Date(object.uploaded) }
      : null
  }
  async deleteMany(keys: string[]): Promise<void> {
    keys.forEach(assertBlobKey)
    for (const key of keys) this.objects.delete(key)
  }
  async list(options: { prefix: string; cursor?: string }) {
    const keys = [...this.objects.keys()]
      .sort()
      .filter(
        (key) =>
          key.startsWith(options.prefix) &&
          (options.cursor === undefined || key > options.cursor),
      )
    const page = keys.slice(0, this.options.pageSize ?? 1000)
    const items = page.map((key) => {
      const object = this.objects.get(key)
      if (!object) throw new Error("BLOB_RESPONSE")
      return {
        key,
        size: object.bytes.length,
        uploaded: new Date(object.uploaded),
      }
    })
    return {
      items,
      cursor: keys.length > page.length ? (page.at(-1) ?? null) : null,
    }
  }
}
