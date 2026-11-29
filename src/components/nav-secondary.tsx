import { AppLink, type NavIcon } from "@/components/nav-main"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"

export interface NavSecondaryItem {
  active: boolean
  icon: NavIcon
  label: string
  to: string
}

/**
 * `NavSecondary({ items, onNavigate })`: the secondary links pinned above
 * the user menu (Settings). Always a visible link, never inside a menu.
 */
export function NavSecondary({
  items,
  onNavigate,
}: {
  items: readonly NavSecondaryItem[]
  onNavigate: () => void
}) {
  return (
    <SidebarGroup className="mt-auto">
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.to}>
              <SidebarMenuButton
                isActive={item.active}
                render={<AppLink onClick={onNavigate} to={item.to} />}
                tooltip={item.label}
              >
                <item.icon />
                <span>{item.label}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
