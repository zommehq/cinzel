import { CollaborationCaret } from "@tiptap/extension-collaboration-caret"
import type { Extensions } from "@tiptap/core"
import { type Transaction } from "@tiptap/pm/state"
import { ySyncPluginKey } from "@tiptap/y-tiptap"
import { ContentCollaboration } from "@/lib/collab-sync"
import {
  renderCollaborationCaret,
  renderCollaborationSelection,
  type CollaborationCaretName,
} from "@/lib/collab-caret"
import type { HocuspocusProvider } from "@hocuspocus/provider"
import type * as Y from "yjs"
import type { ChangeOriginCheck } from "./change-origin"

/**
 * The real sync-origin predicate, against the y-tiptap sync plugin's own key.
 * Safe to import `@tiptap/y-tiptap` here: this module only loads with the
 * collaborative editor (see the module note above).
 */
export const collabChangeOrigin: ChangeOriginCheck = (transaction) =>
  transaction.getMeta(ySyncPluginKey) !== undefined

/**
 * The collaborative extensions, in their own module on purpose: this file is
 * only reached through a dynamic `import("./tiptap-collab")`, so Vite keeps
 * it and every transitive Yjs package (`yjs`, `@hocuspocus/*`,
 * `@tiptap/extension-collaboration*`, `@tiptap/y-tiptap`) out of the eager
 * editor bundle. With `COLLAB_ENABLED` off the module never loads at all.
 */
export interface CollabExtensionsOptions {
  document: Y.Doc
  field: "default"
  provider: Pick<HocuspocusProvider, "awareness">
  readonly: boolean
  userId: string
  nameFor?: CollaborationCaretName
}

export function createCollabExtensions(options: CollabExtensionsOptions): Extensions {
  const extensions: Extensions = [
    ContentCollaboration.configure({
      document: options.document,
      field: options.field,
      provider: options.provider,
    }),
  ]
  if (options.provider.awareness && !options.readonly) {
    extensions.push(
      CollaborationCaret.configure({
        provider: options.provider,
        render: (user) =>
          renderCollaborationCaret(user, options.nameFor),
        selectionRender: renderCollaborationSelection,
        user: { id: options.userId },
      }),
    )
  }
  return extensions
}
