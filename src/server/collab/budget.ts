import * as Y from "yjs"
import {
  type CollabMentionAttrChange,
  type CollabStructuralEvent,
  collabMentionDelta,
  collabStateIsValid,
  collabTrialIsValid,
  mentionIdsBeforeTransaction,
  mentionIdsInItem,
} from "./content"

const DEFAULT_COLLAB_MAX_STATE_BYTES = 1024 * 1024
const configuredMaxStateBytes = Number(process.env.COLLAB_MAX_STATE_BYTES)

// Tests and local e2e may lower the ceiling, but an environment value can
// never make the hub accept a state larger than its protocol default.
export const COLLAB_MAX_STATE_BYTES =
  Number.isSafeInteger(configuredMaxStateBytes) && configuredMaxStateBytes > 0
    ? Math.min(configuredMaxStateBytes, DEFAULT_COLLAB_MAX_STATE_BYTES)
    : DEFAULT_COLLAB_MAX_STATE_BYTES

export interface ShadowVerdict {
  allowed: boolean
  reason?: "metadata" | "root" | "pending" | "invalid"
  /**
   * On the allow path, the net change in the live mention counts produced
   * by this update (per user id, one entry per occurrence), computed from
   * the nodes the trial touched: the added and deleted subtrees plus the
   * `id` transitions of the mentions that survive. The hub applies it to
   * the room's counts without scanning the document.
   */
  mentions?: Map<string, number>
}

// The trial origin marks the shadow's trial applies. It matters only for
// observability: a refusal restores the shadow by rebuilding it from the
// live state, never by undoing the trial (an undo of a deep structural trial
// does not reliably restore a valid state).
const SHADOW_TRIAL_ORIGIN = "cinzel-shadow-trial"

/**
 * The room's persistent trial document: seeded once from the live document,
 * it stays equal to it while every accepted client update and every
 * server-origin update is applied to both. `gc: true` is explicit because
 * the memory contract relies on it: a refused or deleted payload must not
 * keep its bytes, and nothing (no undo manager) retains deleted items.
 */
export function collabShadow(live: Y.Doc): Y.Doc {
  const shadow = new Y.Doc({ gc: true })
  shadow.getXmlFragment("default")
  shadow.getMap("cinzel")
  Y.applyUpdate(shadow, Y.encodeStateAsUpdate(live))
  return shadow
}

const elementItem = (element: unknown): Y.Item | undefined =>
  (element as { _item?: Y.Item } | null)?._item

/**
 * Whether the update carries a key named "__proto__" (an element attribute
 * Item whose parentSub names the key, or a text format as an Item whose
 * content is a format struct with the key — y-xml's ContentFormat is
 * bundled into yjs and is not the exported class, so it is matched by
 * shape). Such a key sets the prototype of the object Yjs builds for
 * `getAttributes` (element attributes) and `toDelta` (text formats)
 * instead of creating an own property, so the attribute table never meets
 * it, while the projection and the client read inherited ones. Scanned in
 * O(update structs), before any trial or projection runs: the same scan
 * guards both the live updates (in {@link inspectShadowUpdate}) and the
 * cached states (in {@link validCollabCache}).
 */
function updateHasProtoKey(update: Uint8Array): boolean {
  for (const struct of Y.decodeUpdate(update).structs) {
    let key: unknown
    if (struct instanceof Y.Item) {
      key = struct.parentSub
      if (key === undefined || key === null) {
        const content = struct.content as { key?: unknown } | null
        if (content != null && typeof content === "object" && "key" in content)
          key = content.key
      }
    } else if (struct instanceof Y.ContentFormat) key = struct.key
    if (key === "__proto__") return true
  }
  return false
}

/**
 * Validate a client update on the shadow, in O(affected nodes) work. The
 * update is trial-applied to the shadow, which stays equal to the live
 * document; on any refusal the hub rebuilds the shadow from the live state
 * (see {@link collabShadow}) and must close the connection. Reasons:
 * - `metadata`: the update touches the `cinzel` map;
 * - `root`: the update opens a shared type other than `default`/`cinzel`;
 * - `pending`: the update resolves against missing history;
 * - `invalid`: the touched nodes are not valid in the content schema.
 * A refused update replayed later is validated from scratch against the
 * rebuilt shadow: the rebuild restores the live clocks, so the replayed
 * bytes integrate again and are refused again.
 */
