import * as Y from "yjs"
import { COLLAB_MAX_STATE_BYTES } from "./budget"

/**
 * The raw-text codec of the collaborative artifact rooms (`artifact:<id>`).
 *
 * The artifact surface is a Markdown `textarea` plus a preview: the stored
 * text is the canonical Markdown, with no editor in between. The room
 * therefore carries the text itself in one `Y.Text` named `markdown` and
 * nothing else — no schema, no import, no normalization. Every function here
 * is identity-preserving: the projection of a state this module produced is
 * the string that seeded it, byte for byte, CRLF, tabs, astral pairs, spaces
 * and trailing blanks included. (The rich-text codec of S2 rewrites most of
 * what a Markdown textarea holds — `content.test.ts` and the S0 survey are
 * about exactly that — which is why this room does not use it.)
 *
 * Division of work with the hub, which is the only caller and owns everything
 * outside the text format:
 * - the hub authorizes the room, decides that the room uses this format,
 *   mints the generation and writes it into the `cinzel` map (the map stays
 *   the hub's; a client write to it is a refusal);
 * - this module seeds the state, projects it, validates a cached state,
 *   trials a client update on the room's shadow, and reconciles an external
 *   write over the checkpoint;
 * - the hub keeps the ceilings that are not about the text: the socket payload
 *   limit and the shadow's state-size estimate against
 *   `COLLAB_MAX_STATE_BYTES`; and it owns the refusal backoff, the close
 *   codes, the checkpoint commands and the fallback to the normal editor
 *   (base plus `CONFLICT`).
 *
 * Complexity, because this runs on every keystroke of a document that may
 * hold the full {@link RAW_TEXT_MAX_CHARS}:
 * - seeding and cache validation are O(document) and run once per open;
 * - the update trial is O(update structs + inserted characters): the payload
 *   is decoded once, trial-applied once, and the guards read the
 *   transaction's own added items, the `Y.Text.length` counter Yjs maintains
 *   per item and the size of the text's attribute map. Nothing here projects
 *   or encodes the document, so a keystroke never costs the document's size;
 * - the projection is O(document) and belongs to the checkpoint, a per-idle
 *   cost (the hub already pays an O(document) encode for the cached state);
 * - the external merge starts from the region between the common prefix and
 *   the common suffix (O(old + new)). A bounded Myers pass then splits that
 *   region into the several replaces an external write with separate chunks
 *   really made, so an untouched paragraph between two edits keeps its
 *   characters — and with them the anchors of the local work. The refinement
 *   is bounded by the edit and work budgets below, not by the region's width:
 *   a small number of edits across a body-wide untouched run still refines.
 *   When the budgets are what stopped it, the plan is coarse (one delete plus
 *   one insert over the whole region), and only two consumers decide what to
 *   do: the in-place reconciliation applies it as always, and the checkpoint
 *   merge applies it only while the room still matches the checkpoint — with
 *   live local work a coarse range would move it, so the merge refuses
 *   instead, writing nothing.
 *
 * What still needs a measurement on live traffic rather than a test here: the
 * state-size growth of a text cut into many small items (the hub's estimate
 * and `COLLAB_MAX_STATE_BYTES` are the guard, and they are format
 * independent), and the wall time of one checkpoint projection at the
 * character ceiling on the hub's Node runtime.
 */

/** The one shared type a raw-text room admits for its text. */
export const RAW_TEXT_ROOT = "markdown"
/** The hub's server-owned metadata map (the same root S2 uses). */
export const RAW_TEXT_METADATA_ROOT = "cinzel"

/**
 * The canonical ceiling of an artifact body: the same number the domain
 * command enforces (`artifactBodyMax` in `src/server/commands/artifact.ts`)
 * and the render ceiling `MARKDOWN_EXPANDED_MAX_LENGTH` gives Markdown
 * fields. A collaborative room may not hold more than the domain can store,
 * so the codec refuses at the same number instead of letting the checkpoint
 * fail. It counts UTF-16 code units — JavaScript's `string.length` — exactly
 * like the domain's check, so the two cannot disagree about a text that holds
 * astral characters.
 */
export const RAW_TEXT_MAX_CHARS = 200_000

/** The refusals this codec answers, in the order the guards run. */
export type RawTextRefusal =
  | "metadata"
  | "root"
  | "pending"
  | "invalid"
  | "tooLong"

