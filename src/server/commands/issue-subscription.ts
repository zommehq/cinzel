import { and, asc, eq, type SQL, sql } from "drizzle-orm"
import type {
  IssueSubscriptionState,
  IssueSubscriptionView,
} from "@/lib/issue-subscription-fields"
import {
  issue,
  issueSubscription,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import {
  issueAudienceUserIds,
  issueImplicitAudienceUserIds,
} from "./notification"
import type { AppDatabase } from "./types"

/**
 * The statement that records `watching` for `userIds` on one issue as part
 * of another write's batch (DJA-442: an assignment or a mention subscribes
 * the person). Only current members are recorded, the actor included (who
 * assigns an issue to themselves follows it like anyone assigned; a mention
 * never names its author, `addedMentions` drops them), and only while `when`
 * holds (the write's claim), so a lost write subscribes nobody. The fan-out
 * still leaves the actor out of the write's own notifications. An existing
 * row is left as it is: `ignoring` always wins, and a `watching` row keeps
 * its first `createdAt`. Records no activity.
 */
export function autoWatchStatement(
  db: AppDatabase,
  input: {
    actor: Pick<WorkspaceActor, "userId" | "workspaceId">
    issueId: string
    now: Date
    userIds: readonly string[]
    when: SQL
  },
) {
  const time = input.now.getTime()
  // Column order follows the table definition (`insert().select()` maps positionally).
  return db
    .insert(issueSubscription)
    .select(
      sql`select ${time}, ${input.issueId}, ${"watching"}, ${time}, m.userId, m.workspaceId
        from ${workspaceMembership} as m
        where m.workspaceId = ${input.actor.workspaceId}
          and m.userId in (select value from json_each(${JSON.stringify(input.userIds)}))
          and (${input.when})`,
    )
    .onConflictDoNothing()
}

/** The issue in the actor's workspace, or "not found"; trashed rows are kept. */
async function loadIssue(db: AppDatabase, actor: WorkspaceActor, id: string) {
  const row = await db.query.issue.findFirst({
    columns: { deletedAt: true, id: true },
    where: and(eq(issue.id, id), eq(issue.workspaceId, actor.workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.issue.notFound")
  return row
}

/**
 * The actor's subscription to one issue: the stored choice, whether the
 * implicit rule (assignee, creator, commenter) includes them, and whether
 * they are notified of its updates now (`issueAudienceUserIds`).
 */
export async function getIssueSubscription(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { issueId: string },
): Promise<IssueSubscriptionView> {
  const row = await loadIssue(db, actor, input.issueId)
  return readSubscription(db, actor, row.id)
}

async function readSubscription(
  db: AppDatabase,
  actor: WorkspaceActor,
  issueId: string,
): Promise<IssueSubscriptionView> {
  const ref = {
    issueId: sql`${issueId}`,
    workspaceId: sql`${actor.workspaceId}`,
  }
  const [row] = await db
    .select({
      effective: sql<number>`${actor.userId} in (${issueAudienceUserIds(ref)})`,
      implicit: sql<number>`${actor.userId} in (${issueImplicitAudienceUserIds(ref)})`,
      state: sql<IssueSubscriptionState | null>`(select s.state from ${issueSubscription} as s where s.issueId = ${issueId} and s.userId = ${actor.userId} and s.workspaceId = ${actor.workspaceId})`,
    })
    .from(workspaceMembership)
    .where(
      and(
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        eq(workspaceMembership.userId, actor.userId),
      ),
    )
  return {
    effective: Boolean(row?.effective),
    implicit: Boolean(row?.implicit),
    state: row?.state ?? null,
  }
}

/**
 * Stores the actor's own choice about one issue (`watching` or `ignoring`)
 * and returns the subscription it leaves. Personal state: any member may
 * set it (viewers included), only for themselves, and no activity event
 * records it. The upsert re-checks at write time that the issue is still
 * in the workspace and out of the trash, and that the actor is still a
 * member; a write that loses either check stores nothing.
 */
async function setIssueSubscription(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { issueId: string; now?: Date; state: IssueSubscriptionState },
): Promise<IssueSubscriptionView> {
  const current = await loadIssue(db, actor, input.issueId)
  if (current.deletedAt !== null) {
    throw new ValidationError("errors.issue.deleted")
  }
  const time = (input.now ?? new Date()).getTime()
  // Column order follows the table definition (`insert().select()` maps positionally).
  const written = await db
    .insert(issueSubscription)
    .select(
      sql`select ${time}, i.id, ${input.state}, ${time}, ${actor.userId}, i.workspaceId
        from ${issue} as i
        where i.id = ${current.id}
          and i.workspaceId = ${actor.workspaceId}
          and i.deletedAt is null
          and exists (select 1 from ${workspaceMembership} as m where m.workspaceId = ${actor.workspaceId} and m.userId = ${actor.userId})`,
    )
    .onConflictDoUpdate({
      set: { state: input.state, updatedAt: new Date(time) },
      target: [issueSubscription.issueId, issueSubscription.userId],
    })
    .returning({ issueId: issueSubscription.issueId })
  if (written.length === 0) {
    const fresh = await loadIssue(db, actor, input.issueId)
    if (fresh.deletedAt !== null) {
      throw new ValidationError("errors.issue.deleted")
    }
    throw new NotFoundError("errors.issue.notFound")
  }
  return readSubscription(db, actor, current.id)
}

/** The actor follows the issue: notified of its updates until they silence it. */
export function watchIssue(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { issueId: string; now?: Date },
) {
  return setIssueSubscription(db, actor, { ...input, state: "watching" })
}

/**
 * The actor silences the issue: no updates reach them even as its
 * assignee, creator or a commenter, until they watch it again. A direct
 * mention still notifies them.
 */
export function unwatchIssue(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { issueId: string; now?: Date },
) {
  return setIssueSubscription(db, actor, { ...input, state: "ignoring" })
}

export interface IssueWatcher {
  id: string
  image: string | null
  kind: "human" | "agent"
  name: string
}

/**
 * Members who follow the issue now (its effective audience, the actor
 * included), by name. Former members are left out.
 */
export async function listIssueWatchers(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { issueId: string },
): Promise<IssueWatcher[]> {
  const row = await loadIssue(db, actor, input.issueId)
  const ref = {
    issueId: sql`${row.id}`,
    workspaceId: sql`${actor.workspaceId}`,
  }
  return db
    .select({
      id: user.id,
      image: user.image,
      kind: user.kind,
      name: user.name,
    })
    .from(workspaceMembership)
    .innerJoin(user, eq(user.id, workspaceMembership.userId))
    .where(
      and(
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        sql`${workspaceMembership.userId} in (${issueAudienceUserIds(ref)})`,
      ),
    )
    .orderBy(asc(user.name), asc(user.id))
}
