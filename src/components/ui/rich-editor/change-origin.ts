import type { Transaction } from "@tiptap/pm/state"

/**
 * Predicate that recognizes a ProseMirror transaction that originated in the
 * Yjs sync path (collaborative document updates, not local user edits).
 *
 * The default check is always "no": the normal (non-collaborative) editor
 * never runs the Yjs sync plugin, so no transaction can originate there. The
 * collaborative editor receives the real predicate (against the actual
 * `@tiptap/y-tiptap` sync plugin key) from the dynamic `tiptap-collab`
 * module. The key is not recreated here: importing `@tiptap/y-tiptap` (and
 * with it Yjs) would pull the collaborative stack into the eager editor
 * bundle, and ProseMirror plugin keys register per process anyway, so two
 * `new PluginKey("y-sync")` instances cannot address the same meta.
 */
export type ChangeOriginCheck = (transaction: Transaction) => boolean

export const neverChangeOrigin: ChangeOriginCheck = () => false
