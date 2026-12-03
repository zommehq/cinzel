import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq, inArray } from "drizzle-orm"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { GithubCiState, GithubPrState } from "@/lib/github-pr"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  GITHUB_PR_LINKED_EVENT,
  GITHUB_PR_UNLINKED_EVENT,
  type GithubPrGrantReader,
  type GithubPrVerifier,
  linkGithubPr,
  loadGithubPrLink,
} from "@/server/commands/github-pr"
import { deleteIssue, restoreIssue } from "@/server/commands/issue"
import type { AppDatabase } from "@/server/commands/types"
import {
  activityEvent,
  githubPrInstallation,
  issueGithubPr,
  issue as issueTable,
} from "@/server/db/schema"
import {
  createFileDb,
  createMemoryDb,
  type FileDb,
  seedOwner,
} from "@/server/test/memory-db"
import {
  type GithubAppAdapter,
  GithubError,
  type GithubInspection,
} from "./api"
import type { GithubAppConfig } from "./config"
import { deadlineFetch, type GithubPrTickResult, runGithubPrTick } from "./tick"

const NOW = new Date("2026-12-01T12:00:00.000Z")
const OPEN_MS = 120_000

const INSTALL_A = "550112"
const REPO_A = "374546558"
const FULL_A = "zomme/cinzel"
const URL_A = `https://github.com/${FULL_A}/pull/42`
const INSTALL_B = "778899"
const REPO_B = "111222333"
const FULL_B = "zomme/other"
const URL_B = `https://github.com/${FULL_B}/pull/7`
const SHA_OLD = "a".repeat(40)
const SHA_NEW = "b".repeat(40)

type InspectionInput = {
  pullRequestNumber: number
  repositoryId: string
  workspaceId: string
}

function fullNameFor(repositoryId: string): string {
  return repositoryId === REPO_A ? FULL_A : FULL_B
}

function inspectionFor(
  input: InspectionInput,
  over: Partial<GithubInspection> = {},
): GithubInspection {
  return {
    baseRepoFullName: fullNameFor(input.repositoryId),
    checks: { state: "succeeded" },
    headSha: SHA_NEW,
    pullRequestNumber: input.pullRequestNumber,
    pullRequestState: "open",
    repositoryId: input.repositoryId,
    ...over,
  }
}

function makeAdapter(
  handler: (input: InspectionInput, callIndex: number) => Promise<unknown>,
) {
  const calls: InspectionInput[] = []
  const adapter: GithubAppAdapter = {
    async inspectPullRequest(input) {
      calls.push(input)
      return handler(input, calls.length) as Promise<GithubInspection>
    },
  }
  return { adapter, calls }
}

function deferredInspection() {
  let resolve!: (value: GithubInspection) => void
  const promise = new Promise<GithubInspection>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** Flushes macrotasks until the condition holds (shared fake adapters). */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let round = 0; round < 500; round += 1) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error(`condition never held: ${what}`)
}

