import type { SidebarView } from "@/components/app/sidebar-tree"
import { AppLink } from "@/components/nav-main"
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar"
import LayoutGridIcon from "~icons/tabler/layout-grid"
import ListIcon from "~icons/tabler/list"

/** A saved view in the sidebar: the saved layout's glyph and the name. */
export function ViewNavItem({
  active,
  onNavigate,
  view,
}: {
  active: boolean
  onNavigate: () => void
  view: SidebarView
}) {
  const Icon = view.query.layout === "board" ? LayoutGridIcon : ListIcon
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        render={
          <AppLink
            data-testid="sidebar-view"
            data-visibility={view.visibility}
            onClick={onNavigate}
            params={{ viewId: view.id }}
            search={{}}
            title={view.description || undefined}
            to="/views/$viewId"
          />
        }
        tooltip={view.name}
      >
        <Icon />
        <span className="truncate">{view.name}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}
