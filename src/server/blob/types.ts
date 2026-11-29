/** Portable subset; adapters may carry additional binding-specific fields. */
export interface BlobMetadata {
  size: number
  uploaded: Date
}

export interface BlobObject {
  bytes: Uint8Array
  /** Strong, quoted entity tag of exactly these bytes. */
  etag: string
}

/** There is no unconditional write: create only, or replace what was read. */
export type BlobCondition =
  | { ifNoneMatch: "*"; ifMatch?: never }
  | { ifMatch: string; ifNoneMatch?: never }

export interface BlobStore {
  /**
   * `ifNoneMatch` answers `created`, or `exists` leaving the object as is.
   * `ifMatch` answers `replaced` (renewing `uploaded`), or `changed` when the
   * object no longer has that entity tag.
   */
  put(
    key: string,
    bytes: Uint8Array,
    condition: BlobCondition,
  ): Promise<"created" | "exists" | "replaced" | "changed">
  get(key: string): Promise<BlobObject | null>
  head(key: string): Promise<BlobMetadata | null>
  deleteMany(keys: string[]): Promise<void>
  list(options: { prefix: string; cursor?: string }): Promise<{
    items: (BlobMetadata & { key: string })[]
    cursor: string | null
  }>
}

/** Refuse normalization, traversal and control characters before any I/O. */
export function assertBlobKey(key: string): void {
  if (
    !key ||
    key.length > 1024 ||
    Array.from(key).some(
      (char) =>
        char === "\\" || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    ) ||
    key.split("/").some((part) => part === "." || part === ".." || part === "")
  ) {
    throw new Error("BLOB_KEY")
  }
}

/** One quoted strong entity tag: never `*`, a weak tag or a list. */
export function isStrongEtag(value: string): boolean {
  return /^"[\x21\x23-\x7e]+"$/.test(value)
}

/** Refuse, before any I/O, a write that is not exactly one valid condition. */
export function assertBlobCondition(
  condition: BlobCondition | undefined,
): asserts condition is BlobCondition {
  const valid =
    condition?.ifMatch === undefined
      ? condition?.ifNoneMatch === "*"
      : condition.ifNoneMatch === undefined && isStrongEtag(condition.ifMatch)
  if (!valid) throw new Error("BLOB_REQUEST")
}
