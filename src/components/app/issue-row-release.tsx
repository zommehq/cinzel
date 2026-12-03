// Release-readiness presentation of the issue row (CIN-141). The row shows
// what the consumer hands it: the view loader fills `release` in another
// slice, the row itself never requests anything and never copies the prop —
// a new prop (filter, workspace or action change) replaces the old data on
// the render, and a block whose action stopped existing retires with it. The
// PR states, labels and the decision routes reuse the issue aside's grammar
// (`issue-github-pr-panel`, CIN-139) and the pending-decision row's routes:
// the cluster never decides anything itself, it only travels.

import { Link } from "@tanstack/react-router"
import type * as React from "react"
import { IconButton } from "@/components/app/icon-button"
import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useI18n } from "@/lib/i18n/context"
import type {
  GithubPrLinkView,
  GithubPrProjection,
} from "@/server/commands/github-pr"
import AlertTriangleIcon from "~icons/tabler/alert-triangle"
import ChecklistIcon from "~icons/tabler/checklist"
import ChevronDownIcon from "~icons/tabler/chevron-down"
import ClockIcon from "~icons/tabler/clock"
import GitPullRequestIcon from "~icons/tabler/git-pull-request"
import HourglassIcon from "~icons/tabler/hourglass"
import SparklesIcon from "~icons/tabler/sparkles"

/** One authorized decision the row can open: the run or the project page. */
export interface IssueReleaseDecision {
  id: string
  kind: "agent_draft" | "project_update"
  targetId: string
}

/** What the consumer delivers for one issue: the PR projection and the decisions. */
export interface IssueReleaseSummaryData {
  decisions: readonly IssueReleaseDecision[]
  github: GithubPrProjection
}

/**
 * The five presentation states. The mapping is the panel's (CIN-139): the
 * server's `quality` decides on a live link; without one, the absence of
 * `lastReadAt` waits and its presence reads fresh — never a timestamp
 * estimate. `none` and `unavailable` reveal nothing of the row and open no
 * URL; every available link — `awaiting` included — carries the authorized
 * canonical URL and opens the PR.
 */
export type IssueReleasePrState =
  | "awaiting"
  | "fresh"
  | "none"
  | "stale"
  | "unavailable"

export function releasePrState(
  github: GithubPrProjection,
): IssueReleasePrState {
  if (github === null) return "none"
  if (github.availability === "unavailable") return "unavailable"
  const quality = (
    github as GithubPrLinkView & {
      quality?: "awaiting" | "fresh" | "stale"
    }
  ).quality
  if (quality === "awaiting") return "awaiting"
  if (quality === "fresh" || quality === "stale") return quality
  return github.lastReadAt === null ? "awaiting" : "fresh"
}

/** The decision links carry the Inbox routes verbatim (pending-decision-row). */
function DecisionTargetLink({
  children,
  className,
  decision,
}: {
  children: React.ReactNode
  className: string
  decision: IssueReleaseDecision
}) {
  if (decision.kind === "agent_draft") {
    return (
      <Link
        className={className}
        params={{ runId: decision.targetId }}
        preload={false}
        to="/assistant/runs/$runId"
      >
        {children}
      </Link>
    )
  }
  return (
    <Link
      className={className}
      params={{ projectId: decision.targetId }}
      preload={false}
      to="/projects/$projectId"
    >
      {children}
    </Link>
  )
}

const decisionLabels = {
  agent_draft: "pendingDecision.agentDraft",
  project_update: "pendingDecision.projectUpdate",
} as const

const decisionIcons = {
  agent_draft: SparklesIcon,
  project_update: AlertTriangleIcon,
} as const

const prChipClass = "items-center gap-1 text-xs text-muted-foreground min-w-0"

const decisionItemClass =
  "flex min-h-7 items-center gap-2 rounded-md px-2 text-xs/relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30 hover:bg-accent"

/**
 * The release cluster of the 40px row. The PR summary carries one element
 * with `data-testid="release-pr"` and the state in `data-state`; inside it,
 * the desktop variant is the anchor to the canonical URL and the narrow
 * variant is a popover trigger holding the same content plus the full read
 * (CI state, PR state, quality) and the PR link — one is hidden below/above
 * `md`, so the accessibility tree never exposes two affordances for the same
 * state. The states with no authorized URL (`none`, `unavailable`) render
 * text only. Decisions, when any, open through one trigger and one link per
 * destination; zero decisions render no control. State shows by icon and
 * text, never by color alone.
 */
