import { Link, useLocation } from "@tanstack/react-router"
import { Fragment } from "react"
import { AssistantContextTrigger } from "@/components/app/assistant-panel"
import { FavoriteToggle } from "@/components/app/favorite-toggle"
import { HeaderUtilities } from "@/components/app/header-utilities"
import { teamIconComponents } from "@/components/app/sidebar-tree"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import {
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Separator } from "@/components/ui/separator"
import { SidebarTrigger, useSidebar } from "@/components/ui/sidebar"
import { type FavoriteKind, isFavoritePageKey } from "@/lib/favorite-fields"
import { useI18n } from "@/lib/i18n/context"
import type { TeamColor, TeamIcon } from "@/lib/team-fields"
import { cn } from "@/lib/utils"
import FolderIcon from "~icons/tabler/folder"

/**
 * Destinations a crumb can navigate to. Each href is its own arm of
 * `PageHeaderCrumb`, so the params or search that route needs are required
 * and a wrong combination is a type error.
 */
type PageHeaderHref =
  | "/assistant"
  | "/cycles"
  | "/documents"
  | "/projects"
  | "/projects/$projectId"

/**
 * Shared text of one breadcrumb segment. A crumb with `color` is a team: it
 * gets the 16px colored mark of VP-042 in front of its name, with the team's
 * `icon` glyph (the sidebar's, 16px) or its initial when it has none.
 * `leading` is an extra 16px glyph (a project folder) and stays out of the
 * accessible name. The last crumb is the section title; the ones before it
 * are the scope (team, "My issues").
 */
type PageHeaderCrumbBase = {
  color?: TeamColor
  icon?: TeamIcon
  label: string
  /** 16px folder before the label. Decorative; not part of the name. */
  leading?: "folder"
}

/**
 * A crumb is either a link to one of the supported routes, with that route's
 * params, or plain text. There is no href without its target data.
 */
type PageHeaderCrumb = PageHeaderCrumbBase &
  (
    | {
        href: "/projects/$projectId"
        params: { projectId: string }
        search?: never
      }
    | {
        href: "/cycles"
        search: { team: string }
        params?: never
      }
    | {
        href: "/projects"
        params?: never
        search?: never
      }
    | {
        href: "/documents"
        params?: never
        search?: never
      }
    | {
        href: "/assistant"
        params?: never
        search?: never
      }
    | {
        href?: never
        params?: never
        search?: never
      }
  )

interface PageHeaderProps {
  /**
   * Right side: 28px icon buttons and discreet text actions
   * (filters, display, save view, list/board), in the consumer's order.
   */
  presence?: React.ReactNode
  actions?: React.ReactNode
  /** Record context, or "none" for the workspace; false on the chat page. */
  assistantContext?: string | false
  assistantTriggerTestId?: string
  className?: string
  /** Left side; rendered inside the page `h1`, last crumb is the title. */
  crumbs: readonly PageHeaderCrumb[]
  /** The `h1`, for pages that move focus to it (inbox). */
  headingRef?: React.Ref<HTMLHeadingElement>
  favorite?: { kind: FavoriteKind; targetId: string; testId?: string }
  /** Text buttons follow every global and page icon. */
  textActions?: React.ReactNode
  /**
   * Optional second line under the hairline: the page's `Tabs`
   * (Active/Backlog/All, All/Unread) or chips. Own hairline below.
   */
  tabs?: React.ReactNode
  /** Destructive actions follow the shared assistant trigger. */
  trailingActions?: React.ReactNode
}

const crumbLinkClass =
  "rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"

function CrumbContent({ crumb }: { crumb: PageHeaderCrumb }) {
  const TeamIconComponent = crumb.icon ? teamIconComponents[crumb.icon] : null
  return (
    <>
      {crumb.color ? (
        <Avatar
          aria-hidden="true"
          className="rounded-sm after:rounded-sm"
          data-icon={crumb.icon}
          data-slot="page-header-team-mark"
          size="xs"
        >
          <AvatarFallback className="rounded-sm font-bold" color={crumb.color}>
            {TeamIconComponent ? (
              <TeamIconComponent className="size-4" />
            ) : (
              crumb.label.charAt(0).toUpperCase()
            )}
          </AvatarFallback>
        </Avatar>
      ) : null}
      {crumb.leading === "folder" ? (
        <span
          aria-hidden="true"
          className="inline-flex size-4 shrink-0 items-center justify-center"
          data-slot="page-header-leading"
        >
          <FolderIcon
            className="size-4"
            data-testid="issue-header-project-icon"
          />
        </span>
      ) : null}
      <span className="min-w-0 truncate">{crumb.label}</span>
    </>
  )
}

function CrumbLink({
  children,
  className,
  crumb,
}: {
  children: React.ReactNode
  className: string
  crumb: Extract<PageHeaderCrumb, { href: PageHeaderHref }>
}) {
  switch (crumb.href) {
    case "/projects/$projectId":
      return (
        <Link
          activeOptions={{ exact: true }}
          className={className}
          params={{ projectId: crumb.params.projectId }}
          to="/projects/$projectId"
        >
          {children}
        </Link>
      )
    case "/cycles":
      return (
        <Link
          activeOptions={{ exact: true }}
          className={className}
          search={{ team: crumb.search.team }}
          to="/cycles"
        >
          {children}
        </Link>
      )
    case "/projects":
    case "/documents":
    case "/assistant":
      return (
        <Link
          activeOptions={{ exact: true }}
          className={className}
          to={crumb.href}
        >
          {children}
        </Link>
      )
  }
}

function isLinked(
  crumb: PageHeaderCrumb,
): crumb is Extract<PageHeaderCrumb, { href: PageHeaderHref }> {
  return crumb.href !== undefined
}

