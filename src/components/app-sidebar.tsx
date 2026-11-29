import { SidebarResizeHandle } from "@/components/app/sidebar-resize-handle"
import {
  type SidebarCycle,
  SidebarTree,
  type SidebarTreeTeam,
  type SidebarTreeWorkspace,
  type SidebarView,
} from "@/components/app/sidebar-tree"
import { NavUser } from "@/components/nav-user"
import { TeamSwitcher } from "@/components/team-switcher"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar"
import type { SidebarResizeResult } from "@/lib/preference-fields"

export interface AppSidebarProps {
  activeTeamId: string | null
  /** Whether the section or team subtree behind `key` is collapsed. */
  collapsed: (key: string) => boolean
  cyclesByTeam: Record<string, SidebarCycle[]>
  mineActive: boolean
  pathname: string
  sidebarCollapsed: boolean
  sidebarWidth: number
  teams: SidebarTreeTeam[]
  unreadCount: number
  userEmail: string
  userName: string
  views: SidebarView[]
  workspace: SidebarTreeWorkspace
  workspaces: SidebarTreeWorkspace[]
  onNavigate: () => void
  onSelectWorkspace: (workspaceId: string) => Promise<void>
  onSidebarResize: (result: SidebarResizeResult) => void
  onSidebarResizeCommit: (result: SidebarResizeResult) => void
  onSidebarResizeDragChange: (dragging: boolean) => void
  onToggle: (key: string) => void
}

/**
 * The shell's sidebar (shadcn sidebar-07, `collapsible="icon"`): header =
 * workspace switcher, content = the
 * `SidebarTree` and footer = user menu (account settings; workspace settings
 * live in the switcher). The collapse trigger sits in the page header, as in
 * the block. Width and collapsed
 * state are owned by the shell (persisted as `sidebar.width` /
 * `sidebar.collapsed`, DJA-310) and arrive here as props; the resize handle
 * previews through `onSidebarResize` and persists through
 * `onSidebarResizeCommit`.
 */
export function AppSidebar(props: AppSidebarProps) {
  const { setOpenMobile } = useSidebar()
  const onNavigate = () => {
    setOpenMobile(false)
    props.onNavigate()
  }
  return (
    // Ends above the app footer (40px), which spans the whole width.
    <Sidebar className="bottom-10 h-auto" collapsible="icon">
      <SidebarHeader>
        <TeamSwitcher
          onSelectWorkspace={props.onSelectWorkspace}
          workspace={props.workspace}
          workspaces={props.workspaces}
        />
      </SidebarHeader>
      <SidebarContent>
        <SidebarTree
          activeTeamId={props.activeTeamId}
          collapsed={props.collapsed}
          cyclesByTeam={props.cyclesByTeam}
          mineActive={props.mineActive}
          onNavigate={onNavigate}
          onToggle={props.onToggle}
          pathname={props.pathname}
          teams={props.teams}
          unreadCount={props.unreadCount}
          views={props.views}
        />
      </SidebarContent>
      <SidebarFooter>
        <NavUser userEmail={props.userEmail} userName={props.userName} />
      </SidebarFooter>
      <SidebarResizeHandle
        collapsed={props.sidebarCollapsed}
        onCommit={props.onSidebarResizeCommit}
        onDragChange={props.onSidebarResizeDragChange}
        onResize={props.onSidebarResize}
        width={props.sidebarWidth}
      />
    </Sidebar>
  )
}
