// Domain commands for the GitHub pull-request link of an issue (CIN-139).
// The link row and its audit trail are written here; the GitHub API call is
// the caller's job, injected twice: `readGrant` answers whether the
// workspace is allowed to see a repository at all (returning the installation
// and the stable repository id the real adapter will fetch with), and
// `verify` confirms the pull request exists and reports what the provider
// sees. Neither touches this module's audit: the trail names only the issue,
// never the URL, the repository, the installation or any token.
//
// Order of a link is part of the contract: issue authorized, current
// membership included → grant resolved → PR verified → atomic guarded write.
// An issue of another workspace and an ungranted repository are refused
// before `verify` is ever called, so an attacker cannot use the command to
// probe GitHub through a repository the workspace has no claim on. Every
// return that did not write re-affirms the access rule (the two require-*
// helpers below): an authorization pulled during any await returns no link,
// no cache and no opaque id. The guarded write still repeats the issue and
// membership checks inside the batch (the event doubles as the claim), so an
// authorization pulled between the external call and the write loses the
// write and leaves no trace.
//
// Removal acts on one occurrence only: the caller names the opaque link id
// the projection gave it, and that id is fenced into the claim and the
// DELETE beside issue and workspace — a B that replaced the observed A turns
// the removal into a conflict instead of destroying B.

import { and, eq, exists, isNull, lt, not, type SQL } from "drizzle-orm"
import {
  type GithubCiState,
  type GithubPrRef,
  type GithubPrState,
  parseGithubPrUrl,
} from "@/lib/github-pr"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  issue,
  issueGithubPr,
  workspaceMembership,
} from "@/server/db/schema"
import {
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  assertIssueNotDeleted,
  claimEvent,
  loadIssueInWorkspace,
} from "./issue"
import type { AppDatabase } from "./types"

/** Event types of the link trail. The payload is always empty. */
export const GITHUB_PR_LINKED_EVENT = "issue.github_pr_linked"
export const GITHUB_PR_UNLINKED_EVENT = "issue.github_pr_unlinked"

/** Retries of the guarded batch, like the issue property writes. */
const mutationAttempts = 3

/**
 * What the workspace is allowed to see, read fresh by the caller from its
 * configuration: the GitHub App installation that may reach the repository
 * and the stable (`node_id`-shaped) repository id the fetch must confirm
 * against. Opaque strings here: this module only compares them.
 */
export type GithubRepoGrant = {
  installationId: string
  repositoryId: string
}

/**
 * Reads the workspace's grant for one `owner/repo`. `null` means no
 * permission (the repository is not allowed, whatever the URL said). Called
 * with the parsed halves of the URL and the actor's workspace, never the raw
 * input. The future configuration slice owns what makes a grant; this module
 * only asks.
 */
export type GithubPrGrantReader = (input: {
  owner: string
  repo: string
  workspaceId: string
}) => Promise<GithubRepoGrant | null>

/**
 * What the provider reports about the ref being linked: the stable id of the
 * repository that answered and the number it carries there. A link lands only
 * when both match what the caller already committed to (the grant's
 * repository, the URL's number); anything else is refused without a write.
 * `null` is "no such pull request" — never thrown as prose.
 */
export type GithubPrVerdict = {
  prNumber: number
  repositoryId: string
}

export type GithubPrVerifier = (input: {
  grant: GithubRepoGrant
  ref: GithubPrRef
}) => Promise<GithubPrVerdict | null>

/**
 * Cache freshness constants, shared by the scheduler and this projection so
 * the displayed quality and the tick's own window can never disagree. An
 * open pull request is re-read every two minutes, a closed or merged one
 * every fifteen; after two whole windows without a successful read the
 * snapshot is reported `stale`, and three consecutive failed reads of the
 * same occurrence make the cache read `unavailable` while the grant itself
 * keeps holding (a later success resets the streak).
 */
export const GITHUB_PR_REFRESH_OPEN_MS = 120_000
export const GITHUB_PR_REFRESH_CLOSED_MS = 900_000
export const GITHUB_PR_STALE_WINDOWS = 2
export const GITHUB_PR_FAIL_LIMIT = 3