/**
 * The page header inside the inset panel (`header-40`, VP-041…VP-043): one
 * 40px strip with the breadcrumb on the left and the utility actions on the
 * right, a hairline below, and an optional row of tabs under it.
 *
 * Global search, new issue, favorite and ✨ precede page icons and text actions.
 * It uses the page's record context, or "none" for a workspace conversation;
 * the assistant chat page disables it.
 *
 * The breadcrumb is the page `h1`: the shadcn `BreadcrumbList` sits inside
 * it, so the accessible name reads "Platform Issues" and screen readers still
 * land on a single heading. There is no `Breadcrumb` `nav` around it: a
 * landmark inside the heading would drop the crumbs from its name. The
 * separator is decorative. The title prefers 160px and
 * truncates sooner when the column is narrower. Actions and tabs wrap inside
 * the header's own width so the bar never scrolls horizontally. A single line
 * stays 48px; a wrapped line grows.
 *
 * The block (bar and tabs) is sticky at the top of the shell's scrolling
 * viewport, opaque on the page background, so the content scrolls under it.
 * It stays in normal flow: the rows below start after it and long lists
 * (`VirtualList`) measure their offset as before.
 */
function PageHeader({
  presence,
  actions,
  assistantContext = "none",
  assistantTriggerTestId,
  className,
  crumbs,
  headingRef,
  favorite,
  textActions,
  tabs,
  trailingActions,
}: PageHeaderProps) {
  const { pathname } = useLocation()
  const pageKey = pathname.slice(1)
  const currentFavorite =
    favorite ??
    (isFavoritePageKey(pageKey)
      ? { kind: "page" as const, targetId: pageKey }
      : undefined)
  return (
    <div
      className={cn(
        "sticky top-0 z-10 min-w-0 shrink-0 bg-background",
        className,
      )}
      data-slot="page-header"
    >
      <header className="flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-border border-b px-3 py-1 sm:py-0">
        <PageHeaderSidebarTrigger />
        <h1
          className="flex min-w-0 flex-1 basis-40 items-center truncate text-xs/relaxed outline-none"
          data-slot="page-header-crumbs"
          ref={headingRef}
          tabIndex={headingRef ? -1 : undefined}
        >
          <BreadcrumbList className="min-w-0 flex-nowrap">
            {crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1
              const crumbClass = cn(
                "flex min-w-0 items-center gap-1.5",
                last ? "font-medium text-foreground" : "text-muted-foreground",
              )
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: crumbs are positional
                <Fragment key={index}>
                  {index > 0 ? (
                    <BreadcrumbSeparator
                      className="shrink-0"
                      data-slot="page-header-separator"
                    />
                  ) : null}
                  <BreadcrumbItem className="min-w-0">
                    {isLinked(crumb) ? (
                      <BreadcrumbLink
                        className={cn(crumbClass, crumbLinkClass)}
                        render={(props) => (
                          <CrumbLink
                            className={props.className ?? ""}
                            crumb={crumb}
                          >
                            {props.children}
                          </CrumbLink>
                        )}
                      >
                        <CrumbContent crumb={crumb} />
                      </BreadcrumbLink>
                    ) : last ? (
                      // The preset's `BreadcrumbPage` is a disabled
                      // `role="link"`; here it is plain text inside the
                      // heading (`aria-current` keeps it generic), not a
                      // fake link next to the real sidebar links.
                      <BreadcrumbPage
                        aria-disabled="false"
                        className={crumbClass}
                        role="none"
                      >
                        <CrumbContent crumb={crumb} />
                      </BreadcrumbPage>
                    ) : (
                      <span className={crumbClass}>
                        <CrumbContent crumb={crumb} />
                      </span>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              )
            })}
          </BreadcrumbList>
        </h1>
        {presence ||
        actions ||
        assistantContext !== false ||
        trailingActions ||
        textActions ||
        currentFavorite ? (
          <div
            className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1"
            data-slot="page-header-actions"
          >
            {presence}
            <HeaderUtilities />
            {currentFavorite ? <FavoriteToggle {...currentFavorite} /> : null}
            {assistantContext !== false ? (
              <AssistantContextTrigger
                context={assistantContext}
                data-assistant-trigger=""
                data-testid={assistantTriggerTestId}
              />
            ) : null}
            {actions}
            {trailingActions}
            {textActions}
          </div>
        ) : null}
      </header>
      {tabs ? (
        <div
          className="flex min-h-12 min-w-0 flex-wrap items-center border-border border-b px-3 [&_[data-slot=tabs-list]]:h-auto [&_[data-slot=tabs-list]]:min-h-8 [&_[data-slot=tabs-list]]:max-w-full [&_[data-slot=tabs-list]]:flex-wrap"
          data-slot="page-header-tabs"
        >
          {tabs}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The sidebar-07 trigger in front of the breadcrumb (from `md` up; below it
 * the mobile strip opens the drawer). It drives the shell's persisted
 * collapsed state through the provider's `onOpenChange`.
 */
function PageHeaderSidebarTrigger() {
  const { t } = useI18n()
  const { isMobile, state } = useSidebar()
  if (isMobile) return null
  return (
    <>
      <SidebarTrigger
        aria-label={
          state === "collapsed"
            ? t("nav.expandSidebar")
            : t("nav.collapseSidebar")
        }
        className="-ml-1 [&_svg:not([class*='size-'])]:size-4"
        data-testid="sidebar-collapse-toggle"
      />
      <Separator
        className="mr-1 data-vertical:h-4 data-vertical:self-auto"
        orientation="vertical"
      />
    </>
  )
}

export type { PageHeaderCrumb, PageHeaderHref, PageHeaderProps }
export { PageHeader }
