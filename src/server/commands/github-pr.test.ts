import { and, eq, inArray } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { GithubRepoGrant } from "@/server/commands/github-pr"
import {
  activityEvent,
  issueGithubPr,
  issue as issueTable,
  workspaceMembership,
} from "@/server/db/schema"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TimeoutError,
  ValidationError,
} from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import {
  GITHUB_PR_LINKED_EVENT,
  GITHUB_PR_UNLINKED_EVENT,
  type GithubPrGrantReader,
  type GithubPrVerifier,
  linkGithubPr,
  loadGithubPrLink,
  removeGithubPrLink,
} from "./github-pr"
import { createIssue, deleteIssue } from "./issue"
import type { AppDatabase } from "./types"

const NOW = new Date("2026-11-02T09:00:00.000Z")
const LATER = new Date("2026-11-02T09:30:00.000Z")

const GRANT: GithubRepoGrant = {
  installationId: "550112",
  repositoryId: "R_kgDOcanary",
}
const URL_A = "https://github.com/zomme/cinzel/pull/42"
const URL_B = "https://github.com/zomme/cinzel/pull/43"

function stubs(options?: {
  grant?: GithubRepoGrant | null
  verdict?: { prNumber: number; repositoryId: string } | null
}) {
  const grantCalls: { owner: string; repo: string; workspaceId: string }[] = []
  const verifyCalls: { number: number; owner: string; repo: string }[] = []
  const readGrant: GithubPrGrantReader = async (input) => {
    grantCalls.push(input)
    return options?.grant === undefined ? GRANT : options.grant
  }
  const verify: GithubPrVerifier = async ({ grant, ref }) => {
    verifyCalls.push({ number: ref.number, owner: ref.owner, repo: ref.repo })
    if (options?.verdict === null) return null
    return (
      options?.verdict ?? {
        prNumber: ref.number,
        repositoryId: grant.repositoryId,
      }
    )
  }
  return { grantCalls, readGrant, verify, verifyCalls }
}

async function seed() {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { name: "Ana", now: NOW })
  const created = await createIssue(db, {
    actor: owner.actor,
    now: NOW,
    teamId: owner.teamId,
    title: "Ship the PR link",
  })
  return { created, db, owner }
}

async function linkRows(db: AppDatabase) {
  return db.select().from(issueGithubPr).orderBy(issueGithubPr.createdAt)
}

/** Link-trail event types of the issue, oldest first (creation noise aside). */
async function eventTypes(db: AppDatabase, issueId: string) {
  const rows = await db
    .select({ type: activityEvent.type })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.issueId, issueId),
        inArray(activityEvent.type, [
          GITHUB_PR_LINKED_EVENT,
          GITHUB_PR_UNLINKED_EVENT,
        ]),
      ),
    )
    .orderBy(activityEvent.createdAt, activityEvent.id)
  return rows.map((row) => row.type)
}