/** How the current cache of an available link reads (CIN-139 tick). */
export type GithubPrCacheQuality = "awaiting" | "fresh" | "stale"

/**
 * The link as an authorized read sees it while the grant holds. The cache
 * columns are the scheduler's last good read; `quality` is derived here
 * from `lastReadAt`, `prState` and the failed-read streak against the
 * injected instant — the runtime phase fixes the freshness window. Every
 * string here is one this module or the scheduler wrote — never the raw
 * user input.
 */
export type GithubPrLinkView = {
  availability: "available"
  canonicalUrl: string
  checkState: GithubCiState | null
  headSha: string | null
  /** The opaque identity of this link occurrence (schema comment). */
  id: string
  lastReadAt: Date | null
  nextReadAt: Date | null
  prNumber: number
  prState: GithubPrState | null
  quality: GithubPrCacheQuality
}

/**
 * What `loadGithubPrLink` answers: no link at all, the live link, or the
 * `unavailable` state — a row exists but its grant is gone, diverged or was
 * persisted as revoked, or the scheduler's last reads failed often enough
 * that the cache cannot be shown as current (an older success never reads
 * as fresh through a failure or a revocation). In every `unavailable` case
 * nothing of the row (url, number, cache) is revealed. The `linkId` stays:
 * an actor who can edit the issue can still remove the stale link, which is
 * the point of keeping the row.
 */
export type GithubPrProjection =
  | GithubPrLinkView
  | { availability: "unavailable"; linkId: string }
  | null

/**
 * The write-time membership check: the actor's own membership row, repeated
 * inside every guarded batch. All three workspace roles may write issues, so
 * row existence is exactly the write right; a removed member loses it with
 * the row, whatever the session's cached role said.
 */
function memberWriteGuard(db: AppDatabase, actor: WorkspaceActor): SQL {
  return exists(
    db
      .select({ id: workspaceMembership.id })
      .from(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, actor.userId),
          eq(workspaceMembership.workspaceId, actor.workspaceId),
        ),
      ),
  )
}

