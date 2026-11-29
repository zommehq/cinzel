import { useMemo } from "react"
import { cycleLabel } from "@/components/app/cycle-progress"
import { useFavorites } from "@/components/app/favorite-toggle"
import type { NavIcon, NavLinkItem } from "@/components/nav-main"
import { AppLink, NavMain, NavSection } from "@/components/nav-main"
import { ViewNavItem } from "@/components/nav-projects"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar"
import { cycleState, todayIsoDate } from "@/lib/cycle-fields"
import type { FavoritePageKey } from "@/lib/favorite-fields"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import {
  sidebarSectionKey,
  teamCyclesKey,
  teamSectionKey,
} from "@/lib/preference-fields"
import {
  defaultTeamIcon,
  isTeamColor,
  isTeamIcon,
  type TeamColor,
  type TeamIcon,
  teamColor,
} from "@/lib/team-fields"
import { cn } from "@/lib/utils"
import type { listCyclesFn, listViewsFn } from "@/server/fns"
import ActivityIcon from "~icons/tabler/activity"
import BoxIcon from "~icons/tabler/box"
import BugIcon from "~icons/tabler/bug"
import CalendarIcon from "~icons/tabler/calendar"
import ChevronRightIcon from "~icons/tabler/chevron-right"
import CodeIcon from "~icons/tabler/code"
import CompassIcon from "~icons/tabler/compass"
import FileTextIcon from "~icons/tabler/file-text"
import FlaskConicalIcon from "~icons/tabler/flask"
import FolderIcon from "~icons/tabler/folder"
import GaugeIcon from "~icons/tabler/gauge"
import GitBranchIcon from "~icons/tabler/git-branch"
import InboxIcon from "~icons/tabler/inbox"
import LayoutGridIcon from "~icons/tabler/layout-grid"
import ListIcon from "~icons/tabler/list"
import ListTreeIcon from "~icons/tabler/list-tree"
import PaletteIcon from "~icons/tabler/palette"
import RocketIcon from "~icons/tabler/rocket"
import ShieldIcon from "~icons/tabler/shield"
import SparklesIcon from "~icons/tabler/sparkles"
import StarIcon from "~icons/tabler/star"
import StarOffIcon from "~icons/tabler/star-off"
import CircleUserIcon from "~icons/tabler/user-circle"
import UsersIcon from "~icons/tabler/users"

/**
 * The body of the app sidebar as a tree (VP-037…VP-040): quick links, then
 * collapsible sections in sentence case — Workspace, Your teams —
 * with each team painted with its icon and color and opened into its own
 * subtree (issues, intake, cycles with the current and next one, projects,
 * the team's views). The shell owns the data and the collapse state
 * (persisted per user through `user_preference`); this file only renders.
 * While the sidebar is an icon rail (`useSidebar().state === "collapsed"`)
 * the sections disappear and every destination is one icon link.
 * The header (workspace switcher), the footer (user menu) and the resize
 * handle live in `app-sidebar.tsx`.
 */

export interface SidebarTreeTeam {
  /** A `teamColors` entry; anything else falls back to the id's hash. */
  color: string
  /** A `teamIcons` entry; anything else falls back to `defaultTeamIcon`. */
  icon: string
  id: string
  key: string
  name: string
}

export interface SidebarTreeWorkspace {
  id: string
  name: string
  role: string
  slug?: string | null
}

export type SidebarView = Awaited<ReturnType<typeof listViewsFn>>[number]
export type SidebarCycle = Awaited<ReturnType<typeof listCyclesFn>>[number]

/**
 * The icon, translated label key and route of every page a user can pin to
 * the favorites bar (`APP_SECTIONS`). The sidebar rows and the bar's page
 * chips both read it, so a page looks the same in both places.
 */
export const favoritePageNav: Record<
  FavoritePageKey,
  {
    icon: NavIcon
    labelKey: MessageKey
    search?: Record<string, unknown>
    to: string
  }