export function inspectShadowUpdate(
  shadow: Y.Doc,
  update: Uint8Array,
): ShadowVerdict {
  // A key named "__proto__" is refused before the trial runs (see
  // updateHasProtoKey): it would set the prototype of the object Yjs builds
  // for the attributes instead of creating an own property.
  if (updateHasProtoKey(update)) return { allowed: false, reason: "invalid" }
  const fragment = shadow.getXmlFragment("default")
  const metadata = shadow.getMap("cinzel")
  const generationBefore = metadata.get("generation")
  const metadataSizeBefore = metadata.size
  const touchedTexts = new Set<Y.XmlText>()
  const structural: CollabStructuralEvent[] = []
  // Mention counts captured while the item contents are still present: the
  // trial's garbage collection runs as soon as the trial's `applyUpdate`
  // returns, and a deleted item's content is replaced by then. `idChanges`
  // maps a surviving element item to the `id` value it had before this
  // transaction (from the transaction's own key changes).
  const mentionAdds: string[] = []
  const mentionDels: string[] = []
  const idChanges = new Map<Y.Item, unknown>()
  // Whether a changed type is the default fragment itself or nested under
  // it. The answer is cached per item, so an update touching N types that
  // share one ancestor chain walks the chain once, not N times: a deep
  // observer's per-event path computation re-walked the siblings for every
  // touched type, which made a batch of small insertions or a batch of text
  // touches quadratic in the touched count.
  const underFragmentCache = new Map<Y.Item, boolean>()
  const underFragment = (type: Y.AbstractType<unknown>): boolean => {
    const chain: Y.Item[] = []
    let cursor: Y.AbstractType<unknown> | null = type
    let result = false
    for (;;) {
      if (cursor === fragment) {
        result = true
        break
      }
      if (!(cursor instanceof Y.XmlElement || cursor instanceof Y.XmlText))
        break
      const item = elementItem(cursor)
      if (!item) break
      const known = underFragmentCache.get(item)
      if (known !== undefined) {
        result = known
        break
      }
      chain.push(item)
      cursor = item.parent as Y.AbstractType<unknown> | null
    }
    for (const item of chain) underFragmentCache.set(item, result)
    return result
  }
  const onAfterTransaction = (transaction: Y.Transaction): void => {
    if (transaction.origin !== SHADOW_TRIAL_ORIGIN) return
    for (const type of transaction.changed.keys()) {
      // A type deleted by this transaction (inserted and removed in one
      // trial) no longer has a live child list or attributes, and a type
      // outside the default fragment is the metadata check's own business:
      // neither keeps an event.
      // The changed map types its keys by the event's type parameter; the
      // walk only needs the structural surface.
      const changedType = type as unknown as Y.AbstractType<unknown>
      if (elementItem(changedType)?.deleted) continue
      if (!underFragment(changedType)) continue
      if (changedType instanceof Y.XmlText) {
        touchedTexts.add(changedType)
        continue
      }
      if (changedType !== fragment && !(changedType instanceof Y.XmlElement))
        continue
      // `changes` and `keys` read the transaction's own changed map and the
      // type's child list — the same data a deep event carried, without the
      // per-event path walk — and are only safe during the observer call,
      // which `afterTransaction` still is (garbage collection runs after
      // the observers, so the pre-transaction mention reads hold too).
      const event = new Y.YEvent(changedType, transaction)
      const keys: CollabStructuralEvent["keys"] = []
      const targetItem = elementItem(changedType)
      for (const [key, change] of event.keys) {
        keys.push({ key, action: change.action, oldValue: change.oldValue })
        if (key === "id" && targetItem)
          idChanges.set(targetItem, change.oldValue)
      }
      const added = [...event.changes.added]
      const deleted = [...event.changes.deleted]
      for (const item of added) mentionAdds.push(...mentionIdsInItem(item))
      // A deleted subtree is read as it was before the transaction: its
      // children and attributes are already marked deleted here.
      for (const item of deleted)
        mentionDels.push(...mentionIdsBeforeTransaction(item, event))
      structural.push({
        target: changedType as Y.XmlFragment | Y.XmlElement,
        added,
        deleted,
        keys,
      })
    }
  }
  shadow.on("afterTransaction", onAfterTransaction)
  try {
    try {
      Y.applyUpdate(shadow, update, SHADOW_TRIAL_ORIGIN)
    } catch {
      return { allowed: false, reason: "invalid" }
    }
    if (
      metadata.size !== metadataSizeBefore ||
      metadata.get("generation") !== generationBefore
    )
      return { allowed: false, reason: "metadata" }
    if (
      [...shadow.share.keys()].some(
        (root) => root !== "default" && root !== "cinzel",
      )
    )
      return { allowed: false, reason: "root" }
    if (shadow.store.pendingStructs || shadow.store.pendingDs)
      return { allowed: false, reason: "pending" }
    // An update that touched nothing (empty or already integrated) leaves
    // the state valid by induction: the live state is always valid.
    if (touchedTexts.size === 0 && structural.length === 0)
      return { allowed: true, mentions: new Map() }
    // The trial's new top-level entries come from the fragment's own event
    // (its added items, as `toArray` would list them), so a keystroke deep
    // in a long document never copies the top-level list. Anything that is
    // not an element is refused by the check below.
    const inserted: unknown[] = []
    for (const event of structural)
      if (event.target === fragment)
        for (const item of event.added)
          inserted.push(...item.content.getContent())
    const deletedItems = new Set<Y.Item>()
    for (const event of structural)
      for (const item of event.deleted) deletedItems.add(item)
    // The `id` transitions of the mentions that survive the update; the
    // added and deleted subtrees are already counted above, so their
    // elements are skipped (a deleted subtree subtracts its pre-transaction
    // ids through the transaction's own key changes).
    const addedItems = new Set<Y.Item>()
    for (const event of structural)
      for (const item of event.added) addedItems.add(item)
    const attrChanges: CollabMentionAttrChange[] = []
    for (const [item, oldValue] of idChanges) {
      const type = (item.content as { type?: unknown } | null)?.type
      if (!(type instanceof Y.XmlElement)) continue
      if (deletedItems.has(item) || addedItems.has(item)) continue
      attrChanges.push({ element: type, oldValue })
    }
    const mentions = collabMentionDelta(mentionAdds, mentionDels, attrChanges)
    // A text whose parent was deleted by this transaction no longer matters
    // for validity; its content is garbage collected by the time the check
    // could read it. The top-level placement of such an item was already
    // checked through `inserted`.
    const liveTexts: Y.XmlText[] = []
    for (const text of touchedTexts) {
      let parent: Y.AbstractType<unknown> | null
      try {
        parent = text.parent
      } catch {
        continue
      }
      const item = elementItem(parent)
      if (!(parent instanceof Y.XmlElement)) continue
      if (item && deletedItems.has(item)) continue
      liveTexts.push(text)
    }
    const valid = collabTrialIsValid(fragment, inserted, structural, liveTexts)
    return valid
      ? { allowed: true, mentions }
      : { allowed: false, reason: "invalid", mentions }
  } finally {
    shadow.off("afterTransaction", onAfterTransaction)
  }
}

