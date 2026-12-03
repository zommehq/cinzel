/**
 * The CIN-139 PR refresh tick: one bounded pass that reads the pull requests
 * and checks due for refresh through the GitHub App adapter and publishes
 * them into the link cache. One function serves both runtimes (Node and
 * EdgeR call it the same way, the later slice wires the entrypoints): the
 * parsed configuration comes in, and without one the pass answers `off`
 * before the database is resolved or a socket is opened.
 *
 * Budgets, coherent with the 30 s EdgeR return window: admission stops new
 * inspections `ADMISSION_BUDGET_MS` (20 s) after the tick started, and
 * every inspection runs under a whole-call ceiling of
 * `INSPECTION_DEADLINE_MS` (6 s). The adapter alone only bounds each
 * request, so the ceiling is composed here too: at the deadline the pass
 * stops waiting, and for the real adapter the same timer aborts the
 * composed fetch signal, so no later request of that inspection reaches the
 * wire. This leaves the persist margin inside 30 s. At most
 * `MAX_INSPECTIONS_PER_TICK` links run per pass, at most
 * `MAX_INSPECTIONS_PER_INSTALLATION` of them for one installation, and at
 * most `MAX_CONCURRENT_INSPECTIONS` calls are in flight (errors included).
 *
 * Serialization is durable and per installation: the pass claims a
 * `LEASE_MS` lease (opaque token + expiry) in `github_pr_installation`, so
 * two ticks racing on separate handles inspect the installation exactly
 * once, a crashed holder recovers by expiry alone, and no database write
 * transaction is ever held across the network — every outcome is one
 * conditional statement. Conclusions and the release are fenced by the
 * lease token, its validity and the link occurrence identity, so a result
 * that lands after a takeover, a replacement (new row id) or an expiry
 * changes nothing. A rate limit — its own or one the checks block carried —
 * persists a cooldown (never shortened, floored at `COOLDOWN_FLOOR_MS`)
 * that every process honors before admitting that installation's work, and
 * an access refusal clears the snapshot, keeping the row for authorized
 * removal. Results carry states and counts only: no repository name, url or
 * provider cause.
 */

import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import { parseGithubPrUrl } from "@/lib/github-pr"
import {
  GITHUB_PR_REFRESH_CLOSED_MS,
  GITHUB_PR_REFRESH_OPEN_MS,
} from "@/server/commands/github-pr"
import type { AppDatabase } from "@/server/commands/types"
import {
  githubPrInstallation,
  issue,
  issueGithubPr,
  workspace,
} from "@/server/db/schema"
import {
  createGithubAppAdapter,
  type GithubAppAdapter,
  GithubError,
  type GithubInspection,
} from "./api"
import {
  findGithubBinding,
  type GithubAppConfig,
  type GithubBindingPair,
} from "./config"

/** The tick's lease: long past the 30 s ceiling, short enough to recover. */
const LEASE_MS = 60_000

/** A rate-limit cooldown never ends sooner than this from the failure. */
const COOLDOWN_FLOOR_MS = 60_000

/** No new inspection starts this late into the pass. */
const ADMISSION_BUDGET_MS = 20_000

/** Ceiling for one whole inspection (every call it makes, together). */
const INSPECTION_DEADLINE_MS = 6_000

/** Caps per pass: links global, links per installation, calls in flight. */
const MAX_INSPECTIONS_PER_TICK = 4
const MAX_INSPECTIONS_PER_INSTALLATION = 4
const MAX_CONCURRENT_INSPECTIONS = 4

/** Due rows scanned per pass; admission takes the earliest by (time, id). */
const DUE_SCAN_LIMIT = 32

/** The failure codes the projection treats distinctly; the rest are transient. */
type InspectionOutcome =
  | { inspection: GithubInspection; kind: "ok" }
  | { kind: "access_denied" }
  | { kind: "failure" }
  | { kind: "rate_limited"; retryAtMs: number | undefined }

type DueLink = {
  id: string
  installationId: string
  issueId: string
  prNumber: number
  prState: "closed" | "merged" | "open" | null
  prUrl: string
  repositoryId: string
  workspaceId: string
}

