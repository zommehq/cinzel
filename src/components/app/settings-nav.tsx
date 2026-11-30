import { getRouteApi } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@/components/ui/sidebar"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import type { SettingsSection } from "@/lib/settings-sections"
import AdjustmentsIcon from "~icons/tabler/adjustments-horizontal"
import BellIcon from "~icons/tabler/bell"
import BuildingIcon from "~icons/tabler/building"
import KeyIcon from "~icons/tabler/key"
import PlugConnectedIcon from "~icons/tabler/plug-connected"
import RobotIcon from "~icons/tabler/robot"
import SparklesIcon from "~icons/tabler/sparkles"
import TagIcon from "~icons/tabler/tag"
import UserIcon from "~icons/tabler/user"
import UsersIcon from "~icons/tabler/users"
import UsersGroupIcon from "~icons/tabler/users-group"
import WebhookIcon from "~icons/tabler/webhook"
import { SettingsLink } from "./settings/navigation"
import { lastAppRouteFallback, returnableAppHref } from "./settings-nav-path"

export {
  isReturnableAppPath,
  lastAppRouteFallback,
  returnableAppHref,
} from "./settings-nav-path"

/**
 * sessionStorage key for the last app route: where an old `/settings/...`
 * deep link opens the settings modal.
 */
export const lastAppRouteStorageKey = "cinzel.lastAppRoute"
const legacyLastAppRouteStorageKey = "planner.lastAppRoute"

/** AppShell calls this on every navigation. Settings paths are ignored. */
export function rememberLastAppRoute(href: string): void {
  if (typeof sessionStorage === "undefined") return
  const safe = returnableAppHref(href)
  if (!safe) return
  try {
    sessionStorage.setItem(lastAppRouteStorageKey, safe)
    sessionStorage.removeItem(legacyLastAppRouteStorageKey)
  } catch {
    // Private mode can throw; deep links fall back to issues.
  }
}

export function readLastAppRoute(): string {
  if (typeof sessionStorage === "undefined") return lastAppRouteFallback
  try {
    const stored = sessionStorage.getItem(lastAppRouteStorageKey)
    if (stored) return returnableAppHref(stored) ?? lastAppRouteFallback
    const legacy = sessionStorage.getItem(legacyLastAppRouteStorageKey)
    const safeLegacy = legacy ? returnableAppHref(legacy) : null
    if (!safeLegacy) return lastAppRouteFallback
    sessionStorage.setItem(lastAppRouteStorageKey, safeLegacy)
    sessionStorage.removeItem(legacyLastAppRouteStorageKey)
    return safeLegacy
  } catch {
    // Same as above: keep the fallback.
  }
  return lastAppRouteFallback
}

const appRoute = getRouteApi("/_app")

/**
 * `useSettingsShell()`: the shell of a signed-in workspace, or `undefined`
 * while auth is still resolving. (A value, not an accessor as in Solid.)
 */
export function useSettingsShell() {
  const { shell } = appRoute.useRouteContext()
  if (shell.authenticated && !shell.needsWorkspace) return shell
  return undefined
}

interface SettingsNavItem {
  icon: React.ComponentType<{ className?: string }>
  label: MessageKey
  section: "personal" | "issues" | "projects" | "ai" | "administration"
  id: SettingsSection
}

export const settingsNavItems: readonly SettingsNavItem[] = [
  {
    icon: UserIcon,
    id: "profile",
    label: "settings.nav.profile",
    section: "personal",
  },
  {
    icon: AdjustmentsIcon,
    id: "preferences",
    label: "settings.nav.preferences",
    section: "personal",
  },
  {
    icon: BellIcon,
    id: "notifications",
    label: "settings.nav.notifications",
    section: "personal",
  },
  {
    icon: KeyIcon,
    id: "api-keys",
    label: "settings.apiKeys.title",
    section: "personal",
  },
  {
    icon: TagIcon,
    id: "labels",
    label: "settings.labels.title",
    section: "issues",
  },
  {
    icon: SparklesIcon,
    id: "skills",
    label: "settings.nav.skills",
    section: "ai",
  },
  {
    icon: BuildingIcon,
    id: "workspace",
    label: "settings.workspaces",
    section: "administration",
  },
  {
    icon: UsersGroupIcon,
    id: "teams",
    label: "settings.teams",
    section: "administration",
  },
  {
    icon: RobotIcon,
    id: "agents",
    label: "settings.agents.title",
    section: "administration",
  },
  {
    icon: PlugConnectedIcon,
    id: "mcp",
    label: "settings.mcp.title",
    section: "administration",
  },
  {
    icon: UsersIcon,
    id: "members",
    label: "settings.members.title",
    section: "administration",
  },
  {
    icon: WebhookIcon,
    id: "webhooks",
    label: "settings.webhooks.title",
    section: "administration",
  },
]