> = {
  activity: { icon: ActivityIcon, labelKey: "nav.activity", to: "/activity" },
  assistant: {
    icon: SparklesIcon,
    labelKey: "nav.assistant",
    to: "/assistant",
  },
  board: { icon: LayoutGridIcon, labelKey: "nav.board", to: "/board" },
  cycles: { icon: CalendarIcon, labelKey: "nav.cycles", to: "/cycles" },
  dashboard: { icon: GaugeIcon, labelKey: "nav.dashboard", to: "/dashboard" },
  documents: {
    icon: FileTextIcon,
    labelKey: "nav.documents",
    to: "/documents",
  },
  inbox: { icon: InboxIcon, labelKey: "nav.inbox", to: "/inbox" },
  initiatives: {
    icon: CompassIcon,
    labelKey: "nav.initiatives",
    to: "/initiatives",
  },
  intakes: { icon: InboxIcon, labelKey: "nav.intakes", to: "/intakes" },
  "intakes/new": {
    icon: InboxIcon,
    labelKey: "intakes.new",
    to: "/intakes/new",
  },
  issues: {
    icon: ListIcon,
    labelKey: "nav.allIssues",
    search: {},
    to: "/issues",
  },
  "my-issues": {
    icon: CircleUserIcon,
    labelKey: "nav.myIssues",
    to: "/my-issues",
  },
  projects: { icon: FolderIcon, labelKey: "nav.projects", to: "/projects" },
  roadmap: { icon: GitBranchIcon, labelKey: "nav.roadmap", to: "/roadmap" },
  views: {
    icon: ListTreeIcon,
    labelKey: "views.title",
    search: {},
    to: "/views",
  },
}

/** The team's own views (`visibility = team`), favorites included. */
export function teamViews(views: readonly SidebarView[], teamId: string) {
  return views.filter(
    (view) => view.visibility === "team" && view.teamId === teamId,
  )
}

/**
 * The cycle running today and the next one to start, from a team's cycles
 * (any order). `today` is a `YYYY-MM-DD` string so the caller picks the
 * calendar day; ties on the start date fall to the lower number.
 */
export function sidebarCycles(
  cycles: readonly SidebarCycle[],
  today: string = todayIsoDate(),
): { current: SidebarCycle | null; next: SidebarCycle | null } {
  let current: SidebarCycle | null = null
  let next: SidebarCycle | null = null
  for (const cycle of cycles) {
    const state = cycleState(cycle, today)
    if (state === "active") {
      if (!current || cycle.number < current.number) current = cycle
    } else if (state === "upcoming") {
      if (
        !next ||
        cycle.startDate < next.startDate ||
        (cycle.startDate === next.startDate && cycle.number < next.number)
      ) {
        next = cycle
      }
    }
  }
  return { current, next }
}

/** The icon component behind each `teamIcons` name. */
export const teamIconComponents: Record<TeamIcon, NavIcon> = {
  box: BoxIcon,
  bug: BugIcon,
  code: CodeIcon,
  flask: FlaskConicalIcon,
  palette: PaletteIcon,
  rocket: RocketIcon,
  shield: ShieldIcon,
  users: UsersIcon,
}

