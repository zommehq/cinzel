import { useMemo } from "react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { useKeyPlatform, useShortcutMode } from "@/lib/shortcut-mode-context"
import {
  formatShortcut,
  formatShortcutHint,
  type ShortcutAction,
  type ShortcutScope,
  scopeOrder,
} from "@/lib/shortcuts"

/**
 * Keys that live outside the registry (owned by the shell, the lists or a
 * dialog) but belong in the help all the same. Spelled for display.
 */
const staticShortcuts: { keys: string; labelKey: MessageKey }[] = [
  { keys: "⌘K", labelKey: "shortcuts.search" },
  { keys: "F", labelKey: "shortcuts.filter" },
  { keys: "⇧V", labelKey: "shortcuts.display" },
  { keys: "X", labelKey: "shortcuts.select" },
  { keys: "⌥V", labelKey: "views.save" },
  { keys: "?", labelKey: "shortcuts.help" },
]

const scopeKey: Record<ShortcutScope, MessageKey> = {
  global: "shortcuts.scope.global",
  issue: "shortcuts.scope.issue",
  selection: "shortcuts.scope.selection",
}

/**
 * The `?` dialog: every shortcut by scope, the registered ones first (the
 * open issue, the selection) and the general ones last, so what applies
 * right now is at the top.
 */
export function ShortcutsHelp({
  actions,
  onClose,
  open,
}: {
  actions: readonly ShortcutAction[]
  open: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const { mode } = useShortcutMode()
  const platform = useKeyPlatform()
  const sections = useMemo(
    () =>
      scopeOrder
        .map((scope) => ({
          rows: [
            ...actions
              .filter((action) => action.scope === scope)
              .filter((action) => action.id !== "help")
              .map((action) => ({
                id: action.id,
                keys: formatShortcut(action.keys, mode, platform),
                label: t(action.labelKey, action.labelParams),
              })),
            ...(scope === "global"
              ? staticShortcuts.map((entry) => ({
                  id: entry.labelKey,
                  keys: formatShortcutHint(entry.keys, mode, platform),
                  label: t(entry.labelKey),
                }))
              : []),
          ],
          scope,
        }))
        .filter((section) => section.rows.length > 0),
    [actions, mode, platform, t],
  )

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      open={open}
    >
      <DialogContent
        className="max-h-[80vh] max-w-md gap-0 overflow-hidden p-0"
        data-testid="shortcuts-help"
      >
        <DialogHeader className="h-11 shrink-0 justify-center border-border border-b px-4">
          <DialogTitle>{t("shortcuts.title")}</DialogTitle>
          <DialogDescription className="sr-only">
            {t("shortcuts.title")}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
          {sections.map((section) => (
            <section className="mb-3 last:mb-0" key={section.scope}>
              <h3 className="mb-1 text-xs text-muted-foreground uppercase tracking-wide">
                {t(scopeKey[section.scope])}
              </h3>
              <ul>
                {section.rows.map((row) => (
                  <li
                    className="flex h-9 items-center justify-between gap-3 text-xs/relaxed"
                    key={row.id}
                  >
                    <span className="min-w-0 truncate">{row.label}</span>
                    <Kbd className="shrink-0">{row.keys}</Kbd>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