export interface GithubPrTickDeps {
  /**
   * Inspection seam; production builds the real adapter over the config and
   * `fetchImpl`, tests hand in a synthetic one. Injected adapters run under
   * this pass's own whole-call deadline.
   */
  adapter?: GithubAppAdapter
  /** Parsed by the consumer (`parseGithubAppConfig`); `null` means off. */
  config: GithubAppConfig | null
  /** Resolved only after the config proved usable (never on `off`). */
  db: () => AppDatabase | Promise<AppDatabase>
  /** Transport seam for the default adapter; production uses global fetch. */
  fetchImpl?: typeof fetch
  /** Live clock for leases, cooldowns, freshness and the admission budget. */
  now?: () => Date
}

/**
 * What one pass did. Installations parked on a cooldown or a live lease are
 * already excluded from the due window in SQL, so `busyInstallations` counts
 * the narrower case: an installation seen free at the scan that then lost
 * its claim (another process took the lease or set a cooldown meanwhile).
 * `inspected` counts inspections actually consulted — admitted, re-affirmed
 * and started under the whole-call deadline.
 */
export type GithubPrTickResult =
  | { status: "off" }
  | {
      busyInstallations: number
      failed: number
      inspected: number
      refreshed: number
      revoked: number
      status: "ran"
    }

/** Opaque 32-hex lease token (the schema check fixes its shape). */
function newLeaseToken(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

/**
 * The grant re-affirmation of one link: the pair still bound for this
 * workspace and repository, on the installation the row pins, with the
 * stored canonical url still naming exactly that bound repository. `null`
 * means the concession is gone (or diverged) and the link gets no network
 * call and no write — the authorized read already hides it.
 */
function grantedRepository(
  config: GithubAppConfig,
  link: DueLink,
): GithubBindingPair | null {
  const binding = findGithubBinding(config, link.workspaceId, link.repositoryId)
  if (!binding || binding.installationId !== link.installationId) return null
  const ref = parseGithubPrUrl(link.prUrl)
  if (!ref || `${ref.owner}/${ref.repo}` !== binding.fullName) return null
  return binding
}

/**
 * The conclusion/release fence: this pass's token still owns the
 * installation's lease at `nowMs` and that lease has not expired. Expiry
 * alone never authorizes an old conclusion, and a takeover (new token)
 * fences every write of the old holder out.
 */
function leaseFence(installationId: string, token: string, nowMs: number): SQL {
  return sql`exists (select 1 from ${githubPrInstallation} where ${
    githubPrInstallation.installationId
  } = ${installationId} and ${githubPrInstallation.leaseToken} = ${token} and ${
    githubPrInstallation.leaseExpiresAt
  } > ${nowMs})`
}

function refreshWindowMs(prState: "closed" | "merged" | "open" | null): number {
  return prState === "closed" || prState === "merged"
    ? GITHUB_PR_REFRESH_CLOSED_MS
    : GITHUB_PR_REFRESH_OPEN_MS
}

/**
 * The real adapter's transport under one inspection's abort signal: a call
 * under an already-deadline-aborted signal never reaches the wire (the
 * promise rejects without a socket), and a call still in flight stays tied
 * to the deadline until the response body is fully consumed or cancelled —
 * not just until the headers land. A body still streaming at the deadline
 * is aborted, so the adapter's own error path ends the chain and no further
 * request of that inspection reaches the wire. Native signal composition
 * keeps the adapter's per-call signal and the deadline active for the
 * lifetime of the fetch, including its response body.
 */
export function deadlineFetch(
  baseFetch: typeof fetch,
  deadlineSignal: AbortSignal,
): typeof fetch {
  return ((input, init) => {
    if (deadlineSignal.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"))
    }
    const signal = init?.signal
      ? AbortSignal.any([deadlineSignal, init.signal])
      : deadlineSignal
    return baseFetch(input, { ...init, signal })
  }) as typeof fetch
}

/**
 * One inspection under the whole-call ceiling: whatever the seam does with
 * the promise, the pass stops waiting at the deadline and counts the
 * outcome as one failed read (a late answer is fenced out anyway). For the
 * real adapter the same timer also aborts the transport (`onDeadline`), so
 * no further request of that inspection reaches the network. Only the
 * adapter's stable codes classify; anything else is a failed read.
 */
function inspectUnderDeadline(
  adapter: GithubAppAdapter,
  link: DueLink,
  onDeadline?: () => void,
): Promise<InspectionOutcome> {
  return new Promise<InspectionOutcome>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      onDeadline?.()
      resolve({ kind: "failure" })
    }, INSPECTION_DEADLINE_MS)
    adapter
      .inspectPullRequest({
        pullRequestNumber: link.prNumber,
        repositoryId: link.repositoryId,
        workspaceId: link.workspaceId,
      })
      .then(
        (inspection) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ inspection, kind: "ok" })
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error instanceof GithubError && error.code === "rate_limited") {
            resolve({ kind: "rate_limited", retryAtMs: error.retryAtMs })
          } else if (
            error instanceof GithubError &&
            error.code === "access_denied"
          ) {
            resolve({ kind: "access_denied" })
          } else {
            resolve({ kind: "failure" })
          }
        },
      )
  })
}

