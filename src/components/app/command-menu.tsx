import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { useSettingsNavigation } from "@/components/app/settings/navigation"
import { ShortcutsHelp } from "@/components/app/shortcuts-help"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import { issueSearchLimitMax } from "@/lib/issue-query"
import { useKeyPlatform, useShortcutMode } from "@/lib/shortcut-mode-context"
import {
  createShortcutDispatcher,
  formatShortcut,
  registerShortcuts,
  type ShortcutAction,
  shortcuts,
  startKeyboardLayout,
  useRegisteredShortcuts,
} from "@/lib/shortcuts"
import { searchCommandMenuFn } from "@/server/fns"

/** Keystrokes settle for this long before the server is asked. */
export const searchDebounceMs = 150
/** Rows the menu asks for; the server caps at `issueSearchLimitMax`. */
const searchLimit = Math.min(20, issueSearchLimitMax)

type IssueHit = { id: string; key: string; title: string }
type DocumentHit = { id: string; title: string }
type Hits = { documents: DocumentHit[]; issues: IssueHit[]; text: string }
const noHits: Hits = { documents: [], issues: [], text: "" }

interface MenuItem {
  /** What the row shows on the right: the action's key, or nothing. */
  keys?: string
  id: string
  label: string
  run: () => void
}

interface MenuSection {
  id: string
  items: MenuItem[]
  titleKey: MessageKey
}

type GoTarget = "/board" | "/inbox" | "/issues" | "/my-issues" | "/projects"

/**
 * `⌘K` (shadcn `command`, filtering off: the rows are ours): contextual
 * actions first (the open issue's, then the selection's, as registered in
 * `@/lib/shortcuts`), issues and documents found on the server (semantic
 * fallback included, the server decides), and the navigation commands. The
 * search is debounced and every answer carries the text of the query it
 * belongs to, so a slow reply for an earlier text never replaces the current
 * results. This component also hosts the shortcut dispatcher and the `?`
 * help, since it is mounted once per shell.
 *
 * Props: `open`, `setOpen(open)`, `onCreate()` (the `C` shortcut and the
 * "create issue" row).
 */