export function settingsNavLabel(id: SettingsSection): MessageKey {
  return (
    settingsNavItems.find((item) => item.id === id)?.label ??
    "settings.nav.profile"
  )
}

const sections = [
  { id: "personal", title: "settings.nav.personal" },
  { id: "issues", title: "settings.nav.issues" },
  { id: "projects", title: "settings.nav.projects" },
  { id: "ai", title: "settings.nav.ai" },
  { id: "administration", title: "settings.nav.administration" },
] as const

/** The nav column's width inside the modal (`--sidebar-width`). */
const settingsNavStyle = { "--sidebar-width": "220px" } as React.CSSProperties

/**
 * Settings nav (VP-072) in the left column of the settings modal, built as
 * shadcn's sidebar-13: a non-collapsible `Sidebar` with a local filter and
 * the five sections; each item replaces `?settings=` on the current page.
 * Projetos has no page in this slice (BR-PAR-060), so that heading stays
 * hidden until it has an item. Below `md` the column is hidden and the
 * modal shows a section select instead.
 *
 * Its `SidebarProvider` is nested inside the app's: it stays open, never
 * changes, and has no ⌘B handler, so the key and the `sidebar_state` cookie
 * keep belonging to the app's sidebar.
 */
export function SettingsNav({ current }: { current: SettingsSection }) {
  const { t } = useI18n()
  const [query, setQuery] = useState("")
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    return sections
      .map((section) => ({
        ...section,
        items: settingsNavItems.filter((item) => {
          if (item.section !== section.id) return false
          if (!term) return true
          return t(item.label).toLowerCase().includes(term)
        }),
      }))
      .filter((section) => section.items.length > 0)
  }, [query, t])

  return (
    <SidebarProvider
      className="min-h-0 w-auto shrink-0 max-md:hidden"
      keyboardShortcut={false}
      onOpenChange={keepOpen}
      open
      style={settingsNavStyle}
    >
      <Sidebar
        className="border-border border-r"
        collapsible="none"
        data-testid="settings-nav"
      >
        <nav
          aria-label={t("settings.title")}
          className="flex min-h-0 flex-1 flex-col"
        >
          <SidebarHeader>
            <SidebarInput
              aria-label={t("settings.nav.search")}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={t("settings.nav.searchPlaceholder")}
              value={query}
            />
          </SidebarHeader>
          <SidebarContent>
            {visible.length === 0 ? (
              <p className="px-4 py-2 text-muted-foreground text-xs">
                {t("settings.nav.empty")}
              </p>
            ) : (
              visible.map((section) => (
                <SidebarGroup key={section.id}>
                  <SidebarGroupLabel>{t(section.title)}</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {section.items.map((item) => {
                        const active = item.id === current
                        const Icon = item.icon
                        return (
                          <SidebarMenuItem key={item.id}>
                            <SidebarMenuButton
                              isActive={active}
                              render={
                                <SettingsLink
                                  aria-current={active ? "page" : undefined}
                                  replace
                                  section={item.id}
                                />
                              }
                            >
                              <Icon />
                              <span>{t(item.label)}</span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                        )
                      })}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              ))
            )}
          </SidebarContent>
        </nav>
      </Sidebar>
    </SidebarProvider>
  )
}

/** The nested provider is controlled and always open. */
function keepOpen() {}

/**
 * One block of a settings section inside the modal: its title and
 * description on top, the content full width below. The dialog header
 * already names the section, so the components inside carry no title of
 * their own.
 */
export function SettingsCard({
  children,
  description,
  title,
}: {
  children: React.ReactNode
  description?: string
  title: string
}) {
  return (
    <section className="flex flex-col gap-4 border-border/60 border-b py-6 last:border-b-0">
      <header className="flex min-w-0 flex-col gap-1">
        <h2 className="font-medium text-sm">{title}</h2>
        {description ? (
          <p className="text-muted-foreground text-xs/relaxed">{description}</p>
        ) : null}
      </header>
      <div className="min-w-0">{children}</div>
    </section>
  )
}