async function isMember(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<boolean> {
  const rows = await db
    .select({ id: workspaceMembership.id })
    .from(workspaceMembership)
    .where(
      and(
        eq(workspaceMembership.userId, actor.userId),
        eq(workspaceMembership.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  return rows.length === 1
}

/**
 * The current access rule, isolated so every command and every return can
 * repeat it: the issue still lives in the actor's workspace (the read
 * semantics of the other issue commands — "not found" for anything else) and
 * the actor still is a member right now (a pulled membership is refused and
 * reveals neither the link, its cache, nor its opaque id).
 */
async function requireCurrentReadAccess(
  db: AppDatabase,
  actor: WorkspaceActor,
  issueId: string,
) {
  const current = await loadIssueInWorkspace(db, actor, issueId)
  if (!(await isMember(db, actor))) {
    throw new ForbiddenError("errors.workspace.forbidden")
  }
  return current
}

/** The read rule plus the current trash restriction, for write answers. */
async function requireCurrentWriteAccess(
  db: AppDatabase,
  actor: WorkspaceActor,
  issueId: string,
) {
  const current = await requireCurrentReadAccess(db, actor, issueId)
  assertIssueNotDeleted(current)
  return current
}

async function loadLinkRow(
  db: AppDatabase,
  workspaceId: string,
  issueId: string,
) {
  const rows = await db
    .select()
    .from(issueGithubPr)
    .where(
      and(
        eq(issueGithubPr.issueId, issueId),
        eq(issueGithubPr.workspaceId, workspaceId),
      ),
    )
    .limit(1)
  return rows[0] ?? null
}

function reusableLink(
  row: typeof issueGithubPr.$inferSelect,
  grant: GithubRepoGrant,
  ref: GithubPrRef,
): boolean {
  return (
    row.availability === "available" &&
    row.failStreak < GITHUB_PR_FAIL_LIMIT &&
    row.installationId === grant.installationId &&
    row.repositoryId === grant.repositoryId &&
    row.prNumber === ref.number &&
    row.prUrl === ref.url
  )
}

/**
 * The cache quality of a row whose grant holds, judged at `nowMs`: nothing
 * read yet awaits its first update; a failed read keeps the snapshot but
 * marks it delayed right away; otherwise the snapshot is fresh until two
 * full refresh windows have passed without a successful read. A failed-read
 * streak at the limit is handled by the caller as `unavailable` before this
 * ever runs.
 */
function cacheQuality(
  row: typeof issueGithubPr.$inferSelect,
  nowMs: number,
): GithubPrCacheQuality {
  if (row.lastReadAt === null) return "awaiting"
  if (row.failStreak > 0) return "stale"
  const windowMs =
    row.prState === "closed" || row.prState === "merged"
      ? GITHUB_PR_REFRESH_CLOSED_MS
      : GITHUB_PR_REFRESH_OPEN_MS
  return nowMs - row.lastReadAt.getTime() < GITHUB_PR_STALE_WINDOWS * windowMs
    ? "fresh"
    : "stale"
}

function linkView(
  row: typeof issueGithubPr.$inferSelect,
  nowMs: number,
): GithubPrLinkView {
  return {
    availability: "available",
    canonicalUrl: row.prUrl,
    checkState: row.checkState,
    headSha: row.headSha,
    id: row.id,
    lastReadAt: row.lastReadAt,
    nextReadAt: row.nextReadAt,
    prNumber: row.prNumber,
    prState: row.prState,
    quality: cacheQuality(row, nowMs),
  }
}

/** The stored URL is canonical by CHECK and by construction here; a parse
 * failure means a row written outside these commands and reads as hidden. */
function refOfStoredUrl(prUrl: string): GithubPrRef | null {
  return parseGithubPrUrl(prUrl)
}

/**
 * Links (or re-links) the issue to the pull request the URL names. A first
 * link, a replacement (another PR, or the same PR through another grant) and
 * the re-confirmation of a link whose access was persisted as revoked all
 * write a fresh row: new opaque id, empty cache, `available`. Repeating the
 * exact same canonical link against an available row is idempotent: nothing
 * is written and no event lands.
 */
export async function linkGithubPr(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    /** Injected instant: the link row and its due time carry it. */
    now?: Date
    readGrant: GithubPrGrantReader
    url: string
    verify: GithubPrVerifier
  },
): Promise<GithubPrLinkView> {
  const actor = assertWorkspaceWrite(input.actor)
  // Instant the returned view is judged at: the injected one when the caller
  // passed it, the wall clock otherwise (a fresh row reads `awaiting` either
  // way; this only fixes the answer for a re-confirmed cached one).
  const qualityNow = (input.now ?? new Date()).getTime()
  // The URL gate runs before anything reads or calls out: a malformed URL
  // never reaches the grant table, the verifier or the issue row.
  const ref = parseGithubPrUrl(input.url)
  if (!ref) throw new ValidationError("errors.githubPr.urlInvalid")
  const current = await requireCurrentWriteAccess(db, actor, input.issueId)
  let grant: GithubRepoGrant | null
  try {
    grant = await input.readGrant({
      owner: ref.owner,
      repo: ref.repo,
      workspaceId: actor.workspaceId,
    })
  } finally {
    await requireCurrentWriteAccess(db, actor, current.id)
  }
  if (!grant) throw new NotFoundError("errors.githubPr.repoNotGranted")
  let verdict: GithubPrVerdict | null
  try {
    verdict = await input.verify({ grant, ref })
  } finally {
    // Current access takes precedence even when the verifier rejects.
    await requireCurrentWriteAccess(db, actor, current.id)
  }
  if (!verdict) throw new NotFoundError("errors.githubPr.notFound")
  if (
    verdict.repositoryId !== grant.repositoryId ||
    verdict.prNumber !== ref.number
  ) {
    // An answer about another repository or another pull request proves
    // nothing about this link; no write is even attempted.
    throw new ValidationError("errors.githubPr.refMismatch")
  }

  const existing = await loadLinkRow(db, actor.workspaceId, current.id)
  if (existing && reusableLink(existing, grant, ref)) {
    // Reading the existing link can also overlap a membership change.
    await requireCurrentWriteAccess(db, actor, current.id)
    return linkView(existing, qualityNow)
  }

  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    // Stamped per attempt: a retry that lands after a concurrent write also
    // sorts after it in the trail.
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      { actor, issueId: current.id, now, type: GITHUB_PR_LINKED_EVENT },
      issue,
      and(
        eq(issue.id, current.id),
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        memberWriteGuard(db, actor),
      ) as SQL,
    )
    // Column order follows the table definition (`insertWhen` maps
    // positionally). The cache starts empty and the first read is due at the
    // link instant — the documented initial transition.
    const row = {
      availability: "available" as const,
      checkState: null,
      createdAt: now,
      failStreak: 0,
      headSha: null,
      id: generateId(),
      installationId: grant.installationId,
      issueId: current.id,
      lastReadAt: null,
      nextReadAt: now,
      prNumber: ref.number,
      prState: null,
      prUrl: ref.url,
      repositoryId: grant.repositoryId,
      workspaceId: actor.workspaceId,
    }
    try {
      await runAtomic(db, [
        claim.insert,
        db.delete(issueGithubPr).where(
          and(
            eq(issueGithubPr.issueId, current.id),
            eq(issueGithubPr.workspaceId, actor.workspaceId),
            claim.claimed,
            // A row already carrying exactly this available link is not
            // cleared: the insert below then hits the unique index and the
            // whole batch (event included) rolls back onto the idempotent
            // answer. An unavailable link is cleared on confirmation, so the
            // expired snapshot cannot be returned by the write path.
            not(
              and(
                eq(issueGithubPr.installationId, grant.installationId),
                eq(issueGithubPr.repositoryId, grant.repositoryId),
                eq(issueGithubPr.prNumber, ref.number),
                eq(issueGithubPr.prUrl, ref.url),
                eq(issueGithubPr.availability, "available"),
                lt(issueGithubPr.failStreak, GITHUB_PR_FAIL_LIMIT),
              ) as SQL,
            ),
          ),
        ),
        insertWhen(
          db,
          issueGithubPr,
          row,
          activityEvent,
          eq(activityEvent.id, claim.id),
        ),
        ...claim.notify,
      ])
    } catch (error) {
      // The driver names the table and column, never the index, so the
      // match is on the constraint text alone.
      if (isUniqueViolation(error)) {
        // A concurrent link won the race and rolled this whole batch back,
        // event included. If it landed exactly what was asked, the retry
        // converges on it; a different state is a real conflict.
        const raced = await loadLinkRow(db, actor.workspaceId, current.id)
        if (raced && reusableLink(raced, grant, ref)) {
          // The batch rolled back whole: this call wrote nothing, so the
          // winner's link is only returned to a still-authorized actor.
          await requireCurrentWriteAccess(db, actor, current.id)
          return linkView(raced, qualityNow)
        }
        throw new ConflictError()
      }
      throw error
    }
    const won = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.id, claim.id))
      .limit(1)
    if (won.length === 1) return linkView(row, qualityNow)
    // The claim lost: the issue left the workspace, was trashed, or the
    // actor stopped being a member between the external call and the batch.
    // Access is re-affirmed before anything is answered: a lost
    // authorization returns no link, no cache and no opaque id. A trashed
    // issue keeps the write semantics of the retry loop (conflict after the
    // attempts), which is why this is the read rule.
    await requireCurrentReadAccess(db, actor, current.id)
    const after = await loadLinkRow(db, actor.workspaceId, current.id)
    if (after && reusableLink(after, grant, ref)) {
      return linkView(after, qualityNow)
    }
  }
  throw new ConflictError()
}

