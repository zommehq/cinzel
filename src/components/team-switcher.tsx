import { useState } from "react"
import { useSettingsNavigation } from "@/components/app/settings/navigation"
import { userMenuLabels } from "@/components/app/user-menu-labels"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { useI18n } from "@/lib/i18n/context"
import { isWorkspaceRole } from "@/lib/roles"
import { useKeyPlatform, useShortcutMode } from "@/lib/shortcut-mode-context"
import { formatShortcut, pressedShortcut } from "@/lib/shortcuts"
import PlusIcon from "~icons/tabler/plus"
import ChevronsUpDownIcon from "~icons/tabler/selector"
import SettingsIcon from "~icons/tabler/settings"

export interface SwitcherWorkspace {
  id: string
  name: string
  role: string
  slug?: string | null
}

/**
 * `TeamSwitcher({ workspace, workspaces, onSelectWorkspace })`
 * (sidebar-07 switcher, workspaces instead of teams). The trigger is the
 * ACTIVE WORKSPACE (mark, name and role; DJA-288); the menu lists the workspaces
 * with `G 1`…`G 9` (the chord, with the menu closed; the bare digit while it
 * is open), the current one checked, and a "create workspace" action that
 * opens the workspace settings. Workspaces past the ninth get no hint.
 * Picking another workspace calls `onSelectWorkspace(id)`, which switches
 * the context and navigates to the new slug. The signed-in user is shown
 * only by the user menu in the sidebar footer.
 */
/** The workspace's mark in the switcher: its first letter. */
function workspaceInitial(name: string) {
  return name.trim().charAt(0).toUpperCase() || "?"
}

export function TeamSwitcher({
  onSelectWorkspace,
  workspace,
  workspaces,
}: {
  onSelectWorkspace: (workspaceId: string) => Promise<void>
  workspace: SwitcherWorkspace
  workspaces: readonly SwitcherWorkspace[]
}) {
  const keyPlatform = useKeyPlatform()
  const { mode } = useShortcutMode()
  const { isMobile } = useSidebar()
  const { t } = useI18n()
  const { open: openSettings } = useSettingsNavigation()
  const labels = userMenuLabels(workspace)
  const [open, setOpen] = useState(false)

  const select = (id: string) => {
    if (id === workspace.id) return
    void onSelectWorkspace(id)
  }

  // The hint of position `index` (1-based): the chord's `g` + digit, in the
  // user's shortcut mode; positions past nine and the `off` mode show none.
  const hint = (index: number) =>
    index >= 9 || mode === "off"
      ? null
      : formatShortcut(`g ${index + 1}`, mode, keyPlatform)

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu onOpenChange={setOpen} open={open}>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                aria-label={labels.label}
                className="data-open:bg-sidebar-accent data-open:text-sidebar-accent-foreground"
                data-testid="workspace-switcher"
                size="lg"
                // Mobile: no tooltip. Its content is hidden in the drawer
                // anyway, and an open tooltip (from the drawer's initial or a
                // click focus) swallows the drawer's Escape and reopens
                // whenever focus lands back on the trigger.
                tooltip={isMobile ? undefined : labels.label}
              />
            }
          >
            <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary font-medium text-sidebar-primary-foreground">
              {workspaceInitial(labels.label)}
            </div>
            <div className="grid flex-1 text-left leading-tight">
              <span className="truncate font-medium">{labels.label}</span>
              {isWorkspaceRole(workspace.role) ? (
                <span className="truncate text-muted-foreground">
                  {t(`roles.${workspace.role}`)}
                </span>
              ) : null}
            </div>
            <ChevronsUpDownIcon className="ml-auto" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="w-64"
            onKeyDown={(event) => {
              // An open menu owns its keys (the global dispatcher skips
              // them); the bare digit is the chord's second key: `G 2` and
              // `2` give the same result while the menu is open.
              const pressed = pressedShortcut(event)
              if (!pressed || !/^[1-9]$/.test(pressed)) return
              const target = workspaces[Number(pressed) - 1]
              if (!target) return
              event.preventDefault()
              setOpen(false)
              select(target.id)
            }}
            side={isMobile ? "bottom" : "right"}
            sideOffset={4}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t("nav.workspaces")}</DropdownMenuLabel>
              {workspaces.map((item, index) => (
                <DropdownMenuItem key={item.id} onClick={() => select(item.id)}>
                  <Avatar size="sm">
                    <AvatarFallback name={item.name} seed={item.id} />
                  </Avatar>
                  <span className="grid min-w-0 flex-1 text-left">
                    <span className="truncate">{item.name}</span>
                    {isWorkspaceRole(item.role) ? (
                      <span className="truncate text-muted-foreground">
                        {t(`roles.${item.role}`)}
                      </span>
                    ) : null}
                  </span>
                  {item.id === workspace.id ? (
                    <span className="sr-only">{t("nav.currentWorkspace")}</span>
                  ) : null}
                  {hint(index) !== null ? (
                    <DropdownMenuShortcut
                      className="flex max-w-20 min-w-0 shrink gap-1"
                      data-testid="workspace-switcher-shortcut"
                    >
                      <span className="shrink-0">{hint(index)}</span>
                    </DropdownMenuShortcut>
                  ) : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem
                data-testid="workspace-settings"
                onClick={() => void openSettings("workspace")}
              >
                <SettingsIcon />
                {t("nav.workspaceSettings")}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void openSettings("workspace")}>
                <PlusIcon />
                {t("settings.createWorkspace")}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