/**
 * Inspect one update against a document without a per-room shadow.
 *
 * @deprecated the hub validates on the room's persistent shadow
 * (`collabShadow` + `inspectShadowUpdate`); this clone-based wrapper is kept
 * for test consumers that inspect a one-off update.
 */
export function inspectClientUpdate(
  document: Y.Doc,
  update: Uint8Array,
): ShadowVerdict & { bytes: number } {
  const shadow = collabShadow(document)
  try {
    const verdict = inspectShadowUpdate(shadow, update)
    if (verdict.allowed)
      return {
        allowed: true,
        mentions: verdict.mentions,
        bytes: Y.encodeStateAsUpdate(shadow).byteLength,
      }
    return { allowed: false, bytes: 0, reason: verdict.reason ?? "invalid" }
  } finally {
    shadow.destroy()
  }
}

export function validCollabCache(
  state: Uint8Array,
  generation: string,
): boolean {
  if (state.byteLength > COLLAB_MAX_STATE_BYTES) return false
  // The cached state is admitted whole (no per-update trial), so it must
  // pass the same rules the live updates pass: the "__proto__" key (the
  // same struct scan as the live path), the content schema, the attribute
  // values and the depth. A state that decodes and applies fine but is
  // invalid as a state is refused and the room reseeds from the Markdown.
  const candidate = new Y.Doc()
  try {
    // The "__proto__" scan decodes the state, so a truncated or otherwise
    // undecodable cache throws inside the try and is caught like any other
    // decode failure: the gate answers false and the room reseeds from the
    // Markdown, instead of the error escaping as a refusal of the open.
    if (updateHasProtoKey(state)) return false
    candidate.getXmlFragment("default")
    const metadata = candidate.getMap("cinzel")
    Y.applyUpdate(candidate, state)
    if (
      ![...candidate.share.keys()].every(
        (root) => root === "default" || root === "cinzel",
      )
    )
      return false
    if (metadata.size !== 1 || metadata.get("generation") !== generation)
      return false
    if (candidate.store.pendingStructs || candidate.store.pendingDs)
      return false
    return collabStateIsValid(candidate)
  } catch {
    return false
  } finally {
    candidate.destroy()
  }
}
