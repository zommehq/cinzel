/**
 * Fixture seeding for the CIN-141 release-view acceptance proof.
 *
 * The proof reads PR cache states and pending drafts through the real product
 * server, so the projections have to live in the runner's own SQLite before
 * the browser asks the loader for them. Nothing here mocks the provider, the
 * listing, the grants or the projection: the server computes every state from
 * the rows seeded below.
 *
 * The workspace is a fixture with a fixed id (`FIXED_WORKSPACE_ID`) so the
 * GitHub grant configuration the launcher exports in `GITHUB_APP_BINDINGS`
 * pairs against it before the server boots: a link whose stored
 * `installationId`/`repositoryId` match the binding reads `available`, and one
 * whose repository diverges from the binding reads `unavailable`. The `none`
 * state is a milestone issue with no projection row at all, and in the common
 * round (no trio in the environment) every linked row collapses to
 * `unavailable` because the integration reads unconfigured. The membership
 * ties the fixture to the account the UI signed up, so the UI, the loader and
 * the grant reader agree on one workspace.
 *
 * Every write is idempotent (`or ignore`/`or replace`): a runner re-run over
 * the same database replaces the fixture rows instead of failing on a UNIQUE
 * violation, and per-run unique names keep the UI-created records apart.
 */

import { type Client, createClient } from "@libsql/client"
import { resolveE2eDatabaseUrl } from "./local-database"

/** The fixed fixture workspace id, mirrored in the launcher's BINDINGS JSON. */
export const FIXED_WORKSPACE_ID = "c1ee15e0-0000-4000-8000-000000000141"
/** The synthetic App installation the fixture links and binding share. */
export const FIXED_INSTALLATION_ID = "1410000001"
/** The bound repository: a link stored with this id reads available. */
export const FIXED_REPOSITORY_ID = "1410000002"
export const FIXED_REPOSITORY_FULL_NAME = "cinzel-proof/app"
/** A repository the binding does not list: a link here reads unavailable. */
export const UNBOUND_REPOSITORY_ID = "1419999999"
export const UNBOUND_REPOSITORY_FULL_NAME = "cinzel-proof/unbound"
/** The App id the launcher sets in `GITHUB_APP_ID`. */
export const FIXED_APP_ID = "1410000000"
/** The unavailable link's row id: F1 asserts its absence from the view HTML. */
export const UNAVAILABLE_PR_ID = "c1ee15f2-0000-4000-8000-0000000000a3"
/** The synthetic head SHA stored by the fixtures; F1 asserts its absence too. */
export const SYNTHETIC_HEAD_SHA = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567"

/**
 * The synthetic GitHub configuration the locally focused round exports
 * together with `CINZEL_E2E_RELEASE_VIEW_GITHUB=1`: `GITHUB_APP_ID` =
 * `FIXED_APP_ID`, this JSON in `GITHUB_APP_BINDINGS`, and a PKCS#8-shape-only
 * PEM in `GITHUB_APP_PRIVATE_KEY` (what `parseGithubAppConfig` accepts). The
 * common CI round exports none of the three, so the integration reads
 * unconfigured and linked rows collapse to `unavailable`.
 */
export const FIXTURE_GITHUB_APP_BINDINGS = JSON.stringify([
  {
    workspaceId: FIXED_WORKSPACE_ID,
    installationId: FIXED_INSTALLATION_ID,
    repositories: [
      { id: FIXED_REPOSITORY_ID, fullName: FIXED_REPOSITORY_FULL_NAME },
    ],
  },
])

const NOW = 1_767_225_600_000 // 2026-01-01T00:00:00.000Z, fixed for the proof

export type FixtureDb = Client

/**
 * The runner database over the fixture's own connection. The busy timeout
 * covers only this connection: the product server reads the same file while
 * the proof seeds it, and a racing server read must not fail a seed write.
 */
export async function openFixtureDb(): Promise<FixtureDb> {
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  await db.execute("PRAGMA busy_timeout = 3000")
  return db
}

/** The signed-up account's id, by its (verified) e-mail. */
export async function userIdByEmail(
  db: FixtureDb,
  email: string,
): Promise<string> {
  const rows = await db.execute({
    args: [email],
    sql: "select id from user where email = ? limit 1",
  })
  const id = rows.rows[0]?.id
  if (typeof id !== "string") throw new Error(`no user for ${email}`)
  return id
}

export type PrFixture = {
  availability: "available" | "revoked"
  checkState: "none" | "pending" | "failed" | "succeeded" | "unknown"
  failStreak: number
  headSha: string
  installationId: string
  issueId: string
  /** null reads `awaiting`; the vocabulary collapses it into the row state. */
  lastReadAt: number | null
  prNumber: number
  prState: "open" | "closed" | "merged"
  prUrl: string
  repositoryId: string
}

/**
 * Writes one `issue_github_pr` projection. `availability`/`repositoryId`
 * decide available vs unavailable (the grant is re-checked on read against the
 * fixed binding); `lastReadAt`/`failStreak` decide fresh vs stale vs collapsed.
 * `or replace` re-points a re-run's row at the fresh UI-created issue instead
 * of failing on the fixed fixture id.
 */
