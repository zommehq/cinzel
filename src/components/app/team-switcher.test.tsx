import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test, vi } from "vitest"
import { TeamSwitcher } from "@/components/team-switcher"
import { I18nProvider } from "@/lib/i18n/context"
import { workspaceRoles } from "@/lib/roles"
import { ShortcutModeContext } from "@/lib/shortcut-mode-context"
import { setActiveShortcutMode } from "@/lib/shortcuts"

vi.mock("@/components/app/settings/navigation", () => ({
  useSettingsNavigation: () => ({ open: () => undefined }),
}))
// The menu and its content capture their props so the shortcut handler and
// the controlled state can be driven without a portal; everything else
// renders plain so both text surfaces can be checked.
const captured = vi.hoisted(() => ({
  menu: {} as Record<string, unknown>,
  content: {} as Record<string, unknown>,
}))
vi.mock("@/components/ui/dropdown-menu", () => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  )
  const Menu = (props: Record<string, unknown>) => {
    captured.menu = props
    return <div>{props.children as ReactNode}</div>
  }
  const Content = (props: Record<string, unknown>) => {
    captured.content = props
    return <div>{props.children as ReactNode}</div>
  }
  const Shortcut = ({ children }: { children: ReactNode }) => (
    <span data-slot="dropdown-menu-shortcut">{children}</span>
  )
  return {
    DropdownMenu: Menu,
    DropdownMenuContent: Content,
    DropdownMenuGroup: Wrapper,
    DropdownMenuItem: Wrapper,
    DropdownMenuLabel: Wrapper,
    DropdownMenuSeparator: Wrapper,
    DropdownMenuShortcut: Shortcut,
    DropdownMenuTrigger: Wrapper,
  }
})
vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: false }),
  SidebarMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SidebarMenuItem: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarMenuButton: ({ children }: { children: ReactNode }) => (
    <button type="button">{children}</button>
  ),
}))

for (const locale of ["pt-BR", "en"] as const) {
  test.each(workspaceRoles)(
    `${locale}: %s replaces the slug in trigger and menu`,
    (role) => {
      const workspace = {
        id: "w",
        name: "Workspace",
        role,
        slug: "private-slug",
      }
      const markup = renderToStaticMarkup(
        <I18nProvider locale={locale}>
          <TeamSwitcher
            onSelectWorkspace={async () => undefined}
            workspace={workspace}
            workspaces={[workspace]}
          />
        </I18nProvider>,
      )
      const label =
        role === "owner"
          ? "Owner"
          : role === "admin"
            ? "Admin"
            : locale === "pt-BR"
              ? "Membro"
              : "Member"
      expect(markup.match(new RegExp(`>${label}<`, "g"))).toHaveLength(2)
      expect(markup).not.toContain("private-slug")
      expect(markup).toContain("Workspace")
    },
  )
}

/** The switcher with `count` workspaces, the first one active. */
function renderSwitcher(
  count: number,
  mode: "keys" | "modifier" | "off" = "keys",
) {
  const workspaces = Array.from({ length: count }, (_, index) => ({
    id: `w${index + 1}`,
    name: `Workspace ${index + 1}`,
    role: "owner",
  }))
  const onSelectWorkspace = vi.fn(async () => undefined)
  const markup = renderToStaticMarkup(
    <ShortcutModeContext.Provider value={{ mode, setMode: () => undefined }}>
      <I18nProvider locale="en">
        <TeamSwitcher
          onSelectWorkspace={onSelectWorkspace}
          workspace={workspaces[0]}
          workspaces={workspaces}
        />
      </I18nProvider>
    </ShortcutModeContext.Provider>,
  )
  return { markup, onSelectWorkspace, workspaces }
}

/** A keydown for the captured content handler, with a counted default. */
function keydown(over: {
  key: string
  code?: string
  altKey?: boolean
  shiftKey?: boolean
}) {
  const preventDefault = vi.fn()
  const event = {
    altKey: over.altKey ?? false,
    code: over.code,
    ctrlKey: false,
    key: over.key,
    metaKey: false,
    preventDefault,
    shiftKey: over.shiftKey ?? false,
  }
  ;(captured.content.onKeyDown as (pressed: unknown) => void)(event)
  return preventDefault
}

describe("the switcher's key hints", () => {
  test("the hint is the `g N` chord, by position, in the keys mode", () => {
    const { markup } = renderSwitcher(3)
    expect(markup).toContain(">G 1<")
    expect(markup).toContain(">G 2<")
    expect(markup).toContain(">G 3<")
  })

  test("the modifier mode spells the chord with ⌥", () => {
    const { markup } = renderSwitcher(2, "modifier")
    expect(markup).toContain(">⌥G ⌥1<")
    expect(markup).toContain(">⌥G ⌥2<")
  })

  test("the off mode shows no hint", () => {
    const { markup } = renderSwitcher(2, "off")
    expect(markup).not.toContain(">G 1<")
    expect(markup).not.toContain("⌥G")
  })

  test("workspaces past the ninth get no hint", () => {
    const { markup } = renderSwitcher(10)
    expect(markup).toContain(">G 9<")
    expect(markup).not.toContain(">G 10<")
    // Nine hints: positions 1 through 9, the tenth without one.
    expect(markup.match(/data-slot="dropdown-menu-shortcut"/g)).toHaveLength(9)
  })
})

describe("the switcher's keys", () => {
  test("the digit selects the workspace at that position", () => {
    const { onSelectWorkspace } = renderSwitcher(2)
    expect(keydown({ key: "2" })).toHaveBeenCalledTimes(1)
    expect(onSelectWorkspace).toHaveBeenCalledWith("w2")
    // Closing the menu is the controlled `open` state: the menu is wired
    // with an `onOpenChange` the handler drives.
    expect(typeof captured.menu.onOpenChange).toBe("function")
  })

  test("the current workspace's digit only closes the menu", () => {
    const { onSelectWorkspace } = renderSwitcher(2)
    expect(keydown({ key: "1" })).toHaveBeenCalledTimes(1)
    expect(onSelectWorkspace).not.toHaveBeenCalled()
  })

  test("a digit without a workspace at that position does nothing", () => {
    const { onSelectWorkspace } = renderSwitcher(2)
    expect(keydown({ key: "3" })).not.toHaveBeenCalled()
    expect(onSelectWorkspace).not.toHaveBeenCalled()
  })

  test("the modifier mode reads the digit from the physical code", () => {
    setActiveShortcutMode("modifier")
    try {
      const { onSelectWorkspace } = renderSwitcher(2)
      // macOS Alt+2 types `²`; only the code says `2`.
      expect(
        keydown({ key: "²", code: "Digit2", altKey: true }),
      ).toHaveBeenCalledTimes(1)
      expect(onSelectWorkspace).toHaveBeenCalledWith("w2")
    } finally {
      setActiveShortcutMode("keys")
    }
  })

  test("the off mode ignores the digit", () => {
    setActiveShortcutMode("off")
    try {
      const { onSelectWorkspace } = renderSwitcher(2)
      expect(keydown({ key: "2" })).not.toHaveBeenCalled()
      expect(onSelectWorkspace).not.toHaveBeenCalled()
    } finally {
      setActiveShortcutMode("keys")
    }
  })
})