/**
 * Persists a rate-limit pause for the installation: monotonic (a newer
 * cooldown is never shortened by an older answer), floored, unfenced by the
 * lease because a real limit stays real even after a takeover, and durable
 * so any later pass, in this or another process, honors it.
 */
async function persistCooldown(
  db: AppDatabase,
  installationId: string,
  retryAtMs: number | undefined,
  floorMs: number,
): Promise<void> {
  const valueMs = Math.max(retryAtMs ?? 0, floorMs + COOLDOWN_FLOOR_MS)
  await db
    .update(githubPrInstallation)
    .set({
      cooldownUntil: sql`max(coalesce(${githubPrInstallation.cooldownUntil}, 0), ${valueMs})`,
    })
    .where(eq(githubPrInstallation.installationId, installationId))
}

/**
 * One bounded refresh pass. The pass reads the due links in one statement,
 * claims one lease per involved installation, runs the admitted inspections
 * with a bounded pool, records every outcome as a single fenced statement,
 * and releases exactly its own leases.
 */
export async function runGithubPrTick(
  deps: GithubPrTickDeps,
): Promise<GithubPrTickResult> {
  const config = deps.config
  if (config === null) return { status: "off" }
  const db = await deps.db()
  const now = deps.now ?? ((): Date => new Date())
  const baseFetch = deps.fetchImpl ?? globalThis.fetch
  const summary: GithubPrTickResult & { status: "ran" } = {
    busyInstallations: 0,
    failed: 0,
    inspected: 0,
    refreshed: 0,
    revoked: 0,
    status: "ran",
  }
  const startedMs = now().getTime()
  const admissionDeadlineMs = startedMs + ADMISSION_BUDGET_MS

  // The due window is discriminated in SQL, before the LIMIT: an unbounded
  // queue of links whose concession lapsed, whose issue sits in the trash
  // (the trash command keeps the link rows and their due times), or of
  // installations already parked on a cooldown or a live lease, must never
  // fill the scan and hide the one link this pass could actually work. The
  // JSON pair list is the concession snapshot (one bind, not one per field);
  // the joins require the issue to still stand, live, in the workspace that
  // owns the row; the installation predicate keeps a parked installation's
  // rows out of the window too. All of it is admission judgement only —
  // every write stays behind its own CAS, and the guards re-run after
  // selection (the issue may have changed inside the window).
  const bindingsJson = JSON.stringify(
    config.bindings.map((binding) => ({
      i: binding.installationId,
      r: binding.repositories.map((repo) => ({
        f: repo.fullName,
        id: repo.id,
      })),
      w: binding.workspaceId,
    })),
  )
  const grantedPair = sql`exists (
    select 1 from json_each(${bindingsJson}) as concession
    join json_each(json_extract(concession.value, '$.r')) as repo
    where json_extract(concession.value, '$.w') = ${issueGithubPr.workspaceId}
      and json_extract(concession.value, '$.i') = ${issueGithubPr.installationId}
      and json_extract(repo.value, '$.id') = ${issueGithubPr.repositoryId}
      and ${issueGithubPr.prUrl} =
        'https://github.com/' || json_extract(repo.value, '$.f') || '/pull/' || ${issueGithubPr.prNumber}
  )`
  const installationFree = sql`not exists (
    select 1 from ${githubPrInstallation} as park
    where park."installationId" = ${issueGithubPr.installationId}
      and (park."cooldownUntil" > ${startedMs} or park."leaseExpiresAt" > ${startedMs})
  )`
  const due = await db
    .select({
      id: issueGithubPr.id,
      installationId: issueGithubPr.installationId,
      issueId: issueGithubPr.issueId,
      prNumber: issueGithubPr.prNumber,
      prState: issueGithubPr.prState,
      prUrl: issueGithubPr.prUrl,
      repositoryId: issueGithubPr.repositoryId,
      workspaceId: issueGithubPr.workspaceId,
    })
    .from(issueGithubPr)
    .innerJoin(
      issue,
      and(
        eq(issue.id, issueGithubPr.issueId),
        eq(issue.workspaceId, issueGithubPr.workspaceId),
        isNull(issue.deletedAt),
      ),
    )
    .innerJoin(workspace, eq(workspace.id, issueGithubPr.workspaceId))
    .where(
      and(
        eq(issueGithubPr.availability, "available"),
        lte(issueGithubPr.nextReadAt, new Date(startedMs)),
        grantedPair,
        installationFree,
      ),
    )
    .orderBy(asc(issueGithubPr.nextReadAt), asc(issueGithubPr.id))
    .limit(DUE_SCAN_LIMIT)
  if (due.length === 0) return summary

  // Which installations may work right now: no active cooldown, no live
  // lease — both judged against this pass's clock, both durable, so a
  // cooldown set by another process blocks admission here too.
  const dueInstallations = [...new Set(due.map((link) => link.installationId))]
  const stateRows = await db
    .select()
    .from(githubPrInstallation)
    .where(inArray(githubPrInstallation.installationId, dueInstallations))
  const stateByInstallation = new Map(
    stateRows.map((row) => [row.installationId, row]),
  )
  const at = now().getTime()
  const freeAt = (installationId: string): boolean => {
    const state = stateByInstallation.get(installationId)
    if (state === undefined) return true
    if (state.cooldownUntil !== null && state.cooldownUntil.getTime() > at) {
      return false
    }
    if (state.leaseExpiresAt !== null && state.leaseExpiresAt.getTime() > at) {
      return false
    }
    return true
  }

  // Admission order: due time, id as tiebreaker — deterministic across
  // processes. A busy installation never blocks another's work, and a link
  // whose concession lapsed gets no slot (it keeps no lease claim either).
  const perInstallation = new Map<string, number>()
  const candidates: DueLink[] = []
  for (const link of due) {
    if (candidates.length >= MAX_INSPECTIONS_PER_TICK) break
    if (!freeAt(link.installationId)) continue
    if (grantedRepository(config, link) === null) continue
    const used = perInstallation.get(link.installationId) ?? 0
    if (used >= MAX_INSPECTIONS_PER_INSTALLATION) continue
    perInstallation.set(link.installationId, used + 1)
    candidates.push(link)
  }

  // One lease per installation, claimed once, up front. A claim that loses
  // (live lease or a cooldown that arrived meanwhile) leaves the
  // installation's links untouched and due for the next pass.
  const claims = new Map<string, string>()
  for (const link of candidates) {
    if (claims.has(link.installationId)) continue
    const token = newLeaseToken()
    await db
      .insert(githubPrInstallation)
      .values({ installationId: link.installationId })
      .onConflictDoNothing()
    const claimNow = new Date(now().getTime())
    const held = await db
      .update(githubPrInstallation)
      .set({
        leaseExpiresAt: new Date(claimNow.getTime() + LEASE_MS),
        leaseToken: token,
      })
      .where(
        and(
          eq(githubPrInstallation.installationId, link.installationId),
          or(
            isNull(githubPrInstallation.cooldownUntil),
            lte(githubPrInstallation.cooldownUntil, claimNow),
          ),
          or(
            isNull(githubPrInstallation.leaseExpiresAt),
            lt(githubPrInstallation.leaseExpiresAt, claimNow),
          ),
        ),
      )
      .returning({ installationId: githubPrInstallation.installationId })
    if (held.length > 0) claims.set(link.installationId, token)
  }
  const attempted = new Set(candidates.map((link) => link.installationId))
  summary.busyInstallations = [...attempted].filter(
    (installationId) => !claims.has(installationId),
  ).length

  /** One fenced failure record: the snapshot stands, the streak grows, the
   * link is due again after its own window. */
  const recordFailure = async (link: DueLink, token: string): Promise<void> => {
    const concludeMs = now().getTime()
    const wrote = await db
      .update(issueGithubPr)
      .set({
        failStreak: sql`${issueGithubPr.failStreak} + 1`,
        nextReadAt: new Date(concludeMs + refreshWindowMs(link.prState)),
      })
      .where(
        and(
          eq(issueGithubPr.id, link.id),
          eq(issueGithubPr.workspaceId, link.workspaceId),
          eq(issueGithubPr.installationId, link.installationId),
          eq(issueGithubPr.repositoryId, link.repositoryId),
          leaseFence(link.installationId, token, concludeMs),
        ),
      )
      .returning({ id: issueGithubPr.id })
    if (wrote.length > 0) summary.failed += 1
  }

  const processLink = async (link: DueLink, token: string): Promise<void> => {
    // Re-affirm the observed relation right before consulting: the issue
    // still stands in the workspace that owns the row, and the workspace
    // still exists. A delete or trash during the wait (or before) leaves
    // the row to its cascade; nothing here revives it.
    const alive = await db
      .select({ id: issueGithubPr.id })
      .from(issueGithubPr)
      .innerJoin(
        issue,
        and(
          eq(issue.id, issueGithubPr.issueId),
          eq(issue.workspaceId, issueGithubPr.workspaceId),
          isNull(issue.deletedAt),
        ),
      )
      .innerJoin(workspace, eq(workspace.id, issueGithubPr.workspaceId))
      .where(eq(issueGithubPr.id, link.id))
      .limit(1)
    if (alive.length === 0) return
    const binding = grantedRepository(config, link)
    if (binding === null) return
    // The eligibility read can cross the cutoff while waiting on libSQL.
    if (now().getTime() >= admissionDeadlineMs) return
    // From here on, the pass consults for real: what `inspected` counts.
    summary.inspected += 1
    // The default adapter is built per inspection so the whole-call
    // deadline can abort exactly that inspection's transport; an injected
    // adapter is seam territory — the pass only stops waiting for it (and
    // its late answer is fenced out by the same CAS as any other).
    let callAdapter = deps.adapter
    let deadline: AbortController | undefined
    if (callAdapter === undefined) {
      deadline = new AbortController()
      callAdapter = createGithubAppAdapter(config, {
        deadlineMs: INSPECTION_DEADLINE_MS,
        fetchImpl: deadlineFetch(baseFetch, deadline.signal),
        now: () => now().getTime(),
      })
    }
    const outcome = await inspectUnderDeadline(callAdapter, link, () => {
      deadline?.abort()
    })

    if (outcome.kind === "ok") {
      const insp = outcome.inspection
      if (
        insp.repositoryId !== link.repositoryId ||
        insp.pullRequestNumber !== link.prNumber ||
        insp.baseRepoFullName !== binding.fullName
      ) {
        // Metadata that does not describe this link is not a success: the
        // snapshot stands and the read counts as one failure.
        await recordFailure(link, token)
        return
      }
      const conclude = new Date(now().getTime())
      const wrote = await db
        .update(issueGithubPr)
        .set({
          checkState: insp.checks.state,
          failStreak: 0,
          headSha: insp.headSha,
          lastReadAt: conclude,
          nextReadAt: new Date(
            conclude.getTime() + refreshWindowMs(insp.pullRequestState),
          ),
          prState: insp.pullRequestState,
        })
        .where(
          and(
            eq(issueGithubPr.id, link.id),
            eq(issueGithubPr.workspaceId, link.workspaceId),
            eq(issueGithubPr.installationId, link.installationId),
            eq(issueGithubPr.repositoryId, link.repositoryId),
            eq(issueGithubPr.prNumber, link.prNumber),
            leaseFence(link.installationId, token, conclude.getTime()),
          ),
        )
        .returning({ id: issueGithubPr.id })
      if (wrote.length > 0) summary.refreshed += 1
      if (insp.checks.retryAtMs !== undefined) {
        await persistCooldown(
          db,
          link.installationId,
          insp.checks.retryAtMs,
          conclude.getTime(),
        )
        // The checks block named a rate limit: no further admissions for
        // this installation in this pass either.
        limited.add(link.installationId)
      }
      return
    }
    if (outcome.kind === "rate_limited") {
      await persistCooldown(
        db,
        link.installationId,
        outcome.retryAtMs,
        now().getTime(),
      )
      limited.add(link.installationId)
      await recordFailure(link, token)
      return
    }
    if (outcome.kind === "access_denied") {
      // No access under a live grant: keep only the occurrence for
      // authorized removal and clear the snapshot — an old success must not
      // keep showing. A later link under a valid grant starts a fresh row.
      const concludeMs = now().getTime()
      const wrote = await db
        .update(issueGithubPr)
        .set({
          availability: "revoked",
          checkState: null,
          failStreak: 0,
          headSha: null,
          lastReadAt: null,
          nextReadAt: null,
          prState: null,
        })
        .where(
          and(
            eq(issueGithubPr.id, link.id),
            eq(issueGithubPr.workspaceId, link.workspaceId),
            eq(issueGithubPr.installationId, link.installationId),
            eq(issueGithubPr.repositoryId, link.repositoryId),
            leaseFence(link.installationId, token, concludeMs),
          ),
        )
        .returning({ id: issueGithubPr.id })
      if (wrote.length > 0) summary.revoked += 1
      return
    }
    await recordFailure(link, token)
  }

  // The bounded pool: one worker per claimed installation, so calls run
  // concurrently across installations and never more than
  // `MAX_CONCURRENT_INSPECTIONS` at a time (installations admitted ≤ 4),
  // while one installation's links go one by one — which is what lets a
  // cooldown discovered mid-installation stop its later admissions in this
  // pass too. Errors never escape a worker: every outcome was already
  // folded into `processLink`, so the in-flight cap holds for failures. The
  // admission cutoff stops starts late into the pass; links left behind
  // simply stay due.
  const limited = new Set<string>()
  const groups = new Map<string, DueLink[]>()
  for (const link of candidates) {
    if (!claims.has(link.installationId)) continue
    const group = groups.get(link.installationId)
    if (group === undefined) groups.set(link.installationId, [link])
    else group.push(link)
  }
  const queues = [...groups.values()]
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const group = queues[cursor]
      if (group === undefined) return
      cursor += 1
      const token = claims.get(group[0]?.installationId as string) as string
      for (const link of group) {
        if (limited.has(link.installationId)) break
        if (now().getTime() >= admissionDeadlineMs) return
        await processLink(link, token)
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_CONCURRENT_INSPECTIONS, queues.length) },
      () => worker(),
    ),
  )

  // Release exactly what this pass claimed: a takeover (different token)
  // keeps its own lease standing through this loop.
  for (const [installationId, token] of claims) {
    await db
      .update(githubPrInstallation)
      .set({ leaseExpiresAt: null, leaseToken: null })
      .where(
        and(
          eq(githubPrInstallation.installationId, installationId),
          eq(githubPrInstallation.leaseToken, token),
        ),
      )
  }
  return summary
}
