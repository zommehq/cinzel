import { Link, useNavigate, useRouter } from "@tanstack/react-router"
import { useCallback, useEffect, useRef } from "react"
import type { SettingsSearch, SettingsSection } from "@/lib/settings-sections"

function withSettings<T extends object>(
  prev: T,
  section: SettingsSection | undefined,
  skill?: string,
): T & SettingsSearch {
  return {
    ...prev,
    settings: section,
    skill: section === "skills" ? skill : undefined,
  }
}

/**
 * History state of an entry the modal opened by pushing over the page: the
 * page sits right behind it, so closing goes back to it instead of
 * replacing the entry with a copy of the page (a copy would make the next
 * Back seem to do nothing). Switching sections replaces the entry and keeps
 * the mark, and the browser keeps it across a reload; a deep link to
 * `?settings=` has none.
 */
const OPENED_OVER_PAGE = "cinzelSettingsOverPage"

function openedOverPage(state: object): boolean {
  return (state as Record<string, unknown>)[OPENED_OVER_PAGE] === true
}

function settingsState(push: boolean) {
  return <T extends object>(prev: T): T => ({
    ...prev,
    [OPENED_OVER_PAGE]: push || openedOverPage(prev),
  })
}

/**
 * Opens, switches and closes the settings modal by editing the search of
 * the current page (`?settings=<section>`, `&skill=<id>`); the path and the
 * page's own search stay. Opening pushes a history entry, so Back closes
 * the modal; switching sections (also opening while open) replaces the
 * current entry; closing pops
 * the entry opening pushed, or replaces it when the modal did not open
 * over the page (a deep link).
 */
export function useSettingsNavigation() {
  const navigate = useNavigate()
  const router = useRouter()
  const open = useCallback(
    (
      section: SettingsSection,
      options: { replace?: boolean; skill?: string } = {},
    ) => {
      // Opening over an open modal (the command menu) switches sections.
      const replace =
        options.replace === true ||
        (router.state.location.search as SettingsSearch).settings !== undefined
      return navigate({
        replace,
        resetScroll: false,
        search: (prev) => withSettings(prev, section, options.skill),
        state: settingsState(!replace),
        to: ".",
      })
    },
    [navigate, router],
  )
  const backRequested = useRef<Promise<void> | undefined>(undefined)
  const pending = useRef(new Set<() => void>())
  useEffect(() => {
    const waits = pending.current
    const unsubscribe = router.history.subscribe(({ action }) => {
      // Replacing a section keeps the outstanding Back, even if its key
      // changes. A timeout settles the wait, but cannot cancel that Back.
      if (action.type !== "REPLACE") backRequested.current = undefined
      if (action.type === "BACK") {
        for (const finish of waits) finish()
      }
    })
    return () => {
      unsubscribe()
      backRequested.current = undefined
      for (const finish of waits) finish()
    }
  }, [router])
  const close = useCallback(() => {
    if (backRequested.current) return backRequested.current
    const { state } = router.state.location
    if (openedOverPage(state)) {
      let resolveClose = () => {}
      const promise = new Promise<void>((resolve) => {
        resolveClose = resolve
      })
      const finish = () => {
        clearTimeout(timeout)
        pending.current.delete(finish)
        resolveClose()
      }
      const timeout = setTimeout(finish, 1000)
      pending.current.add(finish)
      backRequested.current = promise
      router.history.back()
      return promise
    }
    return navigate({
      replace: true,
      resetScroll: false,
      search: (prev) => withSettings(prev, undefined),
      to: ".",
    })
  }, [navigate, router])
  return { close, open }
}

/**
 * A real link (middle-click and copy keep working) to a settings section
 * over the current page. Other anchor props (the `data-*` state and `ref`
 * a `render` prop such as `SidebarMenuButton`'s merges in) pass through.
 */
export function SettingsLink({
  children,
  replace,
  section,
  skill,
  ...rest
}: Omit<React.ComponentProps<"a">, "href"> & {
  children?: React.ReactNode
  replace?: boolean
  section: SettingsSection
  skill?: string
}) {
  return (
    <Link
      {...rest}
      replace={replace}
      resetScroll={false}
      search={(prev) => withSettings(prev, section, skill)}
      state={settingsState(!replace)}
      to="."
    >
      {children}
    </Link>
  )
}