/**
 * A seed refusal. Both reasons send the document to the normal editor (base
 * plus `CONFLICT`), which may hold anything the domain admits, and neither
 * writes anything: opening a room never changes the canonical Markdown, so a
 * legacy text that this format cannot hold unchanged is simply left alone.
 */
export type RawTextSeed =
  | { ok: true; update: Uint8Array }
  | { ok: false; reason: "unrepresentable" | "tooLong" }

export interface RawTextVerdict {
  allowed: boolean
  reason?: RawTextRefusal
  /**
   * On the allow path, the length of the text the update leaves, so the hub
   * can meter the room without projecting it.
   */
  projectedChars?: number
}

export interface RawTextStateVerdict {
  ok: boolean
  reason?: RawTextRefusal
}

// The origin marks the shadow's trial applies. A refusal is answered by
// rebuilding the shadow from the live state — S2's rule, and the hub's for
// this format too — never by undoing the trial.
const RAW_TEXT_TRIAL_ORIGIN = "cinzel-raw-text-trial"

/**
 * Whether the string survives Yjs's wire format unchanged. A `Y.Text` is
 * written as UTF-8 and the encoder replaces an unpaired surrogate with
 * U+FFFD, so a text holding one would come back different from the cache and
 * from every client. C0 controls, CRLF, tabs, DEL and astral pairs are
 * representable and are kept exactly as they are.
 */