describe("linkGithubPr", () => {
  test("links for an authorized member: row, trail event, live view", async () => {
    const { created, db, owner } = await seed()
    const s = stubs()
    const view = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      readGrant: s.readGrant,
      url: "https://GitHub.com/Zomme/Cinzel/pull/42/?expand=files#top",
      verify: s.verify,
    })
    expect(view).toEqual({
      availability: "available",
      canonicalUrl: URL_A,
      checkState: null,
      headSha: null,
      id: expect.any(String),
      lastReadAt: null,
      nextReadAt: NOW,
      prNumber: 42,
      prState: null,
      quality: "awaiting",
    })
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      availability: "available",
      installationId: GRANT.installationId,
      issueId: created.id,
      prUrl: URL_A,
      repositoryId: GRANT.repositoryId,
      workspaceId: owner.workspaceId,
    })
    // Initial transition: cache empty, first read due at the link instant.
    expect(rows[0]?.createdAt).toEqual(NOW)
    expect(rows[0]?.nextReadAt).toEqual(NOW)
    expect(rows[0]?.lastReadAt).toBeNull()
    // The grant reader sees the actor's workspace and the parsed halves,
    // never the raw input.
    expect(s.grantCalls).toEqual([
      { owner: "zomme", repo: "cinzel", workspaceId: owner.workspaceId },
    ])
    const events = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.issueId, created.id),
          eq(activityEvent.type, GITHUB_PR_LINKED_EVENT),
        ),
      )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      issueId: created.id,
      payload: "{}",
      targetId: created.id,
      targetType: "issue",
      type: GITHUB_PR_LINKED_EVENT,
      workspaceId: owner.workspaceId,
    })
    // The projection answers the live link for an authorized read.
    const projection = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs().readGrant,
    })
    expect(projection?.availability).toBe("available")
  })

  test("a malformed URL is refused before anything is read or called", async () => {
    const { created, db, owner } = await seed()
    const s = stubs()
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: s.readGrant,
        url: "https://github.com/zomme/cinzel/pulls/42",
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(s.grantCalls).toEqual([])
    expect(s.verifyCalls).toEqual([])
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })

  test("an issue of another workspace is refused before the verifier", async () => {
    const { created, db } = await seed()
    // The owner of a second workspace points at the issue of the first one.
    const alien = await seedOwner(db, { email: "c@x", name: "Cy", now: NOW })
    const cross = stubs()
    await expect(
      linkGithubPr(db, {
        actor: alien.actor,
        issueId: created.id,
        readGrant: cross.readGrant,
        url: URL_A,
        verify: cross.verify,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(cross.grantCalls).toEqual([])
    expect(cross.verifyCalls).toEqual([])
    expect(await linkRows(db)).toEqual([])
  })

  test("a repository without a grant is refused before the verifier", async () => {
    const { created, db, owner } = await seed()
    const s = stubs({ grant: null })
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(s.grantCalls).toHaveLength(1)
    expect(s.verifyCalls).toEqual([])
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })

  test("a verdict about another repository or PR produces no link", async () => {
    const { created, db, owner } = await seed()
    // Lying about the stable repository id (control: the honest stub links).
    const liar = stubs({
      verdict: { prNumber: 42, repositoryId: "R_kgDOsomewhere" },
    })
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: liar.readGrant,
        url: URL_A,
        verify: liar.verify,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    // Answering for another pull request of the same repository.
    const otherPr = stubs({
      verdict: { prNumber: 43, repositoryId: GRANT.repositoryId },
    })
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: otherPr.readGrant,
        url: URL_A,
        verify: otherPr.verify,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    // The provider does not know the PR.
    const missing = stubs({ verdict: null })
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: missing.readGrant,
        url: URL_A,
        verify: missing.verify,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
    // Control: the honest verifier gets the link.
    const honest = stubs()
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        readGrant: honest.readGrant,
        url: URL_A,
        verify: honest.verify,
      }),
    ).resolves.toMatchObject({ prNumber: 42 })
  })

  test("a trashed issue refuses the link", async () => {
    const { created, db, owner } = await seed()
    await deleteIssue(db, { actor: owner.actor, issueId: created.id, now: NOW })
    const s = stubs()
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(s.verifyCalls).toEqual([])
  })

  test("a member removed between the verifier and the write writes nothing", async () => {
    const { created, db, owner } = await seed()
    const s = stubs()
    // Membership is pulled right after the external calls, before the batch.
    const raced = beforeFirstBatch(db, async () => {
      await db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, owner.userId))
    })
    await expect(
      linkGithubPr(raced, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    // Link and event stay jointly absent.
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })

  test.each(["missing", "timeout"] as const)(
    "a membership removed during a %s verifier result takes precedence",
    async (outcome) => {
      const { created, db, owner } = await seed()
      const request = {
        actor: owner.actor,
        issueId: created.id,
        readGrant: stubs().readGrant,
        url: URL_A,
      }
      const upstreamError = new TimeoutError()
      const verify: GithubPrVerifier = async () => {
        if (outcome === "timeout") throw upstreamError
        return null
      }
      const authorized = expect(
        linkGithubPr(db, { ...request, verify }),
      ).rejects
      if (outcome === "missing") {
        await authorized.toMatchObject({ key: "errors.githubPr.notFound" })
      } else {
        await authorized.toBe(upstreamError)
      }

      await expect(
        linkGithubPr(db, {
          ...request,
          verify: async (input) => {
            await db
              .delete(workspaceMembership)
              .where(eq(workspaceMembership.userId, owner.userId))
            return verify(input)
          },
        }),
      ).rejects.toMatchObject({ key: "errors.workspace.forbidden" })
      expect(await linkRows(db)).toEqual([])
      expect(await eventTypes(db, created.id)).toEqual([])
    },
  )

  test("an actor with no membership row at all is forbidden without a trace", async () => {
    const { created, db, owner } = await seed()
    const outsider: WorkspaceActor = {
      email: "out@x",
      kind: "human",
      role: "member",
      userId: "never-a-member",
      workspaceId: owner.workspaceId,
    }
    const s = stubs()
    await expect(
      linkGithubPr(db, {
        actor: outsider,
        issueId: created.id,
        now: NOW,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })

  test("membership is affirmed before the grant is consulted", async () => {
    const { created, db, owner } = await seed()
    const outsider: WorkspaceActor = {
      email: "out@x",
      kind: "human",
      role: "member",
      userId: "never-a-member",
      workspaceId: owner.workspaceId,
    }
    const s = stubs()
    await expect(
      linkGithubPr(db, {
        actor: outsider,
        issueId: created.id,
        now: NOW,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    // Neither injected call runs for an actor who is not a member right now,
    // so a slow grant or verifier can never be probed by a lost actor.
    expect(s.grantCalls).toEqual([])
    expect(s.verifyCalls).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })

  test("an authorization pulled during the grant await refuses the idempotent return", async () => {
    const { created, db, owner } = await seed()
    await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    // The same canonical link, but membership is gone by the time the grant
    // read answers: the no-write return must not hand back the link.
    const s = stubs()
    const pull: GithubPrGrantReader = async (input) => {
      await db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, owner.userId))
      return s.readGrant(input)
    }
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: LATER,
        readGrant: pull,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(s.verifyCalls).toEqual([])
    // The refused call wrote nothing: the trail is still the first link's.
    expect(await linkRows(db)).toHaveLength(1)
    expect(await eventTypes(db, created.id)).toEqual([GITHUB_PR_LINKED_EVENT])
  })

  test("an authorization lost with the claim does not return the winner's link", async () => {
    const { created, db, owner } = await seed()
    const s = stubs()
    // A concurrent member lands the same link right before this command's
    // batch, then this actor's membership is pulled: the claim is lost, and
    // the converged answer may not be returned without current access.
    const raced = beforeFirstBatch(db, async () => {
      await linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        ...stubs(),
        url: URL_A,
      })
      await db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, owner.userId))
    })
    await expect(
      linkGithubPr(raced, {
        actor: owner.actor,
        issueId: created.id,
        now: LATER,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    // The winner's row and its event stand; the loser left no trace.
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.createdAt).toEqual(NOW)
    expect(await eventTypes(db, created.id)).toEqual([GITHUB_PR_LINKED_EVENT])
  })

  test("repeating the same canonical link is idempotent", async () => {
    const { created, db, owner } = await seed()
    const first = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    const second = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: LATER,
      ...stubs(),
      url: "https://github.com/zomme/cinzel/pull/42?x=1",
    })
    expect(second.id).toBe(first.id)
    expect(await linkRows(db)).toHaveLength(1)
    expect(await eventTypes(db, created.id)).toEqual([GITHUB_PR_LINKED_EVENT])
  })

  test("reconfirming after a repository rename starts a fresh occurrence", async () => {
    const { created, db, owner } = await seed()
    const { verify } = stubs()
    const renamedUrl = "https://github.com/zomme/cinzel-renamed/pull/42"
    const access = { actor: owner.actor, issueId: created.id }
    const first = await linkGithubPr(db, {
      ...access,
      now: NOW,
      readGrant: stubs().readGrant,
      url: URL_A,
      verify,
    })
    await db
      .update(issueGithubPr)
      .set({
        checkState: "succeeded",
        headSha: "a".repeat(40),
        lastReadAt: NOW,
        prState: "open",
      })
      .where(eq(issueGithubPr.id, first.id))

    const readGrant: GithubPrGrantReader = async ({ repo }) =>
      repo === "cinzel-renamed" ? GRANT : null
    const read = { ...access, now: LATER, readGrant }
    await expect(loadGithubPrLink(db, read)).resolves.toEqual({
      availability: "unavailable",
      linkId: first.id,
    })

    const confirmed = await linkGithubPr(db, {
      ...read,
      url: renamedUrl,
      verify,
    })
    expect(confirmed.id).not.toBe(first.id)
    expect(confirmed).toMatchObject({
      canonicalUrl: renamedUrl,
      checkState: null,
      headSha: null,
      lastReadAt: null,
      nextReadAt: LATER,
      prNumber: 42,
      prState: null,
      quality: "awaiting",
    })
    await expect(loadGithubPrLink(db, read)).resolves.toEqual(confirmed)
    expect(await linkRows(db)).toMatchObject([
      { id: confirmed.id, prUrl: renamedUrl },
    ])
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_LINKED_EVENT,
    ])
  })

  test("confirming an unavailable PR creates a fresh occurrence without returning the old CI", async () => {
    const { created, db, owner } = await seed()
    const args = {
      actor: owner.actor,
      issueId: created.id,
      ...stubs(),
      url: URL_A,
    }
    const first = await linkGithubPr(db, { ...args, now: NOW })
    await db
      .update(issueGithubPr)
      .set({
        checkState: "succeeded",
        failStreak: 3,
        headSha: "a".repeat(40),
        lastReadAt: NOW,
        prState: "open",
      })
      .where(eq(issueGithubPr.id, first.id))
    const read = {
      actor: args.actor,
      issueId: args.issueId,
      readGrant: args.readGrant,
      now: LATER,
    }
    await expect(loadGithubPrLink(db, read)).resolves.toEqual({
      availability: "unavailable",
      linkId: first.id,
    })

    const confirmed = await linkGithubPr(db, { ...args, now: LATER })
    expect(confirmed.id).not.toBe(first.id)
    expect(confirmed).toMatchObject({
      availability: "available",
      checkState: null,
      headSha: null,
      nextReadAt: LATER,
      quality: "awaiting",
    })
    await expect(loadGithubPrLink(db, read)).resolves.toEqual(confirmed)
    expect(await linkRows(db)).toHaveLength(1)
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_LINKED_EVENT,
    ])
  })

  test("a concurrent identical link converges on one row and one event", async () => {
    const { created, db, owner } = await seed()
    // A full second link lands between this command's reads and its batch:
    // its insert hits the unique index, the whole batch (event included)
    // rolls back, and the retry answers the winner's row.
    const raced = beforeFirstBatch(db, async () => {
      await linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        ...stubs(),
        url: URL_A,
      })
    })
    const view = await linkGithubPr(raced, {
      actor: owner.actor,
      issueId: created.id,
      now: LATER,
      ...stubs(),
      url: URL_A,
    })
    expect(view.canonicalUrl).toBe(URL_A)
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    // The winner stamped NOW; the loser left nothing behind.
    expect(rows[0]?.createdAt).toEqual(NOW)
    expect(await eventTypes(db, created.id)).toEqual([GITHUB_PR_LINKED_EVENT])
  })

  test("replacement takes a new identity and a clean cache, whatever the clock", async () => {
    const { created, db, owner } = await seed()
    const first = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    // The scheduler filled the cache in.
    await db
      .update(issueGithubPr)
      .set({
        checkState: "succeeded",
        headSha: "a".repeat(40),
        lastReadAt: NOW,
        prState: "open",
      })
      .where(eq(issueGithubPr.id, first.id))
    // Replacement at the same instant: invalidation must not depend on time.
    const second = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_B,
    })
    expect(second.id).not.toBe(first.id)
    expect(second).toMatchObject({
      canonicalUrl: URL_B,
      checkState: null,
      headSha: null,
      lastReadAt: null,
      prNumber: 43,
      prState: null,
    })
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(second.id)
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_LINKED_EVENT,
    ])
  })

  test("a concurrent replacement leaves one valid state and the audit of what applied", async () => {
    const { created, db, owner } = await seed()
    // PR 43 is linked by the interleaving writer; this command links PR 42
    // on top. The final state is PR 42, and both events stand because both
    // writes really happened.
    const raced = beforeFirstBatch(db, async () => {
      await linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        ...stubs(),
        url: URL_B,
      })
    })
    const view = await linkGithubPr(raced, {
      actor: owner.actor,
      issueId: created.id,
      now: LATER,
      ...stubs(),
      url: URL_A,
    })
    expect(view.prNumber).toBe(42)
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.prNumber).toBe(42)
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_LINKED_EVENT,
    ])
  })

  test("a state pulled from under the batch leaves link and event jointly absent", async () => {
    const { created, db, owner } = await seed()
    const s = stubs()
    // The issue is trashed between the external calls and the batch: the
    // claim cannot land, and every retry sees the same state. The batch is
    // one unit, so neither the link row nor its event is ever visible.
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(issueTable)
        .set({ deletedAt: NOW })
        .where(eq(issueTable.id, created.id))
    })
    await expect(
      linkGithubPr(raced, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })

  test("a degenerate grant fails the schema limits and writes nothing", async () => {
    const { created, db, owner } = await seed()
    // Hostile fixture: the configuration slice hands over an installation id
    // that is not a plain positive integer. The CHECK refuses the row.
    const s = stubs({
      grant: { installationId: "0x2f", repositoryId: GRANT.repositoryId },
    })
    await expect(
      linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        readGrant: s.readGrant,
        url: URL_A,
        verify: s.verify,
      }),
    ).rejects.toThrow()
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([])
  })
})