export function IssueReleaseSummary({
  release,
}: {
  release: IssueReleaseSummaryData
}) {
  const { t, formatNumber } = useI18n()
  const decisions = release.decisions
  const state = releasePrState(release.github)
  // `availability` is the discriminator: TS narrows the projection through
  // it (the state helper's return does not). An available link is exactly
  // the three states that carry the authorized canonical URL.
  const link =
    release.github?.availability === "available" ? release.github : null
  const countLabel = t("issueRelease.decisionsAria", {
    count: formatNumber(decisions.length),
  })
  const prInner = (
    <>
      <GitPullRequestIcon className="size-4 shrink-0" />
      {state === "awaiting" ? (
        <HourglassIcon className="size-4 shrink-0" />
      ) : null}
      {state === "stale" ? <ClockIcon className="size-4 shrink-0" /> : null}
      {link ? (
        <span className="shrink-0 tabular-nums">#{link.prNumber}</span>
      ) : null}
      {link?.checkState ? (
        <span className="hidden min-w-0 truncate md:inline">
          {t(`githubPr.ci.${link.checkState}`)}
        </span>
      ) : null}
      {state === "none" ? <span>{t("issueRelease.noPr")}</span> : null}
      {state === "unavailable" ? (
        <span className="min-w-0 truncate">{t("githubPr.unavailable")}</span>
      ) : null}
      {state === "awaiting" ? (
        <span className="sr-only">{t("githubPr.waiting")}</span>
      ) : null}
      {state === "stale" ? (
        <span className="sr-only">{t("githubPr.stale")}</span>
      ) : null}
    </>
  )
  return (
    <span
      className="flex min-w-0 shrink items-center gap-1.5"
      data-slot="issue-release"
    >
      {link ? (
        <span className="contents" data-state={state} data-testid="release-pr">
          <a
            className={`inline-flex h-7 ${prChipClass} hidden md:inline-flex hover:underline`}
            href={link.canonicalUrl}
            rel="noopener noreferrer"
            target="_blank"
            title={t("githubPr.openAria")}
          >
            {prInner}
          </a>
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  aria-label={t("issueRelease.detailsAria", {
                    number: formatNumber(link.prNumber),
                  })}
                  className={`md:hidden ${prChipClass}`}
                  variant="ghost"
                />
              }
            >
              {prInner}
              <ChevronDownIcon className="size-4 shrink-0" />
            </PopoverTrigger>
            <PopoverContent align="end" className="w-64">
              <dl
                className="flex flex-col gap-1 text-xs/relaxed"
                data-testid="release-pr-detail"
              >
                <dd>
                  <a
                    className="min-w-0 truncate text-primary underline underline-offset-2"
                    href={link.canonicalUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                    title={t("githubPr.openAria")}
                  >
                    {t("githubPr.openAria")}
                  </a>
                </dd>
                <PrDetailRow label={t("githubPr.stateLabel")}>
                  {link.prState === null
                    ? t("githubPr.waiting")
                    : t(`githubPr.prState.${link.prState}`)}
                </PrDetailRow>
                <PrDetailRow label={t("githubPr.checksLabel")}>
                  {link.checkState === null
                    ? t("githubPr.waiting")
                    : t(`githubPr.ci.${link.checkState}`)}
                </PrDetailRow>
                <PrDetailRow label={t("githubPr.lastReadLabel")}>
                  {t(
                    state === "fresh"
                      ? "githubPr.fresh"
                      : state === "stale"
                        ? "githubPr.stale"
                        : "githubPr.waiting",
                  )}
                </PrDetailRow>
              </dl>
            </PopoverContent>
          </Popover>
        </span>
      ) : (
        <span
          className={`inline-flex h-7 ${prChipClass}`}
          data-state={state}
          data-testid="release-pr"
          title={
            state === "unavailable" ? t("githubPr.unavailable") : undefined
          }
        >
          {prInner}
        </span>
      )}
      {decisions.length > 0 ? (
        <Popover>
          <IconButton
            asPopoverTrigger
            data-testid="release-decisions"
            label={countLabel}
            side="bottom"
          >
            <ChecklistIcon />
            <span className="tabular-nums">
              {formatNumber(decisions.length)}
            </span>
          </IconButton>
          <PopoverContent
            align="end"
            aria-label={t("pendingDecision.title")}
            className="w-64"
          >
            <p className="font-medium">{t("pendingDecision.title")}</p>
            <ul
              className="flex flex-col gap-0.5"
              data-testid="release-decisions-list"
            >
              {decisions.map((decision) => {
                const Icon = decisionIcons[decision.kind]
                return (
                  <li key={decision.id}>
                    <DecisionTargetLink
                      className={decisionItemClass}
                      decision={decision}
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 truncate">
                        {t(decisionLabels[decision.kind])}
                      </span>
                    </DecisionTargetLink>
                  </li>
                )
              })}
            </ul>
          </PopoverContent>
        </Popover>
      ) : null}
    </span>
  )
}

function PrDetailRow({
  children,
  label,
}: {
  children: React.ReactNode
  label: string
}) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right">{children}</dd>
    </div>
  )
}