function wellFormedText(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

/**
 * The attributes a hostile update grew the text root with. A `Y.Text` keeps
 * map-style keys (a client that treats the root as a `Y.Map`, or formats with
 * an attribute name) in its own `_map`; the raw format has none, so a
 * non-zero count is content the projection would silently drop.
 */
function textAttributeCount(text: Y.Text): number {
  return (text as unknown as { _map: Map<string, unknown> })._map.size
}

/**
 * The `markdown` root of a document, or `undefined` when it holds no text yet
 * (a state with an empty body carries no item and names no root). Anything
 * other than a plain `Y.Text` — a map, an array, an element, a text carrying
 * attributes — is not this format and throws, rather than projecting a string
 * that silently drops what the state holds.
 *
 * The class of a shared root is the document's, not the update's: yjs decodes
 * a root the document never created as a bare `AbstractType` with no
 * projection at all. Every document this module reads went through
 * {@link prepareRawTextRoom} first, which is what the hub does on load and
 * what the functions here do with the documents they open.
 */
function rawTextRootOf(document: Y.Doc): Y.Text | undefined {
  const root = document.share.get(RAW_TEXT_ROOT)
  if (root === undefined) return undefined
  if (!(root instanceof Y.Text))
    throw new RangeError("cinzel.rawText.unsupportedRoot")
  if (textAttributeCount(root) !== 0)
    throw new RangeError("cinzel.rawText.textAttributes")
  return root
}

/**
 * A `Y.Text` read as raw text: every run must be a string with no format. An
 * embed (its `insert` is an object) and a format (`attributes`) are refused
 * instead of dropped — dropping one would lose bytes of the document with no
 * error, which is what this format exists to avoid. Strict in the same way as
 * `textJson` on the rich-text path.
 */
function projectRawText(text: Y.Text): string {
  const chunks = text.toDelta() as Array<{
    insert: unknown
    attributes?: unknown
  }>
  const parts: string[] = []
  for (const chunk of chunks) {
    if (typeof chunk.insert !== "string")
      throw new RangeError("cinzel.rawText.embed")
    if (chunk.attributes !== undefined)
      throw new RangeError("cinzel.rawText.format")
    parts.push(chunk.insert)
  }
  return parts.join("")
}

/**
 * The document's Markdown, exactly as the room holds it. This is the
 * checkpoint's read: O(document), paid once per store, never per update. It
 * throws when the document is not a raw-text document; the hub validates
 * before it projects (on open and on every update), so an honest room never
 * gets here broken.
 */
export function rawTextOf(document: Y.Doc): string {
  const root = rawTextRootOf(document)
  return root === undefined ? "" : projectRawText(root)
}

/**
 * Create the shared types of a raw-text room on a document: the `Y.Text` that
 * holds the body and the `cinzel` map the hub writes its generation into. It
 * answers the text root and is idempotent. A seed or a cached state applied to
 * a document that never went through this leaves `markdown` as a bare
 * `AbstractType`, which no projection here reads — the same rule S2's
 * `collabShadow` follows when it creates `default` before applying a state.
 */
export function prepareRawTextRoom(document: Y.Doc): Y.Text {
  document.getMap(RAW_TEXT_METADATA_ROOT)
  return document.getText(RAW_TEXT_ROOT)
}

/** The same projection over an encoded state (a cached row, a checkpoint). */
export function rawTextStateToMarkdown(state: Uint8Array): string {
  const candidate = new Y.Doc()
  try {
    prepareRawTextRoom(candidate)
    Y.applyUpdate(candidate, state)
    return rawTextOf(candidate)
  } finally {
    candidate.destroy()
  }
}

/**
 * Whether one decoded struct carries a key named `__proto__` (a map key, an
 * item's `parentSub`, or a text format's key): yjs builds a plain object for
 * the attributes a projection reads, so such a key sets that object's
 * prototype instead of adding a property. Same scan S2 runs, same reason.
 */
function structHasProtoKey(struct: Y.Item | Y.GC): boolean {
  let key: unknown
  if (struct instanceof Y.Item) {
    key = struct.parentSub
    if (key === undefined || key === null) {
      const content = struct.content as { key?: unknown } | null
      if (content != null && typeof content === "object" && "key" in content)
        key = content.key
    }
  } else if (struct instanceof Y.ContentFormat) key = struct.key
  return key === "__proto__"
}

/**
 * The shape of a whole state, read into a throwaway document: the two roots
 * this format admits and nothing else, no missing history, no attribute on
 * the text, and a projection that exists (an embed or a format throws). The
 * caller has already read the metadata and the size, and owns the document.
 */
function rawTextStateShape(candidate: Y.Doc): string {
  if (
    ![...candidate.share.keys()].every(
      (root) => root === RAW_TEXT_ROOT || root === RAW_TEXT_METADATA_ROOT,
    )
  )
    throw new RangeError("cinzel.rawText.unsupportedRoot")
  if (candidate.store.pendingStructs || candidate.store.pendingDs)
    throw new RangeError("cinzel.rawText.pending")
  const text = prepareRawTextRoom(candidate)
  if (textAttributeCount(text) !== 0)
    throw new RangeError("cinzel.rawText.textAttributes")
  return projectRawText(text)
}

/**
 * The server-generated seed state of a raw-text room: one `Y.Text` named
 * `markdown` holding the domain's Markdown exactly. The hub applies it, writes
 * its own `cinzel`/generation map over it, and keeps the encoded state as the
 * checkpoint — the same shape S2's `markdownToCollabState` hands over, with
 * the map staying the hub's.
 *
 * The seed checks itself before it is handed out: the state is decoded into a
 * throwaway document and its projection must be the input string with `===`.
 * That is this format's version of the check the hub runs before opening a
 * rich-text room ("o hub confere cada texto ao abrir"), with the difference
 * that a legacy text here is never rewritten: a text that would come back
 * changed (an unpaired surrogate is the case — the UTF-8 wire format turns it
 * into U+FFFD) is answered `unrepresentable` and the document stays in the
 * normal editor, unwritten.
 */
export function markdownToRawTextState(markdown: string): RawTextSeed {
  if (markdown.length > RAW_TEXT_MAX_CHARS)
    return { ok: false, reason: "tooLong" }
  if (!wellFormedText(markdown)) return { ok: false, reason: "unrepresentable" }
  const document = new Y.Doc()
  try {
    const text = prepareRawTextRoom(document)
    if (markdown.length > 0) text.insert(0, markdown)
    const update = Y.encodeStateAsUpdate(document)
    if (update.byteLength > COLLAB_MAX_STATE_BYTES)
      return { ok: false, reason: "tooLong" }
    const candidate = new Y.Doc()
    try {
      prepareRawTextRoom(candidate)
      Y.applyUpdate(candidate, update)
      if (rawTextStateShape(candidate) !== markdown)
        return { ok: false, reason: "unrepresentable" }
    } catch {
      return { ok: false, reason: "unrepresentable" }
    } finally {
      candidate.destroy()
    }
    return { ok: true, update }
  } finally {
    document.destroy()
  }
}

/**
 * The room's persistent trial document, seeded from the live document and kept
 * equal to it (the hub mirrors every accepted client update and every
 * server-origin update into it, as it does for S2). `gc: true` is explicit
 * because the memory contract relies on it: a refused payload must not keep
 * its bytes, and nothing (no undo manager) retains deleted items.
 */
export function rawTextShadow(live: Y.Doc): Y.Doc {
  const shadow = new Y.Doc({ gc: true })
  prepareRawTextRoom(shadow)
  Y.applyUpdate(shadow, Y.encodeStateAsUpdate(live))
  return shadow
}

/**
 * Validate one client update on the room's shadow, in O(update) work, with no
 * projection and no re-encode of the document. The hub's contract is the one
 * S2 already has: trial here, apply to the live document only when allowed,
 * and on a refusal rebuild the shadow from the live state and keep the writer
 * out of the room for the backoff window. The trial never touches the live
 * document, so every refusal below is answered before the room can see it.
 *
 * Guards, in order:
 * - `invalid`: the payload does not decode, or names a `__proto__` key;
 * - `metadata`: the update touched the hub's `cinzel` map at all, the
 *   generation write included, even one writing back the value it holds;
 * - `root`: the update opened a shared type other than `markdown`/`cinzel`;
 * - `pending`: the update resolves against history the room does not have;
 * - `invalid`: anything other than plain text went into `markdown` — an
 *   embed, a format, a nested shared type, an attribute (which is also how a
 *   client that treats the root as a map shows up) — or an inserted string the
 *   wire format cannot carry back unchanged;
 * - `tooLong`: the text the update produced is over {@link RAW_TEXT_MAX_CHARS}.
 *
 * A no-op update (empty, or already integrated) is allowed with no further
 * check: the state it leaves is the state that was already validated.
 */
export function inspectRawTextShadowUpdate(
  shadow: Y.Doc,
  update: Uint8Array,
): RawTextVerdict {
  const text = prepareRawTextRoom(shadow)
  const metadata = shadow.getMap(RAW_TEXT_METADATA_ROOT)
  const metadataSizeBefore = metadata.size
  const generationBefore = metadata.get("generation")
  try {
    for (const struct of Y.decodeUpdate(update).structs)
      if (structHasProtoKey(struct))
        return { allowed: false, reason: "invalid" }
  } catch {
    // A payload that does not decode cannot be applied, and that includes the
    // empty payload yjs itself cannot read: the trial is refused before it
    // runs, so the shadow keeps the live state.
    return { allowed: false, reason: "invalid" }
  }
  let metadataTouched = false
  let textTouched = false
  let foreignTouched = false
  let attributesTouched = false
  let nonTextContent = false
  let hostileInsert: string | undefined
  const onAfterTransaction = (transaction: Y.Transaction): void => {
    if (transaction.origin !== RAW_TEXT_TRIAL_ORIGIN) return
    for (const type of transaction.changed.keys()) {
      const changedType = type as unknown as Y.AbstractType<unknown>
      if (changedType === metadata) {
        // The map is the hub's. Any client write is a refusal, including one
        // that writes the generation back with the value it already holds.
        metadataTouched = true
        continue
      }
      if (changedType !== text) {
        foreignTouched = true
        continue
      }
      textTouched = true
      const event = new Y.YEvent(
        changedType as unknown as Y.AbstractType<Y.XmlElement>,
        transaction,
      )
      // A map-style key on the text root is content the projection does not
      // read, so it is not this format.
      if (event.keys.size > 0) attributesTouched = true
      for (const item of event.changes.added) {
        if (item.content instanceof Y.ContentString) {
          // yjs stores an inserted string as an array split per code point, so
          // a surrogate pair arrives as two entries; the text one struct
          // carries is the concatenation, and that is what the wire format has
          // to return unchanged.
          const inserted = item.content
            .getContent()
            .filter((value): value is string => typeof value === "string")
            .join("")
          if (inserted !== "" && hostileInsert === undefined)
            hostileInsert = wellFormedText(inserted) ? undefined : inserted
        } else {
          // An embed, a format, a nested shared type: anything but the plain
          // string runs this format is made of.
          nonTextContent = true
        }
      }
    }
  }
  shadow.on("afterTransaction", onAfterTransaction)
  try {
    try {
      Y.applyUpdate(shadow, update, RAW_TEXT_TRIAL_ORIGIN)
    } catch {
      return { allowed: false, reason: "invalid" }
    }
    if (
      metadataTouched ||
      metadata.size !== metadataSizeBefore ||
      metadata.get("generation") !== generationBefore
    )
      return { allowed: false, reason: "metadata" }
    if (
      foreignTouched ||
      [...shadow.share.keys()].some(
        (root) => root !== RAW_TEXT_ROOT && root !== RAW_TEXT_METADATA_ROOT,
      )
    )
      return { allowed: false, reason: "root" }
    if (shadow.store.pendingStructs || shadow.store.pendingDs)
      return { allowed: false, reason: "pending" }
    if (
      attributesTouched ||
      nonTextContent ||
      hostileInsert !== undefined ||
      textAttributeCount(text) !== 0
    )
      return { allowed: false, reason: "invalid" }
    if (!textTouched) return { allowed: true, projectedChars: text.length }
    if (text.length > RAW_TEXT_MAX_CHARS)
      return { allowed: false, reason: "tooLong" }
    return { allowed: true, projectedChars: text.length }
  } finally {
    shadow.off("afterTransaction", onAfterTransaction)
  }
}

/**
 * Whether a cached state may be a room's live state. The cache is admitted
 * whole, so it passes the rules an update passes: the size ceiling, the
 * `__proto__` key, the two roots and their types, no missing history, the
 * hub's metadata map holding exactly the generation this room holds, no
 * attribute or embed or format on the text, and the canonical length. A state
 * that decodes but fails any of these is not lost data: the hub reseeds from
 * the canonical Markdown, which is the source of truth, so a refusal here
 * costs one load and keeps every byte.
 *
 * `tooLong` covers both ceilings (the serialized state and the text), which
 * the hub logs apart from the shape refusals; the shape of a state it cannot
 * read at all is `invalid`.
 */
export function validRawTextCache(
  state: Uint8Array,
  generation: string,
): RawTextStateVerdict {
  if (state.byteLength > COLLAB_MAX_STATE_BYTES)
    return { ok: false, reason: "tooLong" }
  const candidate = new Y.Doc()
  try {
    // The scan decodes the state, so a truncated or otherwise malformed
    // payload throws here and is answered like any other refusal.
    for (const struct of Y.decodeUpdate(state).structs)
      if (structHasProtoKey(struct)) return { ok: false, reason: "invalid" }
    prepareRawTextRoom(candidate)
    Y.applyUpdate(candidate, state)
    if (
      ![...candidate.share.keys()].every(
        (root) => root === RAW_TEXT_ROOT || root === RAW_TEXT_METADATA_ROOT,
      )
    )
      return { ok: false, reason: "root" }
    // The structural reads come before the metadata read: a state the hub
    // cannot lay down at all is the worse answer, and a state whose map entry
    // is itself missing history reads as pending, not as a wrong generation.
    if (candidate.store.pendingStructs || candidate.store.pendingDs)
      return { ok: false, reason: "pending" }
    const metadata = candidate.getMap(RAW_TEXT_METADATA_ROOT)
    if (metadata.size !== 1 || metadata.get("generation") !== generation)
      return { ok: false, reason: "metadata" }
    const text = prepareRawTextRoom(candidate)
    if (textAttributeCount(text) !== 0) return { ok: false, reason: "invalid" }
    const projected = projectRawText(text)
    if (projected.length > RAW_TEXT_MAX_CHARS)
      return { ok: false, reason: "tooLong" }
    return { ok: true }
  } catch {
    return { ok: false, reason: "invalid" }
  } finally {
    candidate.destroy()
  }
}

/**
 * One replace: the region between the common prefix and the common suffix.
 * `null` means the strings are equal, which is the answer that keeps a
 * repeated external write from touching the document at all.
 */
interface RawTextPatch {
  readonly start: number
  readonly remove: number
  readonly insert: string
}

/** Whether the code unit at `index` is the high (leading) half of a pair. */
function isHighSurrogate(value: string, index: number): boolean {
  const code = value.charCodeAt(index)
  return code >= 0xd800 && code <= 0xdbff
}

/** Whether the code unit at `index` is the low (trailing) half of a pair. */
function isLowSurrogate(value: string, index: number): boolean {
  const code = value.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * The smallest replace turning `from` into `to`: a common prefix, a common
 * suffix, and the difference between them, which is what a client typed. Both
 * texts have to be well-formed (the caller checks), and the boundaries the
 * trim answers land between code points.
 *
 * The trim compares code units, so on its own it can stop inside a pair: a
 * prefix ending with the high half or a suffix starting with the low half
 * leaves a lone surrogate in a piece the wire format then answers with
 * U+FFFD, and the room would hold a body different from the one the command
 * stores (`antes \u{1f600} depois` turning into `antes \ufffd\ufffd depois`).
 * One step back on the prefix and one forward on the suffix is enough, and
 * each step moves across a character both texts share, so the delta still
 * turns `from` into `to` exactly and stays linear.
 */
function rawTextPatch(from: string, to: string): RawTextPatch | null {
  if (from === to) return null
  const shared = Math.min(from.length, to.length)
  let start = 0
  while (start < shared && from[start] === to[start]) start++
  let endFrom = from.length
  let endTo = to.length
  while (
    endFrom > start &&
    endTo > start &&
    from[endFrom - 1] === to[endTo - 1]
  ) {
    endFrom--
    endTo--
  }
  if (start > 0 && (isLowSurrogate(from, start) || isLowSurrogate(to, start)))
    start--
  if (
    (endFrom < from.length && isHighSurrogate(from, endFrom - 1)) ||
    (endTo < to.length && isHighSurrogate(to, endTo - 1))
  ) {
    endFrom++
    endTo++
  }
  return { start, remove: endFrom - start, insert: to.slice(start, endTo) }
}

/**
 * The budgets of the {@link myersPatches} refinement. The diff runs on the
 * region the prefix/suffix trim already minimized, so the common external
 * write finishes far under them; a write that does not is answered by the
 * single replace the trim already produced, which is exact and costs no search
 * at all. Refining is an optimization for the anchors, never a condition for
 * the merge to be valid.
 *
 * The diff input needs no width bound of its own: both sides of the region
 * are bodies the caller has already capped at {@link RAW_TEXT_MAX_CHARS} (the
 * room's text passes the seed/update/cache ceilings, the external text passes
 * {@link rawTextWritable}), and the work itself is bounded below — a small
 * number of edits across an untouched run as wide as the whole document is
 * exactly the case the anchors need, and it costs rounds, not the region's
 * width. What stopped a refinement is what the caller gets to know about: a
 * coarse plan cannot be applied over live local work (see
 * {@link mergeRawTextMarkdown}).
 *
 * - Myers costs O((n + m) · D) time (each round re-walks the matching runs)
 *   and stores one vector per round, so the edit count and a work-step count
 *   bound both. A step counts one diagonal visited or one character matched.
 */
const RAW_TEXT_DIFF_MAX_EDITS = 1_024
const RAW_TEXT_DIFF_MAX_STEPS = 16_000_000

/**
 * The minimal replace plan turning `aText` into `bText`, over code points
 * (which keeps every patch boundary between code points, the same guarantee
 * the trim's surrogate fixup gives the single patch), as UTF-16 offsets into
 * `aText`. `null` means the budgets were exceeded and the caller must fall
 * back. Adjacent changes group into one replace; boundaries between the
 * changes are exactly the runs both texts share.
 */
function myersPatches(aText: string, bText: string): RawTextPatch[] | null {
  const a = Array.from(aText)
  const b = Array.from(bText)
  const n = a.length
  const m = b.length
  const max = Math.min(RAW_TEXT_DIFF_MAX_EDITS, n + m)
  const offset = max
  const v = new Int32Array(2 * max + 1)
  v[offset + 1] = 0
  // trace[d] holds v as of before round d, the whole vector (a per-round
  // window would clamp when the region is smaller than the budget and shift
  // the indices); within a round, diagonal k is at index k + offset.
  const trace: Array<Int32Array> = []
  let steps = 0
  let found = false
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]))
        x = v[offset + k + 1]
      else x = v[offset + k - 1] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
        if (++steps > RAW_TEXT_DIFF_MAX_STEPS) return null
      }
      if (++steps > RAW_TEXT_DIFF_MAX_STEPS) return null
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
    if (found) break
  }
  if (!found) return null
  // Backtrack through the stored vectors, from the end of both texts. Ops
  // come out document-reversed; the grouping below wants them forward.
  type Op = { keep: boolean; delAt: number; insChar: string }
  const ops: Op[] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const lv = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && lv[k + offset - 1] < lv[k + offset + 1]))
      prevK = k + 1
    else prevK = k - 1
    const prevX = lv[prevK + offset]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push({ keep: true, delAt: -1, insChar: "" })
      x--
      y--
    }
    if (d > 0) {
      if (x === prevX) ops.push({ keep: false, delAt: -1, insChar: b[prevY] })
      else ops.push({ keep: false, delAt: prevX, insChar: "" })
    }
    x = prevX
    y = prevY
  }
  ops.reverse()
  // Code point index → UTF-16 offset, so the patch speaks the units the
  // document counts.
  const unit = new Uint32Array(n + 1)
  for (let i = 0; i < n; i++) unit[i + 1] = unit[i] + a[i].length
  const patches: RawTextPatch[] = []
  let blockStart = -1
  let blockEnd = 0
  let cursor = 0
  let inserted: string[] = []
  const flush = (at: number): void => {
    if (blockStart < 0 && inserted.length === 0) return
    const start = blockStart < 0 ? at : blockStart
    patches.push({
      start: unit[start],
      // A block without a delete is a pure insertion: it removes nothing.
      // Reading blockEnd there would subtract the zero it resets to from the
      // cursor's offset and hand the applier a negative remove, which skews
      // every later shift and lands the following inserts in the wrong place.
      remove: blockStart < 0 ? 0 : unit[blockEnd] - unit[start],
      insert: inserted.join(""),
    })
    blockStart = -1
    blockEnd = 0
    inserted = []
  }
  for (const op of ops) {
    if (op.keep) {
      flush(cursor)
      cursor++
    } else if (op.delAt >= 0) {
      if (blockStart < 0) blockStart = op.delAt
      blockEnd = op.delAt + 1
      cursor = op.delAt + 1
    } else {
      inserted.push(op.insChar)
    }
  }
  flush(cursor)
  return patches
}

