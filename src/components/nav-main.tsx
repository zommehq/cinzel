import { Link } from "@tanstack/react-router"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import { cn } from "@/lib/utils"
import ChevronRightIcon from "~icons/tabler/chevron-right"

/** An `unplugin-icons` component. */
export type NavIcon = React.ComponentType<React.SVGProps<SVGSVGElement>>

/**
 * `Link` with a loose `to`/`search`/`params`: the sidebar links to dozens of
 * routes with their own search shapes, so one structural prop set replaces a
 * union of literals. The destinations are still checked at runtime by the
 * router.
 */
export const AppLink = Link as unknown as React.ComponentType<
  React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    "data-testid"?: string
    params?: Record<string, string>
    preload?: false | "intent"
    search?: Record<string, unknown>
    to: string
  }
>

export interface NavLinkItem {
  active: boolean
  /** A count at the end of the row (the inbox's unread notifications). */
  badge?: { count: number; label: string }
  icon?: NavIcon
  label: string
  search?: Record<string, unknown>
  testId?: string
  to: string
}

/** One 36px sidebar row linking to a route; collapses to its icon. */
export function NavLink({
  item,
  onNavigate,
  className,
}: {
  className?: string
  item: NavLinkItem
  onNavigate: () => void
}) {
  const Icon = item.icon
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        className={className}
        isActive={item.active}
        render={
          <AppLink
            aria-label={item.label}
            data-testid={item.testId}
            onClick={onNavigate}
            search={item.search}
            to={item.to}
          />
        }
        tooltip={item.label}
      >
        {Icon ? <Icon /> : <span className="size-4" />}
        <span className="truncate">{item.label}</span>
      </SidebarMenuButton>
      {item.badge ? (
        <SidebarMenuBadge
          aria-label={item.badge.label}
          data-testid="inbox-badge"
          role="status"
        >
          {item.badge.count}
        </SidebarMenuBadge>
      ) : null}
    </SidebarMenuItem>
  )
}

/**
 * `NavMain({ items, onNavigate })`: a flat group of links (dashboard, inbox
 * with its unread count, My issues, All issues).
 */
export function NavMain({
  items,
  onNavigate,
}: {
  items: readonly NavLinkItem[]
  onNavigate: () => void
}) {
  return (
    <SidebarGroup>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <NavLink
              item={item}
              key={item.to + item.label}
              onNavigate={onNavigate}
            />
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}

/**
 * A collapsible group (Workspace, Favorites, Your teams): a `Collapsible`
 * whose trigger is the 32px sentence case group label, with the chevron at
 * the row's end. `open` is controlled by the persisted state and the panel
 * is not mounted while collapsed (no `keepMounted`), so SSR already paints
 * the persisted state; the trigger carries `aria-expanded`/`aria-controls`.
 * The `Collapsible` parts stamp their own `data-slot` on the element they
 * render, so the sidebar parts restate theirs (also in `sidebar-tree.tsx`).
 */
export function NavSection({
  children,
  collapsed,
  label,
  onToggle,
  testId,
}: {
  children: React.ReactNode
  collapsed: boolean
  label: string
  onToggle: () => void
  testId: string
}) {
  return (
    <Collapsible
      onOpenChange={() => onToggle()}
      open={!collapsed}
      render={
        <SidebarGroup
          className="group/section"
          data-slot="sidebar-group"
          data-collapsed={collapsed ? "" : undefined}
          data-testid={testId}
        />
      }
    >
      <SidebarGroupLabel
        className="w-full gap-1 text-left hover:text-foreground"
        render={<CollapsibleTrigger />}
      >
        <span className="truncate">{label}</span>
        <ChevronRightIcon
          className={cn(
            // At the row's end, in the same column as the team chevrons.
            "ml-auto shrink-0 transition-transform",
            collapsed ? undefined : "rotate-90",
          )}
        />
      </SidebarGroupLabel>
      <CollapsibleContent
        render={<SidebarGroupContent data-slot="sidebar-group-content" />}
      >
        <SidebarMenu>{children}</SidebarMenu>
      </CollapsibleContent>
    </Collapsible>
  )
}