function isPathActive(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`)
}

/**
 * The team's 16px `rounded-sm` badge (VP-039): its palette color as the
 * fill, its icon in the tone `avatarColorClass` pairs with that hue.
 * Unknown values (a build ahead of the catalog) fall back to the hashed
 * color and the default icon instead of an unpainted square.
 */
export function TeamGlyph({
  className,
  team,
}: {
  className?: string
  team: Pick<SidebarTreeTeam, "color" | "icon" | "id">
}) {
  const color: TeamColor = isTeamColor(team.color)
    ? team.color
    : teamColor(team.id)
  const icon: TeamIcon = isTeamIcon(team.icon) ? team.icon : defaultTeamIcon
  const Icon = teamIconComponents[icon]
  return (
    <Avatar
      aria-hidden="true"
      className={cn("rounded-sm after:rounded-sm", className)}
      data-color={color}
      data-icon={icon}
      data-slot="team-glyph"
      size="xs"
    >
      <AvatarFallback className="rounded-sm" color={color}>
        <Icon className="size-4" />
      </AvatarFallback>
    </Avatar>
  )
}

/** Props the shell hands to the tree (accessors are plain values here). */
export interface SidebarTreeProps {
  activeTeamId: string | null
  /** Whether the section or team subtree behind `key` is collapsed. */
  collapsed: (key: string) => boolean
  /** Cycles per team id, present once loaded (see the shell). */
  cyclesByTeam: Record<string, SidebarCycle[]>
  mineActive: boolean
  pathname: string
  teams: SidebarTreeTeam[]
  unreadCount: number
  views: SidebarView[]
  onNavigate: () => void
  onToggle: (key: string) => void
}

export function SidebarTree(props: SidebarTreeProps) {
  const { t } = useI18n()
  const { isMobile, state } = useSidebar()
  const rail = state === "collapsed" && !isMobile
  const { activeTeamId, mineActive, pathname, teams, unreadCount } = props
  const onIssues = isPathActive(pathname, "/issues")
  const workspaceKey = sidebarSectionKey("workspace")
  const teamsKey = sidebarSectionKey("teams")

  const pageItem = (
    page: FavoritePageKey,
    active: boolean,
    extra: Partial<PageLinkItem> = {},
  ): PageLinkItem => {
    const nav = favoritePageNav[page]
    return {
      active,
      icon: nav.icon,
      label: t(nav.labelKey),
      page,
      search: nav.search,
      to: nav.to,
      ...extra,
    }
  }
  const inboxLabel =
    unreadCount > 0
      ? `${t("nav.inbox")}: ${t("inbox.badgeAria", { count: unreadCount })}`
      : t("nav.inbox")
  const quick: PageLinkItem[] = [
    pageItem("dashboard", isPathActive(pathname, "/dashboard")),
    pageItem("inbox", isPathActive(pathname, "/inbox"), {
      badge:
        unreadCount > 0 && !rail
          ? {
              count: unreadCount,
              label: t("inbox.badgeAria", { count: unreadCount }),
            }
          : undefined,
      label: rail ? inboxLabel : t("nav.inbox"),
    }),
    pageItem("my-issues", isPathActive(pathname, "/my-issues")),
    pageItem("issues", onIssues && !mineActive && !activeTeamId),
  ]
  const workspaceItems: PageLinkItem[] = [
    pageItem("board", isPathActive(pathname, "/board"), {
      search: { team: activeTeamId ?? teams[0]?.id },
    }),
    pageItem("initiatives", isPathActive(pathname, "/initiatives")),
    pageItem("roadmap", isPathActive(pathname, "/roadmap")),
    pageItem(
      "projects",
      isPathActive(pathname, "/projects") &&
        !teams.some((team) => team.id === activeTeamId),
    ),
    pageItem("documents", isPathActive(pathname, "/documents")),
    pageItem("assistant", isPathActive(pathname, "/assistant")),
    pageItem("activity", isPathActive(pathname, "/activity")),
    pageItem("views", isPathActive(pathname, "/views")),
  ]

  if (rail) {
    return (
      <>
        <NavMain
          items={[...quick, ...workspaceItems]}
          onNavigate={props.onNavigate}
        />
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {teams.map((team) => (
                <TeamRailItem
                  active={activeTeamId === team.id}
                  key={team.id}
                  onNavigate={props.onNavigate}
                  team={team}
                />
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </>
    )
  }

  return (
    <div className="flex flex-col gap-4 py-1">
      <SidebarGroup>
        <SidebarGroupContent>
          <SidebarMenu>
            {quick.map((item) => (
              <PageRow
                item={item}
                key={item.page}
                onNavigate={props.onNavigate}
              />
            ))}
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
      <NavSection
        collapsed={props.collapsed(workspaceKey)}
        label={t("nav.workspace")}
        onToggle={() => props.onToggle(workspaceKey)}
        testId="sidebar-workspace"
      >
        {workspaceItems.map((item) => (
          <PageRow item={item} key={item.page} onNavigate={props.onNavigate} />
        ))}
      </NavSection>
      <NavSection
        collapsed={props.collapsed(teamsKey)}
        label={t("nav.teams")}
        onToggle={() => props.onToggle(teamsKey)}
        testId="sidebar-teams"
      >
        {teams.map((team) => (
          <TeamTree
            activeTeamId={activeTeamId}
            collapsed={props.collapsed(teamSectionKey(team.id))}
            cycles={props.cyclesByTeam[team.id]}
            cyclesCollapsed={props.collapsed(teamCyclesKey(team.id))}
            key={team.id}
            onNavigate={props.onNavigate}
            onToggle={() => props.onToggle(teamSectionKey(team.id))}
            onToggleCycles={() => props.onToggle(teamCyclesKey(team.id))}
            pathname={pathname}
            team={team}
            views={teamViews(props.views, team.id)}
          />
        ))}
      </NavSection>
    </div>
  )
}

/** A sidebar link to one of the pages the favorites bar can hold. */
type PageLinkItem = NavLinkItem & { page: FavoritePageKey }

/**
 * A link row for a page: right click (or the context-menu key) opens a menu
 * that pins the page to the favorites bar or takes it off.
 */
function PageRow({
  item,
  onNavigate,
}: {
  item: PageLinkItem
  onNavigate: () => void
}) {
  const { t } = useI18n()
  const favorites = useFavorites()
  const on = favorites.has("page", item.page)
  const Icon = item.icon
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={<SidebarMenuItem data-testid={`sidebar-page-${item.page}`} />}
      >
        <SidebarMenuButton
          isActive={item.active}
          render={
            <AppLink
              data-testid={item.testId}
              onClick={onNavigate}
              search={item.search}
              to={item.to}
            />
          }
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
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem
          data-testid="sidebar-page-favorite"
          onClick={() => void favorites.toggle("page", item.page)}
        >
          {on ? <StarOffIcon /> : <StarIcon />}
          {on ? t("favorites.remove") : t("favorites.add")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

function TeamRailItem({
  active,
  onNavigate,
  team,
}: {
  active: boolean
  onNavigate: () => void
  team: SidebarTreeTeam
}) {
  const label = `${team.key} · ${team.name}`
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        aria-label={label}
        isActive={active}
        render={
          <AppLink
            onClick={onNavigate}
            search={{ team: team.id }}
            to="/issues"
          />
        }
        tooltip={label}
      >
        <TeamGlyph team={team} />
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

/**
 * One team: a row with the team's colored glyph that opens its issues, a
 * chevron that folds the subtree, and the subtree hanging from a vertical
 * guide — Issues, Intake, Cycles (folding into the current and the next
 * one), Projects, and the team's saved views. A row only reads as active
 * while folded over the active child, so the highlight is never doubled.
 */
function TeamTree({
  activeTeamId,
  collapsed,
  cycles,
  cyclesCollapsed,
  onNavigate,
  onToggle,
  onToggleCycles,
  pathname,
  team,
  views,
}: {
  activeTeamId: string | null
  collapsed: boolean
  /** `undefined` until the shell has loaded this team's cycles. */
  cycles: SidebarCycle[] | undefined
  cyclesCollapsed: boolean
  onNavigate: () => void
  onToggle: () => void
  onToggleCycles: () => void
  pathname: string
  team: SidebarTreeTeam
  views: SidebarView[]
}) {
  const { t } = useI18n()
  const scoped = activeTeamId === team.id
  const issuesActive = scoped && isPathActive(pathname, "/issues")
  const intakesActive = scoped && isPathActive(pathname, "/intakes")
  const cyclesListActive = scoped && pathname === "/cycles"
  const projectsActive = scoped && pathname === "/projects"
  const cycleActive = (cycleId: string) => pathname === `/cycles/${cycleId}`
  const highlights = useMemo(() => sidebarCycles(cycles ?? []), [cycles])
  const highlightActive = [highlights.current, highlights.next].some(
    (cycle) => cycle !== null && cycleActive(cycle.id),
  )
  const viewActive = views.some((view) =>
    isPathActive(pathname, `/views/${view.id}`),
  )
  const childActive =
    issuesActive ||
    intakesActive ||
    cyclesListActive ||
    highlightActive ||
    projectsActive ||
    viewActive
  return (
    <Collapsible
      onOpenChange={() => onToggle()}
      open={!collapsed}
      render={
        <SidebarMenuItem
          data-slot="sidebar-menu-item"
          data-collapsed={collapsed ? "" : undefined}
          data-team-id={team.id}
          data-testid="sidebar-team"
        />
      }
    >
      <SidebarMenuButton
        className={teamRowChevronHover}
        isActive={collapsed && childActive}
        render={
          <AppLink
            onClick={onNavigate}
            search={{ team: team.id }}
            to="/issues"
          />
        }
      >
        <TeamGlyph team={team} />
        <span className="truncate">
          {team.key} · {team.name}
        </span>
      </SidebarMenuButton>
      <FoldAction
        // The preset puts the action at right-1; right-1.5 centers the
        // chevron 16px from the row's end, the column of the section
        // chevrons (the group label's px-2 plus half its size-4 icon).
        className="right-1.5"
        collapseLabel={t("nav.collapseTeam", { team: team.name })}
        collapsed={collapsed}
        expandLabel={t("nav.expandTeam", { team: team.name })}
      />
      <CollapsibleContent
        render={
          // No right inset: the sub-rows end where the team row ends, so a
          // sub-row with a chevron (Cycles) covers it like the team row does.
          <SidebarMenuSub className="mr-0 pr-0" data-slot="sidebar-menu-sub" />
        }
      >
        <SubLink
          active={issuesActive}
          icon={ListIcon}
          label={t("nav.issues")}
          onNavigate={onNavigate}
          search={{ team: team.id }}
          to="/issues"
        />
        <SubLink
          active={intakesActive}
          icon={InboxIcon}
          label={t("nav.intakes")}
          onNavigate={onNavigate}
          search={{ team: team.id }}
          testId="sidebar-team-intakes"
          to="/intakes"
        />
        <Collapsible
          onOpenChange={() => onToggleCycles()}
          open={!cyclesCollapsed}
          render={
            <SidebarMenuSubItem
              data-slot="sidebar-menu-sub-item"
              data-collapsed={cyclesCollapsed ? "" : undefined}
              data-testid="sidebar-team-cycles"
            />
          }
        >
          <SubLink
            active={cyclesListActive || (cyclesCollapsed && highlightActive)}
            bare
            className={subRowChevronHover}
            icon={CalendarIcon}
            label={t("nav.cycles")}
            onNavigate={onNavigate}
            search={{ team: team.id }}
            to="/cycles"
          />
          <FoldAction
            // The sub-rows end at the team row's edge plus the sub-menu's
            // 1px translate: right-1.5 minus that pixel lands the chevron in
            // the team chevrons' column (right-1.5 of the team row). top-1
            // centers it on the 28px sub-row.
            className="top-1 right-1.5 -translate-x-px"
            collapseLabel={t("nav.collapseCycles", { team: team.name })}
            collapsed={cyclesCollapsed}
            expandLabel={t("nav.expandCycles", { team: team.name })}
          />
          {highlights.current !== null || highlights.next !== null ? (
            <CollapsibleContent
              render={
                <ul className="ml-4 flex flex-col gap-px border-border/60 border-l pl-1" />
              }
            >
              {highlights.current ? (
                <CycleNavItem
                  active={cycleActive(highlights.current.id)}
                  cycle={highlights.current}
                  label={t("cycle.current")}
                  onNavigate={onNavigate}
                />
              ) : null}
              {highlights.next ? (
                <CycleNavItem
                  active={cycleActive(highlights.next.id)}
                  cycle={highlights.next}
                  label={t("nav.nextCycle")}
                  onNavigate={onNavigate}
                />
              ) : null}
            </CollapsibleContent>
          ) : null}
        </Collapsible>
        <SubLink
          active={projectsActive}
          icon={FolderIcon}
          label={t("nav.projects")}
          onNavigate={onNavigate}
          search={{ team: team.id }}
          testId="sidebar-team-projects"
          to="/projects"
        />
        {views.map((view) => (
          <ViewNavItem
            active={isPathActive(pathname, `/views/${view.id}`)}
            key={view.id}
            onNavigate={onNavigate}
            view={view}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * A row's fold chevron sits over the row's link as a sibling, so the pointer
 * on the chevron leaves the link: these keep the link's hover background
 * while its own item holds a hovered chevron (`>`: not a nested row's).
 */
const teamRowChevronHover =
  "group-has-[>[data-slot=sidebar-menu-action]:hover]/menu-item:bg-sidebar-accent group-has-[>[data-slot=sidebar-menu-action]:hover]/menu-item:text-sidebar-accent-foreground"
const subRowChevronHover =
  "pr-8 group-has-[>[data-slot=sidebar-menu-action]:hover]/menu-sub-item:bg-sidebar-accent group-has-[>[data-slot=sidebar-menu-action]:hover]/menu-sub-item:text-sidebar-accent-foreground"

/**
 * The chevron that folds a subtree: the enclosing `Collapsible`'s trigger,
 * drawn as the row's `SidebarMenuAction` beside the link. It has no hover
 * background of its own: it is part of the row, not a separate button.
 */
function FoldAction({
  className,
  collapseLabel,
  collapsed,
  expandLabel,
}: {
  className?: string
  collapseLabel: string
  collapsed: boolean
  expandLabel: string
}) {
  return (
    <CollapsibleTrigger
      render={
        <SidebarMenuAction
          aria-label={collapsed ? expandLabel : collapseLabel}
          className={cn("hover:bg-transparent", className)}
          data-slot="sidebar-menu-action"
        />
      }
    >
      <ChevronRightIcon
        className={cn(
          "size-4 transition-transform",
          collapsed ? undefined : "rotate-90",
        )}
      />
    </CollapsibleTrigger>
  )
}

function SubLink({
  active,
  bare,
  className,
  icon: Icon,
  label,
  onNavigate,
  search,
  testId,
  to,
}: {
  active: boolean
  /** Inside a custom row: no list item wrapper. */
  bare?: boolean
  className?: string
  icon: NavIcon
  label: string
  onNavigate: () => void
  search?: Record<string, unknown>
  testId?: string
  to: string
}) {
  const button = (
    <SidebarMenuSubButton
      className={cn("min-w-0 flex-1", className)}
      isActive={active}
      render={
        <AppLink
          data-testid={testId}
          onClick={onNavigate}
          search={search}
          to={to}
        />
      }
    >
      <Icon />
      <span className="truncate">{label}</span>
    </SidebarMenuSubButton>
  )
  return bare ? button : <SidebarMenuSubItem>{button}</SidebarMenuSubItem>
}

/**
 * The current or next cycle under a team's "Cycles": only the state as the
 * label ("Current", "Next"), no icon slot; the cycle's own name stays in
 * the title so many cycles never clutter the sidebar.
 */
function CycleNavItem({
  active,
  cycle,
  label,
  onNavigate,
}: {
  active: boolean
  cycle: SidebarCycle
  label: string
  onNavigate: () => void
}) {
  const { t } = useI18n()
  return (
    <SidebarMenuSubItem>
      <SidebarMenuSubButton
        isActive={active}
        render={
          <AppLink
            data-testid="sidebar-cycle"
            onClick={onNavigate}
            params={{ cycleId: cycle.id }}
            search={{ team: cycle.teamId }}
            title={cycleLabel(cycle, t)}
            to="/cycles/$cycleId"
          />
        }
      >
        <span className="truncate">{label}</span>
      </SidebarMenuSubButton>
    </SidebarMenuSubItem>
  )
}