/**
 * A patch plan and whether it is coarse: the single trimmed replace, with
 * `coarse` set when that replace covers a region the refinement would have
 * split had its budgets allowed it. A coarse plan is still exact on the text
 * it transforms, but it deletes and reinserts everything between the first
 * and the last changed character, so applying it over a document with live
 * local work moves that work — the caller that can see such work (the
 * checkpoint merge) uses the flag to refuse instead.
 */
interface RawTextPatchPlan {
  readonly patches: RawTextPatch[] | null
  readonly coarse: boolean
}

/**
 * The plan that turns the room's text into the external one: several replaces
 * when the region between the first and the last changed character holds runs
 * the external write left alone and the refinement budgets allow the search,
 * the single trimmed replace otherwise. Every plan transforms the text
 * exactly; the budgets decide the granularity, never the result.
 */
function rawTextPatchPlan(from: string, to: string): RawTextPatchPlan {
  const single = rawTextPatch(from, to)
  if (single === null) return { patches: null, coarse: false }
  if (single.remove > 0 && single.insert.length > 0) {
    const refined = myersPatches(
      from.slice(single.start, single.start + single.remove),
      single.insert,
    )
    if (refined !== null)
      return {
        patches: refined.map((patch) => ({
          ...patch,
          start: patch.start + single.start,
        })),
        coarse: false,
      }
    return { patches: [single], coarse: true }
  }
  return { patches: [single], coarse: false }
}