/**
 * Removes one observed occurrence of the issue's link, named by `linkId` —
 * the opaque id the projection gave (`id` of a live link, `linkId` of an
 * `unavailable` one). Same policy as the issue's own writes, and it works on
 * an `unavailable` link too — removing the stale row is exactly what an
 * actor who can edit the issue is allowed to do when the grant is gone, and
 * the provider is never consulted for it. The id is fenced into the claim
 * and the DELETE beside issue and workspace: if the observed occurrence was
 * replaced by another one, this command conflicts rather than removing the
 * replacement, and B keeps its row and its audit. An issue with no link at
 * all is the idempotent no-op — after the authorization, so a forbidden
 * actor cannot tell "no link" from "not allowed".
 */
export async function removeGithubPrLink(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    /** The opaque identity of the occurrence to remove, from the projection. */
    linkId: string
    now?: Date
  },
): Promise<void> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await requireCurrentWriteAccess(db, actor, input.issueId)
  const existing = await loadLinkRow(db, actor.workspaceId, current.id)
  if (!existing) return
  if (existing.id !== input.linkId) {
    // The occurrence the caller observed is already gone and what stands is
    // another link's own state: a plain conflict, B untouched and its audit
    // unchanged, no event of ours.
    throw new ConflictError()
  }

  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      { actor, issueId: current.id, now, type: GITHUB_PR_UNLINKED_EVENT },
      issue,
      and(
        eq(issue.id, current.id),
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        memberWriteGuard(db, actor),
        // The occurrence fence: the claim stands only while the very row
        // that was observed is still there.
        exists(
          db
            .select({ id: issueGithubPr.id })
            .from(issueGithubPr)
            .where(
              and(
                eq(issueGithubPr.id, input.linkId),
                eq(issueGithubPr.issueId, current.id),
                eq(issueGithubPr.workspaceId, actor.workspaceId),
              ),
            ),
        ),
      ) as SQL,
    )
    await runAtomic(db, [
      claim.insert,
      db
        .delete(issueGithubPr)
        .where(
          and(
            eq(issueGithubPr.id, input.linkId),
            eq(issueGithubPr.issueId, current.id),
            eq(issueGithubPr.workspaceId, actor.workspaceId),
            claim.claimed,
          ),
        ),
      ...claim.notify,
    ])
    const won = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.id, claim.id))
      .limit(1)
    if (won.length === 1) return
    // The claim lost. A concurrent removal already took this very
    // occurrence: the caller's intent holds and its event was theirs to
    // write. A different row standing means a replacement, not a removal.
    const after = await loadLinkRow(db, actor.workspaceId, current.id)
    if (!after) return
    if (after.id !== input.linkId) throw new ConflictError()
    // Same occurrence still there: the guard failed on authorization or on
    // the issue state. Re-affirm access before retrying, so a lost
    // authorization stops here rather than after the attempts.
    await requireCurrentReadAccess(db, actor, current.id)
  }
  throw new ConflictError()
}