export async function seedPrProjection(
  db: FixtureDb,
  input: PrFixture & { id: string },
): Promise<void> {
  await db.execute({
    args: [
      input.availability,
      input.checkState,
      NOW,
      input.failStreak,
      input.headSha,
      input.id,
      input.installationId,
      input.issueId,
      input.lastReadAt,
      input.prNumber,
      input.prState,
      input.prUrl,
      input.repositoryId,
      FIXED_WORKSPACE_ID,
    ],
    sql: `insert or replace into issue_github_pr
      (availability, checkState, createdAt, failStreak, headSha, id,
       installationId, issueId, lastReadAt, prNumber, prState, prUrl,
       repositoryId, workspaceId)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  })
}

/** The fixture workspace's project ids, by name. */
export async function projectIdByName(
  db: FixtureDb,
  name: string,
): Promise<string> {
  const rows = await db.execute({
    args: [FIXED_WORKSPACE_ID, name],
    sql: "select id from project where workspaceId = ? and name = ? limit 1",
  })
  const id = rows.rows[0]?.id
  if (typeof id !== "string") throw new Error(`no project ${name}`)
  return id
}

export async function issueIdByTitle(
  db: FixtureDb,
  title: string,
): Promise<string> {
  const rows = await db.execute({
    args: [FIXED_WORKSPACE_ID, title],
    sql: "select id from issue where workspaceId = ? and title = ? limit 1",
  })
  const id = rows.rows[0]?.id
  if (typeof id !== "string") throw new Error(`no issue ${title}`)
  return id
}

/**
 * Makes one fixture project overdue for an update by the owner: the queue's
 * third source keys on `leadUserId` + a `lastUpdateAt` older than the cadence.
 * The milestone issues then carry a `project_update` decision as well as the
 * draft, which is how the proof reaches the two-or-more `release-decisions`
 * branch.
 */
export async function makeProjectOverdue(
  db: FixtureDb,
  input: { leadUserId: string; projectId: string },
): Promise<void> {
  await db.execute({
    args: [input.leadUserId, NOW - 8 * 86_400_000, NOW, input.projectId],
    sql: `update project
      set leadUserId = ?, lastUpdateAt = ?, updatedAt = ?, health = 'missing_update'
      where id = ?`,
  })
}

export type DraftFixture = {
  draftId: string
  runId: string
  /** The issue the draft is linked to; null leaves it a targetless draft. */
  targetIssueId: string | null
  title: string
}

/**
 * Seeds one completed run, requested by `actorUserId`, whose draft is pending
 * and linked to `targetIssueId` (an explicit issue link). The requester is the
 * real fixture account, so the draft reaches the personal decision surfaces of
 * that user and not a second reader's. Both rows are `or replace` so a re-run
 * refreshes its own fixture rows.
 */
export async function seedPendingDraft(
  db: FixtureDb,
  input: DraftFixture & { actorUserId: string; teamId: string },
): Promise<void> {
  await db.execute({
    args: [
      input.actorUserId,
      input.targetIssueId,
      input.targetIssueId ? "issue" : "none",
      NOW,
      input.runId,
      "fake-chat",
      "Prova da visão de release",
      "fake",
      null,
      "pending",
      NOW - 1_000,
      "completed",
      FIXED_WORKSPACE_ID,
    ],
    sql: `insert or replace into agent_run
      (actorUserId, contextId, contextType, finishedAt, id, model, prompt,
       provider, resultText, reviewStatus, startedAt, status, workspaceId)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  })
  await db.execute({
    args: [
      NOW,
      input.draftId,
      "issue.create",
      JSON.stringify({ teamId: input.teamId, title: input.title }),
      input.runId,
      "pending",
      input.targetIssueId,
      input.targetIssueId ? "issue" : null,
      FIXED_WORKSPACE_ID,
    ],
    sql: `insert or replace into agent_draft
      (createdAt, id, kind, payload, runId, status, targetId, targetType,
       workspaceId)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  })
}

/**
 * The fixture workspace, its one team, and the owner membership that ties it
 * to the UI-signed-up account. Seeded before the browser switches into it; the
 * two projects, milestones and issues are created through the UI so their ids
 * are the product's own. Idempotent by design: the proof calls it once per
 * spec and never rewrites these rows for the same owner.
 */
export async function seedFixtureWorkspace(
  db: FixtureDb,
  input: { ownerId: string; ownerEmail: string },
): Promise<{ teamId: string }> {
  const teamId = "c1ee15e1-0000-4000-8000-000000000141"
  // `or ignore`: the proof runs several specs over the runner's one database.
  await db.execute({
    args: [NOW, FIXED_WORKSPACE_ID, NOW],
    sql: `insert or ignore into workspace (createdAt, description, id, name, slug, updatedAt)
      values (?, 'Fixture da visão de release', ?, 'Workspace Release', 'ws-release', ?)`,
  })
  // The membership id is per owner: each spec signs up its own fixture owner
  // and a fixed id would make the second owner's `insert or ignore` vanish.
  await db.execute({
    args: [
      NOW,
      input.ownerEmail.toLowerCase(),
      `c1ee15e2-${input.ownerId}`,
      NOW,
      input.ownerId,
      FIXED_WORKSPACE_ID,
    ],
    sql: `insert or ignore into workspace_membership
      (createdAt, email, id, role, updatedAt, userId, workspaceId)
      values (?, ?, ?, 'owner', ?, ?, ?)`,
  })
  await db.execute({
    args: [NOW, teamId, NOW, FIXED_WORKSPACE_ID],
    sql: `insert or ignore into team
      (color, createdAt, cycleSequence, description, icon, id, issueSequence,
       key, name, updatedAt, workspaceId)
      values ('', ?, 0, '', 'users', ?, 0, 'REL', 'Release', ?, ?)`,
  })
  // A silently-skipped team row reads as "create a team first" in the
  // composer; fail here, naming the pair, instead of losing the spec later.
  const teamRow = await db.execute({
    args: [teamId, FIXED_WORKSPACE_ID],
    sql: "select id from team where id = ? and workspaceId = ? limit 1",
  })
  if (teamRow.rows.length !== 1)
    throw new Error("fixture team does not belong to the fixture workspace")
  return { teamId }
}