/**
 * Apply a patch plan to the room's text in a single transaction, so clients
 * see the write as one step. Each patch's start is in the coordinates the
 * plan was computed on, so the plan's own shifts are carried forward. The
 * text root is created here when the document was empty (an empty body holds
 * no item, so it names no root).
 */
function applyRawTextPatches(
  document: Y.Doc,
  patches: RawTextPatch[],
  origin: unknown,
): void {
  document.transact(() => {
    const text = document.getText(RAW_TEXT_ROOT)
    let shift = 0
    for (const patch of patches) {
      const at = patch.start + shift
      if (patch.remove > 0) text.delete(at, patch.remove)
      if (patch.insert.length > 0) text.insert(at, patch.insert)
      shift += patch.insert.length - patch.remove
    }
  }, origin)
}

/** Whether an external text may be written into a collaborative room. */
function rawTextWritable(markdown: string): boolean {
  return markdown.length <= RAW_TEXT_MAX_CHARS && wellFormedText(markdown)
}

/**
 * Write an external Markdown (an MCP write with a valid base) into the live
 * room, keeping the document's lineage: the delta between what the room holds
 * and the new text is applied in place, so the other replicas merge it against
 * their own history instead of receiving a replacement document. `false` means
 * the text does not belong in a collaborative room (over the ceiling, or not
 * representable unchanged) and the hub closes the room; nothing was written.
 */