/** A throwaway RS256 PKCS#8 PEM so the real adapter can sign a JWT. */
async function testPem(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 1024,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )
  const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey)
  let binary = ""
  for (const byte of new Uint8Array(der)) {
    binary += String.fromCharCode(byte)
  }
  const body = btoa(binary).replace(/(.{64})/g, "$1\n")
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`
}

type WorkspaceFixture = { teamId: string; workspaceId: string }

type Ctx = {
  actor: WorkspaceActor
  config: GithubAppConfig
  db: AppDatabase
  now: () => Date
  setClock: (instant: Date) => void
  teamId: string
  workspaceId: string
  workspaceTwo: WorkspaceFixture
}

/** Two real workspaces; the config binds one installation to each. */
async function setupOn(db: AppDatabase): Promise<Ctx> {
  const owner = await seedOwner(db, { email: "a@x.local", name: "A", now: NOW })
  const other = await seedOwner(db, { email: "b@x.local", name: "B", now: NOW })
  let clockMs = NOW.getTime()
  const config: GithubAppConfig = {
    appId: "4242",
    bindings: [
      {
        installationId: INSTALL_A,
        repositories: [{ fullName: FULL_A, id: REPO_A }],
        workspaceId: owner.workspaceId,
      },
      {
        installationId: INSTALL_B,
        repositories: [{ fullName: FULL_B, id: REPO_B }],
        workspaceId: other.workspaceId,
      },
    ],
    privateKey: "PEM",
  }
  return {
    actor: owner.actor,
    config,
    db,
    now: () => new Date(clockMs),
    setClock: (instant) => {
      clockMs = instant.getTime()
    },
    teamId: owner.teamId,
    workspaceId: owner.workspaceId,
    workspaceTwo: { teamId: other.teamId, workspaceId: other.workspaceId },
  }
}

function setup(): Promise<Ctx> {
  return setupOn(createMemoryDb())
}

async function makeIssue(
  db: AppDatabase,
  o: { id: string; teamId: string; workspaceId: string },
): Promise<void> {
  await db.insert(issueTable).values({
    createdAt: NOW,
    id: o.id,
    key: `PR-${o.id}`,
    number: 1,
    teamId: o.teamId,
    title: "tick target",
    updatedAt: NOW,
    workspaceId: o.workspaceId,
  })
}

type SeedLink = {
  checkState?: GithubCiState | null
  failStreak?: number
  headSha?: string | null
  id: string
  installationId: string
  issueId: string
  lastReadAt?: Date | null
  nextReadAt?: Date | null
  prNumber?: number
  prState?: GithubPrState | null
  prUrl: string
  repositoryId: string
  workspaceId: string
}

async function seedLink(db: AppDatabase, o: SeedLink): Promise<void> {
  await db.insert(issueGithubPr).values({
    availability: "available",
    checkState: o.checkState ?? null,
    createdAt: NOW,
    failStreak: o.failStreak ?? 0,
    headSha: o.headSha ?? null,
    id: o.id,
    installationId: o.installationId,
    issueId: o.issueId,
    lastReadAt: o.lastReadAt ?? null,
    nextReadAt: o.nextReadAt === undefined ? NOW : o.nextReadAt,
    prNumber: o.prNumber ?? 42,
    prState: o.prState ?? null,
    prUrl: o.prUrl,
    repositoryId: o.repositoryId,
    workspaceId: o.workspaceId,
  })
}

/** The one-occurrence link every single-installation test uses. */
async function seedStandardLink(ctx: Ctx, over: Partial<SeedLink> = {}) {
  await seedLink(ctx.db, {
    id: "link-1",
    installationId: INSTALL_A,
    issueId: "issue-1",
    prUrl: URL_A,
    repositoryId: REPO_A,
    workspaceId: ctx.workspaceId,
    ...over,
  })
}

async function linkRow(db: AppDatabase, id: string) {
  const rows = await db
    .select()
    .from(issueGithubPr)
    .where(eq(issueGithubPr.id, id))
  return rows[0] ?? null
}

async function installRow(db: AppDatabase, installationId: string) {
  const rows = await db
    .select()
    .from(githubPrInstallation)
    .where(eq(githubPrInstallation.installationId, installationId))
  return rows[0] ?? null
}

async function githubEventCount(db: AppDatabase): Promise<number> {
  const rows = await db
    .select({ type: activityEvent.type })
    .from(activityEvent)
    .where(
      inArray(activityEvent.type, [
        GITHUB_PR_LINKED_EVENT,
        GITHUB_PR_UNLINKED_EVENT,
      ]),
    )
  return rows.length
}

function ran(result: GithubPrTickResult): {
  busyInstallations: number
  failed: number
  inspected: number
  refreshed: number
  revoked: number
} {
  if (result.status !== "ran") {
    throw new Error(`expected ran, got ${result.status}`)
  }
  return result
}

/** Reads the projection of `link-1` (workspace one) at an injected instant. */
function loadLinkQuality(ctx: Ctx, now: Date) {
  const readGrant: GithubPrGrantReader = async () => ({
    installationId: INSTALL_A,
    repositoryId: REPO_A,
  })
  return loadGithubPrLink(ctx.db, {
    actor: ctx.actor,
    issueId: "issue-1",
    now,
    readGrant,
  })
}

const tickLog: FileDb[] = []
afterEach(() => {
  for (const handle of tickLog.splice(0)) handle.close()
})

describe("runGithubPrTick", () => {
  test("no configuration returns off before the database is resolved", async () => {
    let resolved = false
    const result = await runGithubPrTick({
      config: null,
      db: () => {
        resolved = true
        return createMemoryDb()
      },
    })
    expect(result).toEqual({ status: "off" })
    expect(resolved).toBe(false)
  })

  test("one inspection per installation when two ticks race on separate handles; the other installation stays eligible; no db lock across the network", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-tick-race-"))
    const path = join(dir, "race.db")
    const handles: FileDb[] = []
    try {
      const first = createFileDb(path)
      const second = createFileDb(path, { skipMigrations: true })
      const probe = createFileDb(path, { skipMigrations: true })
      handles.push(first, second, probe)
      const ctx = await setupOn(first.db)
      await makeIssue(first.db, {
        id: "issue-a",
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await makeIssue(first.db, {
        id: "issue-b",
        teamId: ctx.workspaceTwo.teamId,
        workspaceId: ctx.workspaceTwo.workspaceId,
      })
      await seedLink(first.db, {
        id: "link-a",
        installationId: INSTALL_A,
        issueId: "issue-a",
        prUrl: URL_A,
        repositoryId: REPO_A,
        workspaceId: ctx.workspaceId,
      })
      await seedLink(first.db, {
        id: "link-b",
        installationId: INSTALL_B,
        issueId: "issue-b",
        prNumber: 7,
        prUrl: URL_B,
        repositoryId: REPO_B,
        workspaceId: ctx.workspaceTwo.workspaceId,
      })

      const calls: InspectionInput[] = []
      const gates = { a: deferredInspection(), b: deferredInspection() }
      const fake = (): GithubAppAdapter => ({
        async inspectPullRequest(input) {
          calls.push(input)
          return input.repositoryId === REPO_A
            ? gates.a.promise
            : gates.b.promise
        },
      })
      const now = () => NOW
      const raceA = runGithubPrTick({
        adapter: fake(),
        config: ctx.config,
        db: () => first.db,
        now,
      })
      const raceB = runGithubPrTick({
        adapter: fake(),
        config: ctx.config,
        db: () => second.db,
        now,
      })
      await until(
        () =>
          calls.some((call) => call.repositoryId === REPO_A) &&
          calls.some((call) => call.repositoryId === REPO_B),
        "both installations inspected",
      )
      // Exactly one call per installation: the loser's claim fenced out,
      // no matter which handle won which installation.
      expect(calls.filter((call) => call.repositoryId === REPO_A)).toHaveLength(
        1,
      )
      expect(calls.filter((call) => call.repositoryId === REPO_B)).toHaveLength(
        1,
      )
      // While the remote wait runs, a third connection writes freely: no
      // database write transaction is held across the network.
      await probe.db
        .update(issueTable)
        .set({ title: "concurrent write" })
        .where(eq(issueTable.id, "issue-a"))
      gates.a.resolve(
        inspectionFor({
          pullRequestNumber: 42,
          repositoryId: REPO_A,
          workspaceId: ctx.workspaceId,
        }),
      )
      gates.b.resolve(
        inspectionFor({
          pullRequestNumber: 7,
          repositoryId: REPO_B,
          workspaceId: ctx.workspaceTwo.workspaceId,
        }),
      )
      const [resultA, resultB] = await Promise.all([raceA, raceB])
      const [ranA, ranB] = [ran(resultA), ran(resultB)]
      expect(ranA.inspected + ranB.inspected).toBe(2)
      expect(ranA.refreshed + ranB.refreshed).toBe(2)
      // Both caches landed once, at the shared instant; leases are released.
      expect((await linkRow(first.db, "link-a"))?.lastReadAt).toEqual(NOW)
      expect((await linkRow(first.db, "link-b"))?.lastReadAt).toEqual(NOW)
      expect((await installRow(first.db, INSTALL_A))?.leaseToken).toBeNull()
      expect((await installRow(first.db, INSTALL_B))?.leaseToken).toBeNull()
      expect(await githubEventCount(first.db)).toBe(0)
    } finally {
      for (const handle of handles) handle.close()
      rmSync(dir, { force: true, recursive: true })
    }
  })

  test("a takeover fences the old conclusion and the old release", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx)
    const gate = deferredInspection()
    const { adapter, calls } = makeAdapter(() => gate.promise)
    const pass = runGithubPrTick({
      adapter,
      config: ctx.config,
      db: () => ctx.db,
      now: ctx.now,
    })
    await until(() => calls.length === 1, "the inspection started")
    // A new execution takes the installation over while the old wait runs.
    const NEW_TOKEN = "f".repeat(32)
    await ctx.db
      .update(githubPrInstallation)
      .set({
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        leaseToken: NEW_TOKEN,
      })
      .where(eq(githubPrInstallation.installationId, INSTALL_A))
    gate.resolve(
      inspectionFor({
        pullRequestNumber: 42,
        repositoryId: REPO_A,
        workspaceId: ctx.workspaceId,
      }),
    )
    const summary = ran(await pass)
    expect(summary.inspected).toBe(1)
    // The conclusion was fenced out: the cache stayed exactly as it was.
    const row = await linkRow(ctx.db, "link-1")
    expect(row?.lastReadAt).toBeNull()
    expect(row?.headSha).toBeNull()
    expect(row?.failStreak).toBe(0)
    expect(row?.nextReadAt).toEqual(NOW)
    expect(summary.refreshed).toBe(0)
    expect(summary.failed).toBe(0)
    // And the release of the dead holder left the new lease standing.
    expect(await installRow(ctx.db, INSTALL_A)).toMatchObject({
      leaseToken: NEW_TOKEN,
    })
    expect(await githubEventCount(ctx.db)).toBe(0)
  })

  test("an expired lease fences the conclusion of its own old holder", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx)
    const gate = deferredInspection()
    const { adapter, calls } = makeAdapter(() => gate.promise)
    const pass = runGithubPrTick({
      adapter,
      config: ctx.config,
      db: () => ctx.db,
      now: ctx.now,
    })
    await until(() => calls.length === 1, "the inspection started")
    // The lease of this very pass expired while the wait ran.
    await ctx.db
      .update(githubPrInstallation)
      .set({ leaseExpiresAt: new Date(NOW.getTime() - 1) })
      .where(eq(githubPrInstallation.installationId, INSTALL_A))
    gate.resolve(
      inspectionFor({
        pullRequestNumber: 42,
        repositoryId: REPO_A,
        workspaceId: ctx.workspaceId,
      }),
    )
    const summary = ran(await pass)
    expect(summary.refreshed).toBe(0)
    const row = await linkRow(ctx.db, "link-1")
    expect(row?.lastReadAt).toBeNull()
    expect(row?.headSha).toBeNull()
  })

  test("a replacement during the wait drops the old conclusion: occurrence id, not issue id", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, { id: "link-old" })
    const gate = deferredInspection()
    const { adapter, calls } = makeAdapter(() => gate.promise)
    const pass = runGithubPrTick({
      adapter,
      config: ctx.config,
      db: () => ctx.db,
      now: ctx.now,
    })
    await until(() => calls.length === 1, "the inspection started")
    // The user links another PR mid-flight: delete + fresh occurrence.
    await ctx.db.delete(issueGithubPr).where(eq(issueGithubPr.id, "link-old"))
    await seedStandardLink(ctx, { id: "link-new" })
    gate.resolve(
      inspectionFor({
        pullRequestNumber: 42,
        repositoryId: REPO_A,
        workspaceId: ctx.workspaceId,
      }),
    )
    const summary = ran(await pass)
    expect(summary.refreshed).toBe(0)
    expect(await linkRow(ctx.db, "link-old")).toBeNull()
    // The new occurrence keeps its clean cache (no write addressed the issue).
    const fresh = await linkRow(ctx.db, "link-new")
    expect(fresh?.lastReadAt).toBeNull()
    expect(fresh?.headSha).toBeNull()
  })

  test("admission takes the earliest-due links first (not insertion order), capped per tick", async () => {
    const ctx = await setup()
    // Ids in reverse due order: admission must follow `nextReadAt`, id only
    // as tiebreaker. The latest-due link has no slot in this pass. One link
    // per issue (the table allows at most one row per issue).
    for (let step = 1; step <= 5; step += 1) {
      await makeIssue(ctx.db, {
        id: `issue-${step}`,
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedStandardLink(ctx, {
        id: `link-${step}`,
        issueId: `issue-${step}`,
        nextReadAt: new Date(NOW.getTime() - (step - 1) * 1_000),
      })
    }
    const { adapter, calls } = makeAdapter(async (input) =>
      inspectionFor(input),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary.inspected).toBe(4)
    expect(summary.refreshed).toBe(4)
    expect(calls).toHaveLength(4)
    // link-5 is the earliest due; link-1 is the latest and stays untouched.
    expect((await linkRow(ctx.db, "link-5"))?.lastReadAt).toEqual(NOW)
    expect((await linkRow(ctx.db, "link-2"))?.lastReadAt).toEqual(NOW)
    expect((await linkRow(ctx.db, "link-1"))?.lastReadAt).toBeNull()
    expect((await linkRow(ctx.db, "link-1"))?.nextReadAt).toEqual(NOW)
  })

  test("a backlog of links without a live concession cannot hide the working one", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-b",
      teamId: ctx.workspaceTwo.teamId,
      workspaceId: ctx.workspaceTwo.workspaceId,
    })
    // 33 stale links pin an installation the configuration no longer
    // grants, all due earlier than the one link this pass can work (one
    // link per issue).
    for (let step = 0; step < 33; step += 1) {
      await makeIssue(ctx.db, {
        id: `issue-s-${step}`,
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedLink(ctx.db, {
        id: `stale-${step}`,
        installationId: "999999",
        issueId: `issue-s-${step}`,
        nextReadAt: new Date(NOW.getTime() - 1_000),
        prUrl: URL_A,
        repositoryId: REPO_A,
        workspaceId: ctx.workspaceId,
      })
    }
    await seedLink(ctx.db, {
      id: "link-b",
      installationId: INSTALL_B,
      issueId: "issue-b",
      prNumber: 7,
      prUrl: URL_B,
      repositoryId: REPO_B,
      workspaceId: ctx.workspaceTwo.workspaceId,
    })
    const { adapter, calls } = makeAdapter(async (input) =>
      inspectionFor(input),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    // The stale rows never consume the scan window (SQL discrimination):
    // the working link is seen and refreshed although it is due later.
    expect(summary.inspected).toBe(1)
    expect(summary.refreshed).toBe(1)
    expect(calls).toEqual([
      {
        pullRequestNumber: 7,
        repositoryId: REPO_B,
        workspaceId: ctx.workspaceTwo.workspaceId,
      },
    ])
    expect((await linkRow(ctx.db, "link-b"))?.lastReadAt).toEqual(NOW)
    // No lease was claimed for the ungranted installation.
    expect(await installRow(ctx.db, "999999")).toBeNull()
  })

  test("an installation parked on a cooldown cannot fill the scan window", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-b",
      teamId: ctx.workspaceTwo.teamId,
      workspaceId: ctx.workspaceTwo.workspaceId,
    })
    // 32 grant-valid links (one per issue), earlier than everything,
    // behind an active cooldown of their installation.
    for (let step = 0; step < 32; step += 1) {
      await makeIssue(ctx.db, {
        id: `issue-h-${step}`,
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedStandardLink(ctx, {
        id: `hold-${step}`,
        issueId: `issue-h-${step}`,
        nextReadAt: new Date(NOW.getTime() - 1_000),
      })
    }
    await ctx.db.insert(githubPrInstallation).values({
      cooldownUntil: new Date(NOW.getTime() + 60_000),
      installationId: INSTALL_A,
    })
    await seedLink(ctx.db, {
      id: "link-b",
      installationId: INSTALL_B,
      issueId: "issue-b",
      prNumber: 7,
      prUrl: URL_B,
      repositoryId: REPO_B,
      workspaceId: ctx.workspaceTwo.workspaceId,
    })
    const { adapter, calls } = makeAdapter(async (input) =>
      inspectionFor(input),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary.inspected).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.repositoryId).toBe(REPO_B)
    expect((await linkRow(ctx.db, "link-b"))?.lastReadAt).toEqual(NOW)
    for (const id of ["hold-0", "hold-31"]) {
      expect((await linkRow(ctx.db, id))?.lastReadAt).toBeNull()
    }
    // The cooldown itself is untouched by the pass.
    expect(await installRow(ctx.db, INSTALL_A)).toMatchObject({
      cooldownUntil: new Date(NOW.getTime() + 60_000),
      leaseToken: null,
    })
  })

  test("issues in the trash cannot fill the scan window; restoring works them again", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-b",
      teamId: ctx.workspaceTwo.teamId,
      workspaceId: ctx.workspaceTwo.workspaceId,
    })
    // 33 due links (one per issue) on the bound installation, all sent to
    // the trash through the domain command — which keeps the link rows and
    // their due times. Every one of them is due earlier than the live link.
    for (let step = 0; step < 33; step += 1) {
      const issueId = `issue-s-${step}`
      await makeIssue(ctx.db, {
        id: issueId,
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedLink(ctx.db, {
        id: `stale-${step}`,
        installationId: INSTALL_A,
        issueId,
        nextReadAt: new Date(NOW.getTime() - 1_000),
        prUrl: URL_A,
        repositoryId: REPO_A,
        workspaceId: ctx.workspaceId,
      })
      await deleteIssue(ctx.db, { actor: ctx.actor, issueId, now: NOW })
    }
    await seedLink(ctx.db, {
      id: "link-b",
      installationId: INSTALL_B,
      issueId: "issue-b",
      prNumber: 7,
      prUrl: URL_B,
      repositoryId: REPO_B,
      workspaceId: ctx.workspaceTwo.workspaceId,
    })
    const { adapter, calls } = makeAdapter(async (input) =>
      inspectionFor(input),
    )
    const first = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    // The trashed rows never consume the window (SQL discrimination): the
    // live link on the later installation is seen and refreshed.
    expect(first).toMatchObject({ inspected: 1, refreshed: 1 })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.repositoryId).toBe(REPO_B)
    expect((await linkRow(ctx.db, "link-b"))?.lastReadAt).toEqual(NOW)
    // Control: back from the trash, the links are worked again — the pass
    // takes the four earliest, all restored ones.
    for (let step = 0; step < 33; step += 1) {
      await restoreIssue(ctx.db, {
        actor: ctx.actor,
        issueId: `issue-s-${step}`,
        now: NOW,
      })
    }
    ctx.setClock(new Date(NOW.getTime() + OPEN_MS))
    const second = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(second).toMatchObject({ inspected: 4, refreshed: 4 })
    expect((await linkRow(ctx.db, "stale-0"))?.lastReadAt).toEqual(
      new Date(NOW.getTime() + OPEN_MS),
    )
    // link-b was refreshed in the first pass and waits out its window here.
    expect((await linkRow(ctx.db, "link-b"))?.lastReadAt).toEqual(NOW)
  })

  test("one whole inspection cut at six seconds counts as one failed read", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    try {
      vi.setSystemTime(NOW)
      const ctx = await setup()
      await makeIssue(ctx.db, {
        id: "issue-1",
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedStandardLink(ctx, {
        checkState: "succeeded",
        headSha: SHA_OLD,
        lastReadAt: new Date(NOW.getTime() - 10_000),
        prState: "open",
      })
      // The seam answers after the whole-call ceiling — the pass must not
      // wait for it.
      const late = deferredInspection()
      const { adapter } = makeAdapter(() => late.promise)
      const pass = runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: () => new Date(),
      })
      await vi.advanceTimersByTimeAsync(6_000 - 1)
      let settled = false
      void pass.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(1)
      const summary = ran(await pass)
      expect(settled).toBe(true)
      expect(summary).toMatchObject({ failed: 1, inspected: 1, refreshed: 0 })
      const row = await linkRow(ctx.db, "link-1")
      // The snapshot stands, marked delayed; the link retries after its window.
      expect(row?.checkState).toBe("succeeded")
      expect(row?.headSha).toBe(SHA_OLD)
      expect(row?.lastReadAt).toEqual(new Date(NOW.getTime() - 10_000))
      expect(row?.failStreak).toBe(1)
      // The retry is one window after the failure instant — which is when
      // the ceiling cut: the start instant plus the six seconds.
      expect(row?.nextReadAt).toEqual(new Date(NOW.getTime() + 6_000 + OPEN_MS))
    } finally {
      vi.useRealTimers()
    }
  })

  test("the real adapter: the six-second ceiling aborts the fetch and blocks the late request", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    try {
      vi.setSystemTime(NOW)
      const ctx = await setup()
      await makeIssue(ctx.db, {
        id: "issue-1",
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedStandardLink(ctx)
      const config: GithubAppConfig = {
        ...ctx.config,
        privateKey: await testPem(),
      }
      const fetchCalls: { aborted: () => boolean; url: string }[] = []
      const prBody = {
        base: { repo: { full_name: FULL_A, id: Number(REPO_A) } },
        head: { sha: SHA_NEW },
        number: 42,
        state: "open",
      }
      const fetchImpl = ((
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = String(input)
        const signal = init?.signal
        fetchCalls.push({ aborted: () => signal?.aborted === true, url })
        if (url.includes("/access_tokens")) {
          return Promise.resolve(Response.json({ token: "tok" }))
        }
        // The pull request answers at fake t = 7 s — after the ceiling.
        return new Promise<Response>((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new Error("fetch aborted")),
            { once: true },
          )
          setTimeout(() => resolve(Response.json(prBody)), 7_000)
        })
      }) as unknown as typeof fetch
      const pass = runGithubPrTick({
        config,
        db: () => ctx.db,
        fetchImpl,
        now: () => new Date(),
      })
      // The real adapter signs its JWT through WebCrypto, which completes
      // on real event-loop turns: give those turns before the virtual
      // clock moves, with the fake clock standing still at NOW.
      for (let round = 0; round < 400 && fetchCalls.length < 2; round += 1) {
        await new Promise((resolve) => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(0)
      }
      // Both the token mint and the pull request request are in flight
      // when the ceiling arrives.
      expect(fetchCalls).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(6_000)
      const summary = ran(await pass)
      expect(summary).toMatchObject({ failed: 1, inspected: 1, refreshed: 0 })
      // The in-flight request observed the abort …
      expect(fetchCalls).toHaveLength(2)
      expect(fetchCalls[1]?.aborted()).toBe(true)
      // … and when the late answer would have arrived, no further request
      // of that inspection reaches the transport anymore.
      await vi.advanceTimersByTimeAsync(1_500)
      expect(fetchCalls).toHaveLength(2)
      const row = await linkRow(ctx.db, "link-1")
      expect(row?.failStreak).toBe(1)
      // Retries one window after the failure instant (the ceiling cut).
      expect(row?.nextReadAt).toEqual(new Date(NOW.getTime() + 6_000 + OPEN_MS))
      expect((await installRow(ctx.db, INSTALL_A))?.leaseToken).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  test("the real adapter: a body still streaming at the ceiling is aborted too", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    try {
      vi.setSystemTime(NOW)
      const ctx = await setup()
      await makeIssue(ctx.db, {
        id: "issue-1",
        teamId: ctx.teamId,
        workspaceId: ctx.workspaceId,
      })
      await seedStandardLink(ctx)
      const config: GithubAppConfig = {
        ...ctx.config,
        privateKey: await testPem(),
      }
      const urls: string[] = []
      let bodyAbortAt: number | undefined
      const fetchImpl = ((
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = String(input)
        urls.push(url)
        if (url.includes("/access_tokens")) {
          // The token only answers at virtual t = 5 s. The pull request
          // then has its headers right away and a body that never lands —
          // so only the transport signal can end that read.
          return new Promise<Response>((resolve) => {
            setTimeout(() => resolve(Response.json({ token: "tok" })), 5_000)
          })
        }
        const signal = init?.signal
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener(
              "abort",
              () => {
                bodyAbortAt = Date.now()
                controller.error(new Error("body aborted"))
              },
              { once: true },
            )
          },
        })
        return Promise.resolve(new Response(body))
      }) as unknown as typeof fetch
      const pass = runGithubPrTick({
        config,
        db: () => ctx.db,
        fetchImpl,
        now: () => new Date(),
      })
      // Real event-loop turns for the WebCrypto signing, then the token
      // lands at the virtual five seconds and the PR request starts.
      for (let round = 0; round < 400 && urls.length < 1; round += 1) {
        await new Promise((resolve) => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(0)
      }
      await vi.advanceTimersByTimeAsync(5_000)
      for (let round = 0; round < 400 && urls.length < 2; round += 1) {
        await new Promise((resolve) => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(urls).toHaveLength(2)
      expect(bodyAbortAt).toBeUndefined()
      // Virtual six seconds: the whole-inspection ceiling.
      await vi.advanceTimersByTimeAsync(1_000)
      // The body reader observed the deadline through the transport signal
      // at the cut itself — not later through the adapter's own per-request
      // timer (which would only kill the read at 5 s + 6 s = 11 s).
      expect(bodyAbortAt).toBe(NOW.getTime() + 6_000)
      const summary = ran(await pass)
      expect(summary).toMatchObject({ failed: 1, inspected: 1, refreshed: 0 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(urls).toHaveLength(2)
      const row = await linkRow(ctx.db, "link-1")
      expect(row?.failStreak).toBe(1)
      expect(row?.nextReadAt).toEqual(new Date(NOW.getTime() + 6_000 + OPEN_MS))
      expect((await installRow(ctx.db, INSTALL_A))?.leaseToken).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  test("deadlineFetch: an already-deadline-aborted call rejects without a socket", async () => {
    let touched = 0
    const base = (() => {
      touched += 1
      return Promise.resolve(new Response("x"))
    }) as unknown as typeof fetch
    const wrapped = deadlineFetch(base, AbortSignal.abort())
    await expect(wrapped("https://example.invalid/x")).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(touched).toBe(0)
  })

  test("a fresh head with unknown checks replaces the cached CI, and the quality reads back fresh then stale", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, {
      checkState: "succeeded",
      headSha: SHA_OLD,
      lastReadAt: new Date(NOW.getTime() - 30_000),
      prState: "open",
    })
    const { adapter } = makeAdapter(async (input) =>
      inspectionFor(input, {
        checks: { state: "unknown" },
        headSha: SHA_NEW,
      }),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary).toMatchObject({ failed: 0, refreshed: 1 })
    const row = await linkRow(ctx.db, "link-1")
    // The new SHA never keeps the old CI, not even as an `unknown` omission.
    expect(row).toMatchObject({
      checkState: "unknown",
      failStreak: 0,
      headSha: SHA_NEW,
      lastReadAt: NOW,
      nextReadAt: new Date(NOW.getTime() + OPEN_MS),
      prState: "open",
    })
    // Read-back of the quality through the authorized projection.
    expect(await loadLinkQuality(ctx, NOW)).toMatchObject({ quality: "fresh" })
    expect(
      await loadLinkQuality(ctx, new Date(NOW.getTime() + 240_000)),
    ).toMatchObject({ quality: "stale" })
  })

  test("an access refusal keeps the occurrence, clears the snapshot, and survives the next pass", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, {
      checkState: "succeeded",
      headSha: SHA_OLD,
      lastReadAt: new Date(NOW.getTime() - 10_000),
      prState: "open",
    })
    const { adapter, calls } = makeAdapter(async () => {
      throw new GithubError("access_denied")
    })
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary).toMatchObject({ failed: 0, refreshed: 0, revoked: 1 })
    const row = await linkRow(ctx.db, "link-1")
    // Only the occurrence stands — url aside, everything of the cache is gone.
    expect(row).toMatchObject({
      availability: "revoked",
      checkState: null,
      failStreak: 0,
      headSha: null,
      lastReadAt: null,
      nextReadAt: null,
      prState: null,
    })
    expect(await githubEventCount(ctx.db)).toBe(0)
    // A later pass does not resurrect it: the refusal stands until someone
    // re-links under a live grant.
    const second = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(second.inspected).toBe(0)
    expect(calls).toHaveLength(1)
    // A new link under the same live grant recovers availability with a
    // clean, due row (the link command writes the fresh occurrence).
    const readGrant: GithubPrGrantReader = async () => ({
      installationId: INSTALL_A,
      repositoryId: REPO_A,
    })
    const verify: GithubPrVerifier = async ({ grant, ref }) => ({
      prNumber: ref.number,
      repositoryId: grant.repositoryId,
    })
    const view = await linkGithubPr(ctx.db, {
      actor: ctx.actor,
      issueId: "issue-1",
      now: NOW,
      readGrant,
      url: URL_A,
      verify,
    })
    expect(view.id).not.toBe("link-1")
    expect(await linkRow(ctx.db, "link-1")).toBeNull()
    const recovered = await linkRow(ctx.db, view.id)
    expect(recovered).toMatchObject({
      availability: "available",
      checkState: null,
      lastReadAt: null,
      nextReadAt: NOW,
    })
  })

  test("transient errors keep the snapshot, delay it, and three in a row read unavailable until a success resets", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, {
      checkState: "succeeded",
      headSha: SHA_OLD,
      lastReadAt: new Date(NOW.getTime() - 10_000),
      prState: "open",
    })
    const failing = makeAdapter(async () => {
      throw new GithubError("temporary")
    })
    const passAt = async (offsetMs: number, adapter: GithubAppAdapter) => {
      ctx.setClock(new Date(NOW.getTime() + offsetMs))
      return ran(
        await runGithubPrTick({
          adapter,
          config: ctx.config,
          db: () => ctx.db,
          now: ctx.now,
        }),
      )
    }
    const first = await passAt(OPEN_MS, failing.adapter)
    expect(first.failed).toBe(1)
    let row = await linkRow(ctx.db, "link-1")
    expect(row?.failStreak).toBe(1)
    expect(row?.checkState).toBe("succeeded")
    expect(row?.lastReadAt).toEqual(new Date(NOW.getTime() - 10_000))
    // One failure already delays the snapshot (grant still valid, shown).
    expect(
      await loadLinkQuality(ctx, new Date(NOW.getTime() + OPEN_MS)),
    ).toMatchObject({ availability: "available", quality: "stale" })
    await passAt(2 * OPEN_MS, failing.adapter)
    row = await linkRow(ctx.db, "link-1")
    expect(row?.failStreak).toBe(2)
    const third = await passAt(3 * OPEN_MS, failing.adapter)
    expect(third.failed).toBe(1)
    // Three consecutive failures: unavailable, even under the live grant.
    expect(
      await loadLinkQuality(ctx, new Date(NOW.getTime() + 3 * OPEN_MS)),
    ).toEqual({ availability: "unavailable", linkId: "link-1" })
    // A success restarts the streak and the snapshot reads fresh again.
    const ok = makeAdapter(async (input) => inspectionFor(input))
    const fourth = await passAt(4 * OPEN_MS, ok.adapter)
    expect(fourth.refreshed).toBe(1)
    row = await linkRow(ctx.db, "link-1")
    expect(row?.failStreak).toBe(0)
    expect(
      await loadLinkQuality(ctx, new Date(NOW.getTime() + 4 * OPEN_MS)),
    ).toMatchObject({ quality: "fresh" })
    // Every pass was one cache update at most and wrote no audit at all.
    expect(await githubEventCount(ctx.db)).toBe(0)
  })

  test("a rate limit installs a durable cooldown (60 s floor) that later passes honor", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, { id: "link-1" })
    await makeIssue(ctx.db, {
      id: "issue-2",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, { id: "link-2", issueId: "issue-2" })
    let firstCall = true
    const { adapter, calls } = makeAdapter(async (input) => {
      if (firstCall) {
        firstCall = false
        // A reset only 30 s ahead: the floor of 60 s must raise it.
        throw new GithubError("rate_limited", NOW.getTime() + 30_000)
      }
      return inspectionFor(input)
    })
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    // The cooldown discovered mid-installation stopped its own second link.
    expect(summary.inspected).toBe(1)
    expect(summary.failed).toBe(1)
    expect(calls).toHaveLength(1)
    const state = await installRow(ctx.db, INSTALL_A)
    expect(state?.cooldownUntil).toEqual(new Date(NOW.getTime() + 60_000))
    // A brand-new pass at the same instant (another process, same rows)
    // honors the durable cooldown: no admission, no fetch.
    const second = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(second.inspected).toBe(0)
    expect(calls).toHaveLength(1)
    // After the cooldown, work resumes: link-2 was never inspected and is
    // still due, while link-1's failed read waits out its own retry window.
    ctx.setClock(new Date(NOW.getTime() + 61_000))
    const third = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(third.inspected).toBe(1)
    expect(third.refreshed).toBe(1)
    expect((await linkRow(ctx.db, "link-2"))?.lastReadAt).toEqual(
      new Date(NOW.getTime() + 61_000),
    )
    // Once that window passes too, the failed link is worked again.
    ctx.setClock(new Date(NOW.getTime() + 10 * OPEN_MS))
    const fourth = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(fourth.inspected).toBe(2)
    expect(fourth.refreshed).toBe(2)
  })

  test("a rate limit inside the checks block cools the installation down too", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx)
    const { adapter } = makeAdapter(async (input) =>
      inspectionFor(input, {
        checks: { retryAtMs: NOW.getTime() + 120_000, state: "unknown" },
      }),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    // The PR part of the answer still lands: the refresh is real.
    expect(summary.refreshed).toBe(1)
    expect((await linkRow(ctx.db, "link-1"))?.checkState).toBe("unknown")
    expect((await installRow(ctx.db, INSTALL_A))?.cooldownUntil).toEqual(
      new Date(NOW.getTime() + 120_000),
    )
    const second = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(second.inspected).toBe(0)
  })

  test("a candidate due when admission hits its twenty seconds is read only in the next tick", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await makeIssue(ctx.db, {
      id: "issue-2",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, { id: "link-1" })
    await seedStandardLink(ctx, { id: "link-2", issueId: "issue-2" })
    const { adapter, calls } = makeAdapter(async (input) => {
      const answer = inspectionFor(input)
      // This read runs out exactly at the admission boundary: the second
      // candidate is still due when the budget is spent.
      ctx.setClock(new Date(NOW.getTime() + 20_000))
      return answer
    })
    const first = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(first).toMatchObject({ inspected: 1, refreshed: 1 })
    expect(calls).toHaveLength(1)
    // The skipped candidate is untouched and still due — nothing consumed
    // its slot or its time.
    const untouched = await linkRow(ctx.db, "link-2")
    expect(untouched?.lastReadAt).toBeNull()
    expect(untouched?.nextReadAt).toEqual(NOW)
    // The next pass, at exactly the boundary instant, works it.
    const second = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(second).toMatchObject({ inspected: 1, refreshed: 1 })
    expect(calls).toHaveLength(2)
    expect((await linkRow(ctx.db, "link-2"))?.lastReadAt).toEqual(
      new Date(NOW.getTime() + 20_000),
    )
  })

  test.each([19_999, 20_000, 20_001])(
    "a candidate whose eligibility read completes at %i ms respects the admission cutoff",
    async (finish) => {
      let eligibilityReads = 0
      let ctx: Ctx
      const db = createMemoryDb({
        onQuery(query) {
          if (
            !query.startsWith(
              'select "issue_github_pr"."id" from "issue_github_pr" inner join "issue"',
            )
          )
            return
          eligibilityReads += 1
          if (eligibilityReads === 2) {
            ctx.setClock(new Date(NOW.getTime() + finish))
          }
        },
      })
      ctx = await setupOn(db)
      for (const id of ["issue-1", "issue-2"]) {
        await makeIssue(db, {
          id,
          teamId: ctx.teamId,
          workspaceId: ctx.workspaceId,
        })
        await seedStandardLink(ctx, { id: `link-${id}`, issueId: id })
      }

      const inspectionStarts: number[] = []
      const { adapter } = makeAdapter(async (input, index) => {
        inspectionStarts.push(ctx.now().getTime() - NOW.getTime())
        if (index === 1) ctx.setClock(new Date(NOW.getTime() + 19_998))
        return inspectionFor(input)
      })
      const deps = { adapter, config: ctx.config, db: () => db, now: ctx.now }
      const before = await linkRow(db, "link-issue-2")
      const first = ran(await runGithubPrTick(deps))
      expect(eligibilityReads).toBe(2)
      if (finish < 20_000) {
        expect(first).toMatchObject({ inspected: 2, refreshed: 2 })
        expect(inspectionStarts).toEqual([0, finish])
        return
      }

      expect(first).toMatchObject({ inspected: 1, refreshed: 1 })
      expect(inspectionStarts).toEqual([0])
      expect(await linkRow(db, "link-issue-2")).toEqual(before)
      const second = ran(await runGithubPrTick(deps))
      expect(second).toMatchObject({ inspected: 1, refreshed: 1 })
      expect(inspectionStarts).toEqual([0, finish])
      expect((await linkRow(db, "link-issue-2"))?.lastReadAt).toEqual(
        new Date(NOW.getTime() + finish),
      )
    },
  )

  test("a dead holder's expired lease is retaken by the next pass", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx)
    // The previous process died holding a lease and nothing else.
    await ctx.db.insert(githubPrInstallation).values({
      installationId: INSTALL_A,
      leaseExpiresAt: new Date(NOW.getTime() - 1_000),
      leaseToken: "e".repeat(32),
    })
    const { adapter } = makeAdapter(async (input) => inspectionFor(input))
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary).toMatchObject({ inspected: 1, refreshed: 1 })
    expect((await linkRow(ctx.db, "link-1"))?.lastReadAt).toEqual(NOW)
    expect(await installRow(ctx.db, INSTALL_A)).toMatchObject({
      leaseExpiresAt: null,
      leaseToken: null,
    })
  })

  test("a lapsed concession gets no fetch and no write; a restored one works again", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    // The row pins a repository the configuration does not grant this
    // workspace (diverged concession).
    await seedLink(ctx.db, {
      id: "link-1",
      installationId: INSTALL_A,
      issueId: "issue-1",
      prUrl: URL_B,
      repositoryId: REPO_B,
      workspaceId: ctx.workspaceId,
    })
    const { adapter, calls } = makeAdapter(async (input) =>
      inspectionFor(input),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary.inspected).toBe(0)
    expect(calls).toEqual([])
    const row = await linkRow(ctx.db, "link-1")
    expect(row?.availability).toBe("available")
    expect(row?.nextReadAt).toEqual(NOW)
    // With the concession restored (the row now matches a bound pair), a
    // later pass works the link normally.
    await ctx.db
      .update(issueGithubPr)
      .set({ prUrl: URL_A, repositoryId: REPO_A })
      .where(eq(issueGithubPr.id, "link-1"))
    const second = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(second.refreshed).toBe(1)
  })

  test("inconsistent adapter metadata is never a success", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx, {
      checkState: "pending",
      headSha: SHA_OLD,
      lastReadAt: new Date(NOW.getTime() - 10_000),
      prState: "open",
    })
    // The answer names another repository than the grant covers.
    const liar = makeAdapter(async (input) =>
      inspectionFor(input, { baseRepoFullName: "zomme/elsewhere" }),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter: liar.adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary).toMatchObject({ failed: 1, refreshed: 0 })
    expect((await linkRow(ctx.db, "link-1"))?.headSha).toBe(SHA_OLD)
    // Control: the honest answer for the same fixture refreshes (once the
    // failed read's own delay has passed).
    ctx.setClock(new Date(NOW.getTime() + OPEN_MS + 1))
    const honest = makeAdapter(async (input) => inspectionFor(input))
    const control = ran(
      await runGithubPrTick({
        adapter: honest.adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(control.refreshed).toBe(1)
    expect((await linkRow(ctx.db, "link-1"))?.headSha).toBe(SHA_NEW)
  })

  test("a deleted or trashed issue gets no fetch", async () => {
    const ctx = await setup()
    await makeIssue(ctx.db, {
      id: "issue-1",
      teamId: ctx.teamId,
      workspaceId: ctx.workspaceId,
    })
    await seedStandardLink(ctx)
    await ctx.db
      .update(issueTable)
      .set({ deletedAt: NOW })
      .where(eq(issueTable.id, "issue-1"))
    const { adapter, calls } = makeAdapter(async (input) =>
      inspectionFor(input),
    )
    const summary = ran(
      await runGithubPrTick({
        adapter,
        config: ctx.config,
        db: () => ctx.db,
        now: ctx.now,
      }),
    )
    expect(summary.inspected).toBe(0)
    expect(calls).toEqual([])
    expect((await linkRow(ctx.db, "link-1"))?.nextReadAt).toEqual(NOW)
  })
})