export function CommandMenu({
  onCreate,
  open,
  setOpen,
}: {
  open: boolean
  onCreate: () => void
  setOpen: (open: boolean) => void
}) {
  const { t } = useI18n()
  const { mode: shortcutMode } = useShortcutMode()
  const keyPlatform = useKeyPlatform()
  const router = useRouter()
  const [query, setQuery] = useState("")
  // Hits are tagged with the text that produced them, so the list only ever
  // shows results of the query on screen: a new query hides them at once,
  // before the debounce, and a slow reply for an older text is dropped.
  const [hits, setHits] = useState<Hits>(noHits)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [helpOpen, setHelpOpen] = useState(false)
  const registered = useRegisteredShortcuts()
  const tRef = useRef(t)
  tRef.current = t

  const { open: openSettings } = useSettingsNavigation()
  const go = (to: GoTarget, search?: Record<string, string>) => () => {
    void router.navigate({ search: search ?? {}, to })
  }

  // Navigation chords, `C` (create issue) and the help key live here; `F`,
  // `⇧V`, `X` stay with the lists, and `⌘K` with this component.
  const globalActions: ShortcutAction[] = [
    {
      id: "create",
      keys: "c",
      labelKey: "command.createIssue",
      run: () => onCreate(),
      scope: "global",
    },
    {
      id: "go-issues",
      keys: "g i",
      labelKey: "command.goIssues",
      run: go("/issues"),
      scope: "global",
    },
    {
      id: "go-mine",
      keys: "g m",
      labelKey: "nav.myIssues",
      run: go("/my-issues"),
      scope: "global",
    },
    {
      id: "go-board",
      keys: "g b",
      labelKey: "command.goBoard",
      run: go("/board"),
      scope: "global",
    },
    {
      id: "go-projects",
      keys: "g p",
      labelKey: "command.goProjects",
      run: go("/projects"),
      scope: "global",
    },
    {
      id: "go-inbox",
      keys: "g n",
      labelKey: "command.goInbox",
      run: go("/inbox"),
      scope: "global",
    },
    {
      id: "help",
      keys: "?",
      labelKey: "shortcuts.help",
      run: () => setHelpOpen(true),
      scope: "global",
    },
  ]
  // The registered batch must be one stable array; its closures read the
  // latest props through this ref.
  const latest = useRef({ globalActions, open, helpOpen, setOpen })
  latest.current = { globalActions, helpOpen, open, setOpen }
  const [stableActions] = useState<ShortcutAction[]>(() =>
    globalActions.map((action) => ({
      ...action,
      run: () =>
        latest.current.globalActions
          .find((item) => item.id === action.id)
          ?.run(),
    })),
  )

  function close() {
    setOpen(false)
    setQuery("")
  }
  const closeRef = useRef(close)
  closeRef.current = close

  useEffect(() => {
    const unregister = registerShortcuts(stableActions)
    // The ⌥ mode names punctuation keys through the user's layout map.
    startKeyboardLayout()
    const dispatch = createShortcutDispatcher(shortcuts)
    function onKey(event: KeyboardEvent) {
      const state = latest.current
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        // One overlay at a time: the help yields to the menu.
        if (state.helpOpen) setHelpOpen(false)
        state.setOpen(!state.open)
        return
      }
      if (event.key === "Escape") {
        if (state.open) closeRef.current()
        return
      }
      // The menu and the help own their keys while open.
      if (state.open || state.helpOpen) return
      dispatch(event)
    }
    window.addEventListener("keydown", onKey)
    return () => {
      unregister()
      window.removeEventListener("keydown", onKey)
    }
  }, [stableActions])

  // Debounced server search: the effect owns the timer and the sequence.
  const sequence = useRef(0)
  useEffect(() => {
    const text = query.trim()
    const current = ++sequence.current
    setSearchError(null)
    if (!open || !text) {
      setHits(noHits)
      setSearching(false)
      return
    }
    setSearching(true)
    const timer = setTimeout(() => {
      searchCommandMenuFn({ data: { limit: searchLimit, q: text } })
        .then((rows) => {
          if (current !== sequence.current) return
          setHits({
            documents: rows
              .filter((row) => row.kind === "document")
              .map((row) => ({ id: row.id, title: row.title })),
            issues: rows
              .filter((row) => row.kind === "issue")
              .map((row) => ({ id: row.id, key: row.key, title: row.title })),
            text,
          })
        })
        .catch((caught) => {
          if (current !== sequence.current) return
          setHits(noHits)
          setSearchError(translateError(caught, tRef.current))
        })
        .finally(() => {
          if (current === sequence.current) setSearching(false)
        })
    }, searchDebounceMs)
    return () => clearTimeout(timer)
  }, [open, query])

  const needle = query.trim().toLowerCase()
  const currentHits = hits.text === query.trim() ? hits : null
  const matches = (label: string) =>
    !needle || label.toLowerCase().includes(needle)

  const sections = ((): MenuSection[] => {
    const actionItem = (action: ShortcutAction): MenuItem => ({
      id: action.id,
      keys: formatShortcut(action.keys, shortcutMode, keyPlatform),
      label: t(action.labelKey, action.labelParams),
      run: action.run,
    })
    const enabled = registered.filter((action) =>
      action.enabled ? action.enabled() : true,
    )
    const contextual = (
      scope: ShortcutAction["scope"],
      titleKey: MessageKey,
    ): MenuSection => ({
      id: scope,
      items: enabled
        .filter((action) => action.scope === scope)
        .map(actionItem)
        .filter((item) => matches(item.label)),
      titleKey,
    })
    const navigation: MenuSection = {
      id: "navigation",
      items: [
        ...globalActions
          .filter((action) => action.id !== "help")
          .map(actionItem),
        // Registered by the shell, not here: the other workspaces' chords.
        ...enabled
          .filter((action) => action.labelKey === "shortcuts.switchWorkspace")
          .map(actionItem),
        {
          id: "go-settings",
          label: t("command.goSettings"),
          run: () => void openSettings("profile"),
        },
      ].filter((item) => matches(item.label)),
      titleKey: "command.navigation",
    }
    const issues: MenuSection = {
      id: "issues",
      items: (currentHits?.issues ?? []).map((hit) => ({
        id: `issue:${hit.id}`,
        label: `${hit.key} · ${hit.title}`,
        run: () => {
          void router.navigate({
            params: { issueId: hit.id },
            to: "/issues/$issueId",
          })
        },
      })),
      titleKey: "issue.breadcrumb",
    }
    // Documents are a semantic-only search surface (no keyword LIKE), so this
    // section only ever appears when the embeddings path produced a hit; the
    // row opens the document page.
    const documents: MenuSection = {
      id: "documents",
      items: (currentHits?.documents ?? []).map((hit) => ({
        id: `document:${hit.id}`,
        label: hit.title,
        run: () => {
          void router.navigate({
            params: { artifactId: hit.id },
            to: "/documents/$artifactId",
          })
        },
      })),
      titleKey: "artifacts.current",
    }
    return [
      contextual("issue", "shortcuts.scope.issue"),
      contextual("selection", "shortcuts.scope.selection"),
      issues,
      documents,
      navigation,
    ].filter((section) => section.items.length > 0)
  })()

  const flatCount = sections.reduce(
    (sum, section) => sum + section.items.length,
    0,
  )
  const empty = flatCount === 0 && !searching && query.trim().length > 0

  return (
    <>
      <Dialog
        onOpenChange={(next) => {
          if (!next) close()
        }}
        open={open}
      >
        <DialogContent
          className="top-1/3 translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
          data-testid="command-menu"
          showCloseButton={false}
        >
          <DialogTitle className="sr-only">
            {t("command.placeholder")}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t("command.placeholder")}
          </DialogDescription>
          <Command shouldFilter={false}>
            <CommandInput
              onValueChange={setQuery}
              placeholder={t("command.placeholder")}
              value={query}
            />
            <CommandList aria-busy={searching ? "true" : undefined}>
              {sections.map((section) => (
                <CommandGroup
                  data-section={section.id}
                  heading={t(section.titleKey)}
                  key={section.id}
                >
                  {section.items.map((item) => (
                    <CommandItem
                      data-testid="command-item"
                      key={item.id}
                      onSelect={() => {
                        close()
                        item.run()
                      }}
                      value={item.id}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {item.label}
                      </span>
                      {item.keys ? (
                        <CommandShortcut>{item.keys}</CommandShortcut>
                      ) : null}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))}
              {searching &&
              sections.every(
                (section) =>
                  section.id !== "issues" && section.id !== "documents",
              ) ? (
                <p
                  className="px-2 py-1.5 text-muted-foreground text-xs"
                  data-testid="command-searching"
                >
                  {t("picker.loading")}
                </p>
              ) : null}
              {searchError ? (
                <p
                  className="px-2 py-1.5 text-destructive text-xs"
                  role="alert"
                >
                  {searchError}
                </p>
              ) : null}
              {empty ? (
                <CommandEmpty>{t("command.noResults")}</CommandEmpty>
              ) : null}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
      <ShortcutsHelp
        actions={registered}
        onClose={() => setHelpOpen(false)}
        open={helpOpen}
      />
    </>
  )
}