export function reconcileRawTextMarkdown(
  document: Y.Doc,
  markdown: string,
  origin: unknown,
): boolean {
  if (!rawTextWritable(markdown)) return false
  let current: string
  try {
    current = rawTextOf(document)
  } catch {
    return false
  }
  // The delta is cut at code-point boundaries, which is only safe while the
  // text the room holds is well-formed. It always is (the seed and every
  // accepted update are checked); if it somehow is not, the room is not in a
  // state to take an external write and the hub falls back to the editor.
  if (!wellFormedText(current)) return false
  // The room's text is the base of this write, so a coarse plan displaces
  // nothing the room does not already hold: whatever the budgets decided, the
  // replace is applied.
  const plan = rawTextPatchPlan(current, markdown)
  if (plan.patches) applyRawTextPatches(document, plan.patches, origin)
  return true
}

/**
 * Reconcile an external write against the room's checkpoint while the live
 * document keeps editing. The raw-text twin of `mergeCollabMarkdown`, with the
 * same three states: the checkpoint is the old text, `markdown` is the
 * external one, the live document holds the local work.
 *
 * The external delta is computed over the checkpoint in a throwaway document
 * and only that delta reaches the live document, so local work survives and a
 * second external write cannot replay the first write's delta onto the old
 * state and duplicate the text. The returned state is the reconciled
 * checkpoint, which the hub keeps as the base of the next external write.
 * `false` means the write was refused and nothing was written anywhere: the
 * external text is not fit for a collaborative room, or the refinement of its
 * region ran out of budgets while the room's text already differed from the
 * checkpoint — a coarse whole-region replace over that live work would move
 * it, and moving local edits silently is worse than not applying the write.
 * The hub's existing refusal path is the complete handling: the canonical
 * Markdown is already the external text, the room keeps its bytes and its
 * current checkpoint, and the document falls back to the normal editor (base
 * plus `CONFLICT`), where the local work is still visible and the human
 * decides. A repeated call with the same inputs repeats the refusal with no
 * accumulated effect.
 */