/**
 * The link of an issue as one authorized read. The stored grant is re-checked
 * through `readGrant` on every read: a withdrawn or diverged grant, or a
 * persisted `revoked`, hides the whole link (url, number, cache) behind the
 * `unavailable` state — as does a failed-read streak at the limit, because a
 * stale success must never read as current. While the grant holds and the
 * reads have not failed that hard, the cached fields survive exactly as the
 * scheduler left them and `quality` says how much they can be trusted,
 * judged at `now` (injected; the wall clock by default).
 */
export async function loadGithubPrLink(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    /** Injected instant the cache quality is judged at. */
    now?: Date
    readGrant: GithubPrGrantReader
  },
): Promise<GithubPrProjection> {
  const current = await requireCurrentReadAccess(db, input.actor, input.issueId)
  const row = await loadLinkRow(db, input.actor.workspaceId, current.id)
  if (!row) return null
  const ref = refOfStoredUrl(row.prUrl)
  const grant = ref
    ? await input.readGrant({
        owner: ref.owner,
        repo: ref.repo,
        workspaceId: row.workspaceId,
      })
    : null
  // After the grant await, before either answer: an authorization pulled
  // while the read was in flight returns neither the link, nor its cache,
  // nor the opaque id.
  await requireCurrentReadAccess(db, input.actor, current.id)
  if (
    !ref ||
    row.availability !== "available" ||
    !grant ||
    grant.installationId !== row.installationId ||
    grant.repositoryId !== row.repositoryId ||
    row.failStreak >= GITHUB_PR_FAIL_LIMIT
  ) {
    return { availability: "unavailable", linkId: row.id }
  }
  return linkView(row, (input.now ?? new Date()).getTime())
}