describe("loadGithubPrLink", () => {
  test("a withdrawn, diverged or revoked grant hides the link and its cache", async () => {
    const { created, db, owner } = await seed()
    const view = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    await db
      .update(issueGithubPr)
      .set({ checkState: "failed", headSha: "b".repeat(40), prState: "closed" })
      .where(eq(issueGithubPr.id, view.id))

    // Grant withdrawn.
    const gone = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs({ grant: null }).readGrant,
    })
    expect(gone).toEqual({ availability: "unavailable", linkId: view.id })

    // Grant diverged (another installation answers the same repo name).
    const shifted = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs({
        grant: { installationId: "999", repositoryId: GRANT.repositoryId },
      }).readGrant,
    })
    expect(shifted).toEqual({ availability: "unavailable", linkId: view.id })

    // Access persisted as revoked by a scheduler read.
    await db
      .update(issueGithubPr)
      .set({ availability: "revoked" })
      .where(eq(issueGithubPr.id, view.id))
    const revoked = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs().readGrant,
    })
    expect(revoked).toEqual({ availability: "unavailable", linkId: view.id })

    // While the grant holds, the snapshot survives with its read quality.
    await db
      .update(issueGithubPr)
      .set({ availability: "available", lastReadAt: NOW })
      .where(eq(issueGithubPr.id, view.id))
    const live = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs().readGrant,
    })
    expect(live).toMatchObject({
      availability: "available",
      canonicalUrl: URL_A,
      checkState: "failed",
      lastReadAt: NOW,
      prState: "closed",
    })
  })

  test("a row whose persisted workspace diverges from the issue is not revealed", async () => {
    const { created, db, owner } = await seed()
    const other = await seedOwner(db, { email: "z@x", name: "Zoe", now: NOW })
    // Degenerate row (written outside these commands): it names this issue
    // but carries another workspace. Every query is double-keyed, so the
    // actor of the issue's real workspace sees no link at all.
    await db.insert(issueGithubPr).values({
      availability: "available",
      createdAt: NOW,
      headSha: null,
      id: "link-mismatch",
      installationId: GRANT.installationId,
      issueId: created.id,
      lastReadAt: null,
      nextReadAt: NOW,
      prNumber: 42,
      prState: null,
      prUrl: URL_A,
      repositoryId: GRANT.repositoryId,
      workspaceId: other.workspaceId,
    })
    const projection = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs().readGrant,
    })
    expect(projection).toBeNull()
  })

  test("an issue without a link projects as null", async () => {
    const { created, db, owner } = await seed()
    const projection = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs().readGrant,
    })
    expect(projection).toBeNull()
  })

  test("an actor of another workspace never sees the link", async () => {
    const { created, db, owner } = await seed()
    await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    const alien = await seedOwner(db, { email: "c@x", name: "Cy", now: NOW })
    await expect(
      loadGithubPrLink(db, {
        actor: alien.actor,
        issueId: created.id,
        readGrant: stubs().readGrant,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("an actor without membership is refused the same with or without a link", async () => {
    const { created, db, owner } = await seed()
    const outsider: WorkspaceActor = {
      email: "out@x",
      kind: "human",
      role: "member",
      userId: "never-a-member",
      workspaceId: owner.workspaceId,
    }
    // With no link the answer is the same refusal: the absence is not
    // revealed to someone without the read access.
    await expect(
      loadGithubPrLink(db, {
        actor: outsider,
        issueId: created.id,
        readGrant: stubs().readGrant,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    // With a live link it is still the same refusal: no id, no cache.
    await expect(
      loadGithubPrLink(db, {
        actor: outsider,
        issueId: created.id,
        readGrant: stubs().readGrant,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
  })

  test("an authorization pulled while the grant read is in flight hides the projection", async () => {
    const { created, db, owner } = await seed()
    await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    // Membership is pulled during the grant await: the read that was
    // authorized on entry returns neither the link nor its opaque id.
    const s = stubs()
    const pull: GithubPrGrantReader = async (input) => {
      await db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, owner.userId))
      return s.readGrant(input)
    }
    await expect(
      loadGithubPrLink(db, {
        actor: owner.actor,
        issueId: created.id,
        readGrant: pull,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
  })
})

describe("loadGithubPrLink cache quality", () => {
  /** Link + cache written by hand, read back at an injected instant. */
  async function seeded(options?: {
    failStreak?: number
    lastReadAt?: Date | null
    prState?: "closed" | "merged" | "open" | null
  }) {
    const { created, db, owner } = await seed()
    const view = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    await db
      .update(issueGithubPr)
      .set({
        failStreak: options?.failStreak ?? 0,
        lastReadAt:
          options?.lastReadAt === undefined ? NOW : options.lastReadAt,
        prState: options?.prState === undefined ? "open" : options.prState,
      })
      .where(eq(issueGithubPr.id, view.id))
    return { created, db, owner, view }
  }

  function readAt(
    ctx: {
      created: { id: string }
      db: AppDatabase
      owner: { actor: WorkspaceActor }
    },
    now: Date,
  ) {
    return loadGithubPrLink(ctx.db, {
      actor: ctx.owner.actor,
      issueId: ctx.created.id,
      now,
      readGrant: stubs().readGrant,
    })
  }

  test("nothing read yet awaits the first update, whatever `now`", async () => {
    const ctx = await seeded({ lastReadAt: null })
    const projection = await readAt(ctx, LATER)
    expect(projection).toMatchObject({ quality: "awaiting" })
  })

  test("an open read is fresh until two windows pass, then stale", async () => {
    const ctx = await seeded({})
    const fresh = await readAt(ctx, new Date(NOW.getTime() + 239_999))
    expect(fresh).toMatchObject({ quality: "fresh" })
    const late = await readAt(ctx, new Date(NOW.getTime() + 240_000))
    expect(late).toMatchObject({ quality: "stale" })
    // The snapshot itself survives staleness: it reads, just not as fresh.
    expect(late).toMatchObject({ availability: "available", lastReadAt: NOW })
  })

  test("a closed or merged read uses the fifteen-minute window", async () => {
    const ctx = await seeded({ prState: "closed" })
    const fresh = await readAt(ctx, new Date(NOW.getTime() + 1_799_999))
    expect(fresh).toMatchObject({ quality: "fresh" })
    const late = await readAt(ctx, new Date(NOW.getTime() + 1_800_000))
    expect(late).toMatchObject({ quality: "stale" })
  })

  test("one failed read keeps the snapshot but marks it delayed", async () => {
    const ctx = await seeded({ failStreak: 1 })
    const projection = await readAt(ctx, NOW)
    expect(projection).toMatchObject({
      availability: "available",
      lastReadAt: NOW,
      quality: "stale",
    })
  })

  test("three consecutive failures read unavailable while the grant holds", async () => {
    const ctx = await seeded({ failStreak: 3 })
    const projection = await readAt(ctx, NOW)
    expect(projection).toEqual({
      availability: "unavailable",
      linkId: ctx.view.id,
    })
    // Two failures are not the limit yet (control on the same fixture).
    const ctx2 = await seeded({ failStreak: 2 })
    expect(await readAt(ctx2, NOW)).toMatchObject({ quality: "stale" })
  })
})

describe("removeGithubPrLink", () => {
  test("removes the observed occurrence, records the unlink, and removing again is a no-op", async () => {
    const { created, db, owner } = await seed()
    const view = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    await removeGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      linkId: view.id,
      now: LATER,
    })
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_UNLINKED_EVENT,
    ])
    // The same id after the removal: the intent already holds, no new event.
    await removeGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      linkId: view.id,
      now: LATER,
    })
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_UNLINKED_EVENT,
    ])
  })

  test("an unavailable link can still be removed by its projected id", async () => {
    const { created, db, owner } = await seed()
    await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    const projection = await loadGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      readGrant: stubs({ grant: null }).readGrant,
    })
    if (projection?.availability !== "unavailable") {
      throw new Error("fixture: the grant was withdrawn, expected unavailable")
    }
    // Removing a stale link needs the authorization and the id, nothing of
    // the provider (which the withdrawn grant cannot even reach).
    await removeGithubPrLink(db, {
      actor: owner.actor,
      issueId: created.id,
      linkId: projection.linkId,
      now: LATER,
    })
    expect(await linkRows(db)).toEqual([])
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_UNLINKED_EVENT,
    ])
  })

  test("an outsider with a valid link id is refused the same with or without a link", async () => {
    const { created, db, owner } = await seed()
    const view = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    const outsider: WorkspaceActor = {
      email: "out@x",
      kind: "human",
      role: "member",
      userId: "never-a-member",
      workspaceId: owner.workspaceId,
    }
    await expect(
      removeGithubPrLink(db, {
        actor: outsider,
        issueId: created.id,
        linkId: view.id,
        now: LATER,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(await linkRows(db)).toHaveLength(1)
    expect(await eventTypes(db, created.id)).toEqual([GITHUB_PR_LINKED_EVENT])
    // The same opaque id on an issue that has no link at all answers the
    // same refusal, so a forbidden actor learns nothing about its presence.
    const bare = await createIssue(db, {
      actor: owner.actor,
      now: NOW,
      teamId: owner.teamId,
      title: "Nothing linked",
    })
    await expect(
      removeGithubPrLink(db, {
        actor: outsider,
        issueId: bare.id,
        linkId: view.id,
        now: LATER,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(await eventTypes(db, bare.id)).toEqual([])
  })

  test("a member removed between the read and the write removes nothing", async () => {
    const { created, db, owner } = await seed()
    const view = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    const raced = beforeFirstBatch(db, async () => {
      await db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, owner.userId))
    })
    await expect(
      removeGithubPrLink(raced, {
        actor: owner.actor,
        issueId: created.id,
        linkId: view.id,
        now: LATER,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(await linkRows(db)).toHaveLength(1)
    expect(await eventTypes(db, created.id)).toEqual([GITHUB_PR_LINKED_EVENT])
  })

  test("removing by A's id never removes the B that replaced it before the call", async () => {
    const { created, db, owner } = await seed()
    const viewA = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    // B replaces A before the removal is even asked for: the occurrence the
    // caller observed is gone, and what stands is B's own state.
    const viewB = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_B,
    })
    await expect(
      removeGithubPrLink(db, {
        actor: owner.actor,
        issueId: created.id,
        linkId: viewA.id,
        now: LATER,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(viewB.id)
    // B and its audit survive; no unlink was written for A.
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_LINKED_EVENT,
    ])
  })

  test("removing by A's id never removes the B that took its place mid-flight", async () => {
    const { created, db, owner } = await seed()
    const viewA = await linkGithubPr(db, {
      actor: owner.actor,
      issueId: created.id,
      now: NOW,
      ...stubs(),
      url: URL_A,
    })
    // B replaces A inside this command's own race window, right before its
    // batch: the fenced claim must lose and the DELETE must touch nothing.
    const raced = beforeFirstBatch(db, async () => {
      await linkGithubPr(db, {
        actor: owner.actor,
        issueId: created.id,
        now: NOW,
        ...stubs(),
        url: URL_B,
      })
    })
    await expect(
      removeGithubPrLink(raced, {
        actor: owner.actor,
        issueId: created.id,
        linkId: viewA.id,
        now: LATER,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    // What stands is the mid-flight B, untouched, with its own event.
    expect(rows[0]?.prNumber).toBe(43)
    expect(await eventTypes(db, created.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_LINKED_EVENT,
    ])
  })
})