export function mergeRawTextMarkdown(
  document: Y.Doc,
  checkpointState: Uint8Array,
  markdown: string,
  origin: unknown,
): Uint8Array | false {
  if (!rawTextWritable(markdown)) return false
  const baseline = new Y.Doc()
  try {
    prepareRawTextRoom(baseline)
    Y.applyUpdate(baseline, checkpointState)
    // The checkpoint is a state this module produced; a state that names
    // anything else is not this room's, and merging it would write into a
    // document the projection cannot read.
    if (
      [...baseline.share.keys()].some(
        (root) => root !== RAW_TEXT_ROOT && root !== RAW_TEXT_METADATA_ROOT,
      )
    )
      return false
    const current = rawTextOf(baseline)
    // Same precondition as the in-place path: the trim needs well-formed text
    // on both sides to keep every code point whole.
    if (!wellFormedText(current)) return false
    const plan = rawTextPatchPlan(current, markdown)
    // A coarse plan (the refinement's budgets stopped the search, so the
    // region between the first and the last changed character is one replace)
    // is only safe while the room still holds the checkpoint's bytes: with
    // live local work that range deletes and reinserts around the work and
    // moves it. Refuse before anything is applied — the room, the checkpoint
    // the caller holds, and every replica keep their bytes.
    if (plan.coarse && rawTextOf(document) !== current) return false
    // The vector is read before the patches, so the update handed to the live
    // document is exactly the external delta.
    const vector = Y.encodeStateVector(baseline)
    if (plan.patches) applyRawTextPatches(baseline, plan.patches, origin)
    Y.applyUpdate(document, Y.encodeStateAsUpdate(baseline, vector), origin)
    return Y.encodeStateAsUpdate(baseline)
  } catch {
    return false
  } finally {
    baseline.destroy()
  }
}
