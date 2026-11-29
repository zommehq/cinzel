import { Collaboration } from "@tiptap/extension-collaboration"
import { Plugin } from "@tiptap/pm/state"
import { type SyncPluginState, ySyncPluginKey } from "@tiptap/y-tiptap"

/** Keep collaborative content within the hub's default/cinzel root contract. */
export const ContentCollaboration = Collaboration.extend({
  addProseMirrorPlugins() {
    return (this.parent?.() ?? []).map((plugin) => {
      const state = plugin.spec.state
      if (plugin.spec.key !== ySyncPluginKey || !state) return plugin
      return new Plugin<SyncPluginState>({
        ...plugin.spec,
        state: {
          ...state,
          apply(transaction, previous, oldState, newState) {
            const next: SyncPluginState = state.apply.call(
              this,
              transaction,
              previous,
              oldState,
              newState,
            )
            // y-tiptap's structural-position plans publish a third root.
            // Normal content reconciliation and relative cursors still run.
            return { ...next, positionMigration: null }
          },
        },
      })
    })
  },
})
