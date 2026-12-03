import { createHash } from "node:crypto"
import { and, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm"
import type { ErrorKey } from "@/lib/i18n/error-keys"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  artifact,
  artifactLink,
  artifactVersion,
  attachment,
  collabDocument,
  comment,
  cycle,
  embedding,
  initiative,
  initiativeProject,
  initiativeUpdate,
  intake,
  intakeClarification,
  intakePromotion,
  issue,
  issueGithubPr,
  issueKeyAlias,
  issueLabel,
  issueRelation,
  issueSubscription,
  label,
  milestone,
  notification,
  project,
  projectUpdate,
  skill,
  skillVersion,
  team,
  view,
  webhook,
  webhookDelivery,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  type DeferredSql,
  deferredSql,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import {
  type ActivityActor,
  type ActivityTargetType,
  activityEventRow,
  claimEvent,
} from "./issue"
import { fanOutEvent, notificationFanOut } from "./notification"
import type { AppDatabase } from "./types"

/**
 * Moves a team to another workspace, taking its whole corpus (DJA-640).
 *
 * Everything the team owns moves in one all-or-nothing `runAtomic`: the
 * issues (the sub-issue tree included, with the descendants of other teams
 * renumbered from the team's own sequence, like the DJA-639 team move),
 * cycles and intakes (their composite foreign keys follow through scoped
 * triggers created inside the batch and dropped before it ends), projects
 * whose primary team is the team (with milestones and project updates),
 * initiatives whose linked projects all move (with their updates),
 * documents whose internal links all point at moving records (with
 * versions and links), labels (paired by name in the destination, created
 * there when absent), comments, the activity trail, inbox entries,
 * subscriptions (only the destination's members keep theirs), the semantic
 * index rows, the collab caches, attachments, the past-key aliases, views
 * and skills. The webhooks of the moved projects are deleted with their
 * delivery history and their pending deliveries closed: a webhook cannot
 * point at the other workspace.
 *
 * Relations, parents, projects, milestones and assignees that would end up
 * crossing the workspace are cut, not rewritten; each cut records the
 * event that already exists for it (`issue.relation_removed`,
 * `issue.parent_changed`, `issue.project_changed`, `issue.assigned`), and
 * every renumbered issue records `issue.team_changed`. One
 * `team.workspace_moved` event is written in each workspace.
 *
 * The write only runs with the `expectedPreviewHash` of the preview the
 * caller confirmed; a state change answers CONFLICT and writes nothing.
 * The first event doubles as the claim on the observed pre-state (the team
 * still in its workspace, the destination key free, no kept issue key
 * colliding there, the actor still owner on both sides, every renumbered
 * issue still where the preview saw it); a lost claim applies nothing and
 * the command re-reads, re-checks the hash and answers CONFLICT.
 */

/** One preview list: at most 20 entries, the rest in the total. */
const previewListMax = 20

/** Same retry bound as the other mutation commands: one read per attempt. */
const mutationAttempts = 3

export type TeamWorkspaceMoveCounts = {
  activityEvents: number
  attachments: number
  comments: number
  cycles: number
  documents: number
  embeddings: number
  initiativeUpdates: number
  initiatives: number
  intakes: number
  issues: number
  labels: number
  milestones: number
  notifications: number
  projectUpdates: number
  projects: number
  renumbered: number
  skills: number
  views: number
}

/** One cut or renumbered record the preview exposes (up to 20 each). */
export type TeamMovePreviewCut =
  | { kind: "issue_renumbered"; id: string; fromKey: string; toKey: string }
  | { kind: "relation_cut"; id: string; relatedIssueId: string; type: string }
  | { kind: "parent_cut"; id: string; parentId: string }
  | { kind: "project_cut"; id: string; projectId: string }
  | { kind: "subscription_cut"; id: string; userId: string }
  | { kind: "initiative_link_cut"; initiativeId: string; projectId: string }
  | {
      kind: "promotion_cut"
      intakeId: string
      targetType: string
      targetId: string
    }
  | {
      kind: "artifact_link_cut"
      artifactId: string
      targetType: string
      targetId: string
    }

/** One label of the moving corpus: paired by name in the destination or created there. */
export type TeamMovePreviewLabel = { created: boolean; name: string }

/** An assignee that is not a member of the destination and gets cleared. */
export type TeamMovePreviewAssignee = { issueId: string; userId: string }

/** A webhook of a moved project that is deleted with its history. */
export type TeamMovePreviewWebhook = {
  projectId: string
  url: string
  webhookId: string
}

export type TeamWorkspaceMovePreview = {
  counts: TeamWorkspaceMoveCounts
  /** Error keys that refuse the move; empty when the move is possible. */
  refusals: string[]
  cuts: TeamMovePreviewCut[]
  cutsTotal: number
  labels: TeamMovePreviewLabel[]
  labelsTotal: number
  assignees: TeamMovePreviewAssignee[]
  assigneesTotal: number
  webhooks: TeamMovePreviewWebhook[]
  webhooksTotal: number
  previewHash: string
}

type MovingIssue = {
  assigneeUserId: string | null
  id: string
  key: string
  milestoneId: string | null
  number: number
  parentId: string | null
  projectId: string | null
  teamId: string
}

type LabelPlanRow = {
  created: boolean
  color: string
  name: string
  srcLabelId: string
}

/** The whole pre-state the batch depends on; the hash covers it. */
type MovePlan = {
  src: string
  dst: string
  teamId: string
  teamKey: string
  teamSequence: number
  /**
   * The newest `activity_event` rowid of the two workspaces, read before
   * the rest of the plan: a claim guard, not part of the confirmed corpus
   * (out of the preview hash), so any event written after the read fails
   * the claim instead of moving an unconfirmed pre-state.
   */
  activityWatermark: number
  /** The team's own issues (trash included: the corpus moves whole). */
  teamIssues: MovingIssue[]
  /** Their sub-issues, crossing teams, by the parent chain (not the M0 rows). */
  treeIssues: MovingIssue[]
  /** Tree rows that keep no team membership here: old key, new team. */
  renumbered: { fromKey: string; id: string; teamId: string; toKey: string }[]
  /** `projectId` of the moving projects. */
  movingProjects: string[]
  movingMilestones: string[]
  projectUpdateIds: string[]
  cycleIds: string[]
  intakeIds: string[]
  intakeClarificationIds: string[]
  movingInitiatives: string[]
  movingInitiativeUpdates: string[]
  /** Links the destination initiative keeps pointing at a moved project. */
  initiativeLinkCuts: { initiativeId: string; projectId: string }[]
  movingArtifacts: string[]
  artifactVersionIds: string[]
  /** Links cut from a moving document (target stays or is dangling). */
  artifactLinkCuts: {
    artifactId: string
    targetId: string
    targetType: string
  }[]
  promotionMoves: {
    intakeId: string
    targetId: string
    targetType: string
  }[]
  promotionCuts: {
    intakeId: string
    targetId: string
    targetType: string
  }[]
  labelPlan: LabelPlanRow[]
  assignees: { issueId: string; userId: string }[]
  subscriptionCuts: { issueId: string; userId: string }[]
  relationCuts: { id: string; relatedIssueId: string; type: string }[]
  parentCuts: { id: string; parentId: string }[]
  projectCuts: { id: string; projectId: string }[]
  webhookIds: string[]
  viewIds: string[]
  skillIds: string[]
  counts: TeamWorkspaceMoveCounts
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`
  }
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`
}

/** A stable id list as SQL: empty lists select nothing, never `IN ()`. */
/**
 * Inline a string as a quoted SQL literal, for the trigger DDL: triggers
 * cannot bind parameters, so the `when` clauses carry the ids as literals.
 * The values are generated ids, and single quotes are doubled for safety.
 */
function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/**
 * The list body for `in (${idList(...)}): a subquery over the whole list
 * as one JSON array bound once, so the statement keeps a constant number
 * of variables no matter how many ids the corpus carries. `json_each('[]')`
 * selects nothing, so an empty list matches no row and needs no special
 * case. The parentheses are the call site's.
 */
function idList(ids: string[]): SQL {
  return sql`select value from json_each(${JSON.stringify(ids)})`
}

/**
 * The four key pairs the move can create in the destination, as one
 * `select 1` per pair (a hit anywhere is a collision):
 *
 * 1. the moving issues' current keys against the destination's current
 *    keys;
 * 2. the renumbered issues' new keys against the destination's current
 *    keys;
 * 3. the same new keys against the destination's alias keys;
 * 4. the moving issues' aliases against the destination's current keys
 *    and aliases.
 *
 * The preview's `errors.team.issueKeyCollision` and the claim's guard use
 * this same predicate, so a collision that appears after the preview is a
 * `CONFLICT`, never a bare `UNIQUE` error.
 */
function keyCollisionHitSql(
  src: string,
  dst: string,
  movingIssueIds: string[],
  renumberedToKeys: string[],
): SQL {
  // The renumbered new keys travel as one JSON array bound once
  // (`json_each`), the same pattern as `notification.ts` and
  // `issue-subscription.ts`: a `union` of one SELECT per key grows with the
  // corpus and hit SQLite's compound-SELECT term limit (500 terms) on teams
  // with 501 or more renumbered descendants. `json_each('[]')` selects
  // nothing, so an empty list needs no special case.
  const movingKeys = sql`(
    select ${issue.key} from ${issue}
      where ${issue.workspaceId} = ${src} and ${issue.id} in (${idList(movingIssueIds)})
    union
    select value from json_each(${JSON.stringify(renumberedToKeys)})
  )`
  return sql`
    select 1 from ${issue} as dstIssue
      where dstIssue.workspaceId = ${dst} and dstIssue.key in (${movingKeys})
    union all
    select 1 from ${issueKeyAlias} as dstAlias
      where dstAlias.workspaceId = ${dst} and dstAlias.key in (${movingKeys})
    union all
    select 1 from ${issueKeyAlias} as srcAlias
      where srcAlias.workspaceId = ${src}
        and srcAlias.issueId in (${idList(movingIssueIds)})
        and srcAlias.key in (
          select i.key from ${issue} as i where i.workspaceId = ${dst}
        )
    union all
    select 1 from ${issueKeyAlias} as srcAlias2
      join ${issueKeyAlias} as dstAlias2
        on dstAlias2.workspaceId = ${dst} and dstAlias2.key = srcAlias2.key
      where srcAlias2.workspaceId = ${src}
        and srcAlias2.issueId in (${idList(movingIssueIds)})
  `
}

function refusalError(key: ErrorKey): never {
  if (key === "errors.team.notFound") throw new NotFoundError(key)
  if (key === "errors.workspace.forbidden") throw new ForbiddenError(key)
  throw new ValidationError(key)
}

const zeroCounts: TeamWorkspaceMoveCounts = {
  activityEvents: 0,
  attachments: 0,
  comments: 0,
  cycles: 0,
  documents: 0,
  embeddings: 0,
  initiativeUpdates: 0,
  initiatives: 0,
  intakes: 0,
  issues: 0,
  labels: 0,
  milestones: 0,
  notifications: 0,
  projectUpdates: 0,
  projects: 0,
  renumbered: 0,
  skills: 0,
  views: 0,
}

/**
 * Reads the pre-state and computes everything the move (and its preview)
 * depends on. Pure read: it writes nothing.
 *
 * The authorization gates run before any other read (the watermark
 * included), in this order, so a refusal never builds — or leaks — a plan:
 *
 * 1. a missing team answers `errors.team.notFound` with a null plan;
 * 2. a user who is not a member of the source answers the same refusal,
 *    so the two are indistinguishable in every field, in the preview and
 *    in the move (NOT_FOUND), and no corpus is read for them;
 * 3. a destination the user is not a member of (or that does not exist)
 *    answers `errors.workspace.invalid` without reading any destination
 *    data;
 * 4. a non-owner on either side answers `errors.workspace.forbidden`
 *    (FORBIDDEN) before the plan is built, so a member or admin of the
 *    source never sees counts, labels, webhook urls, keys or the hash of
 *    the corpus.
 *
 * Only an owner of both sides gets the plan; the remaining refusals
 * (`sameWorkspace`, `keyTaken`, the key collision, ...) are computed after
 * it, as before. The activity watermark is read before the rest of the
 * plan so an interleaved change is visible to the claim.
 */
async function computePlan(
  db: AppDatabase,
  input: { targetWorkspaceId: string; teamId: string; userId: string },
): Promise<{ plan: MovePlan | null; refusals: ErrorKey[] }> {
  const teamRow = await db.query.team.findFirst({
    where: eq(team.id, input.teamId),
  })
  if (!teamRow) {
    return { plan: null, refusals: ["errors.team.notFound"] }
  }
  const src = teamRow.workspaceId
  const dst = input.targetWorkspaceId
  const t1 = teamRow.id
  // Gate before any corpus read: a user who is not a member of the source
  // answers exactly like a missing team — same refusal, same neutral
  // preview and the same move error — so the corpus is never read for
  // them and the two cases are indistinguishable.
  const srcMembership = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, src),
      eq(workspaceMembership.userId, input.userId),
    ),
  })
  if (!srcMembership) {
    return { plan: null, refusals: ["errors.team.notFound"] }
  }
  // Gate before any destination read: a destination the actor is not a
  // member of (or that does not exist) answers the neutral refusal, so no
  // destination data is read at all.
  const dstMembership = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, dst),
      eq(workspaceMembership.userId, input.userId),
    ),
  })
  if (!dstMembership) {
    return { plan: null, refusals: ["errors.workspace.invalid"] }
  }
  // Moving requires the owner role on both sides; anything else is
  // refused before the plan is built, so no counts, labels, webhook urls,
  // keys or hash of the corpus leak to a member or admin of the source.
  if (srcMembership.role !== "owner" || dstMembership.role !== "owner") {
    return { plan: null, refusals: ["errors.workspace.forbidden"] }
  }
  // The activity watermark (claim guard, out of the confirmed corpus):
  // the newest `activity_event` rowid of the two workspaces, read before
  // the rest of the plan so an interleaved change is visible to the claim,
  // which fails instead of moving a pre-state the caller never confirmed.
  const [activityWatermarkRow] = await db.all<{ n: number }>(
    sql`select coalesce(max(rowid), 0) as n from ${activityEvent}
      where ${activityEvent.workspaceId} in (${src}, ${dst})`,
  )
  const activityWatermark = activityWatermarkRow?.n ?? 0
  const refusals: ErrorKey[] = []
  if (src === dst) refusals.push("errors.team.sameWorkspace")
  const dstKeyTaken = await db.query.team.findFirst({
    where: and(eq(team.workspaceId, dst), eq(team.key, teamRow.key)),
  })
  if (dstKeyTaken) refusals.push("errors.team.keyTaken")

  // The team's own issues (trash included: the corpus moves whole), and
  // the sub-issue tree below them: a recursive walk over `parentId` across
  // teams, `UNION` (set semantics) so a stray cycle in the data
  // terminates. The predicate is non-correlated: one evaluation.
  const [teamIssues, treeIssues] = await Promise.all([
    db.query.issue.findMany({
      columns: {
        assigneeUserId: true,
        id: true,
        key: true,
        milestoneId: true,
        number: true,
        parentId: true,
        projectId: true,
        teamId: true,
      },
      where: and(eq(issue.teamId, t1), eq(issue.workspaceId, src)),
    }),
    db.query.issue.findMany({
      columns: {
        assigneeUserId: true,
        id: true,
        key: true,
        milestoneId: true,
        number: true,
        parentId: true,
        projectId: true,
        teamId: true,
      },
      where: and(
        eq(issue.workspaceId, src),
        sql`${issue.id} in (
          with recursive tree(id) as (
            select i.id from ${issue} as i
            where i.workspaceId = ${src}
              and i.parentId in (
                select i0.id from ${issue} as i0
                where i0.teamId = ${t1} and i0.workspaceId = ${src}
              )
            union
            select i.id from ${issue} as i
            join tree on i.parentId = tree.id
            where i.workspaceId = ${src}
          )
          select id from tree
        )`,
      ),
    }),
  ])
  const mIssueIds = new Set(teamIssues.map((row) => row.id))
  const renumberedRows = treeIssues
    .filter((row) => row.teamId !== t1)
    .sort((a, b) =>
      a.key === b.key ? a.id.localeCompare(b.id) : a.key < b.key ? -1 : 1,
    )
  // Key order: the first row takes the first new number, like the DJA-639
  // team move. The destination cannot own a `teamKey-N` key of its own (no
  // team with this key: the refusal above), so the renumbered keys never
  // collide with a kept one.
  const renumbered = renumberedRows.map((row, index) => ({
    fromKey: row.key,
    id: row.id,
    teamId: row.teamId,
    toKey: `${teamRow.key}-${teamRow.issueSequence + index + 1}`,
  }))

  const [projectRows, cycleRows, intakeRows] = await Promise.all([
    db.query.project.findMany({
      columns: { id: true },
      where: and(eq(project.primaryTeamId, t1), eq(project.workspaceId, src)),
    }),
    db.query.cycle.findMany({
      columns: { id: true },
      where: and(eq(cycle.teamId, t1), eq(cycle.workspaceId, src)),
    }),
    db.query.intake.findMany({
      columns: { id: true },
      where: and(eq(intake.teamId, t1), eq(intake.workspaceId, src)),
    }),
  ])
  const movingProjects = projectRows.map((row) => row.id)
  const cycleIds = cycleRows.map((row) => row.id)
  const intakeIds = intakeRows.map((row) => row.id)
  const [milestoneRows, projectUpdateRows, intakeClarificationRows] =
    await Promise.all([
      db.query.milestone.findMany({
        columns: { id: true },
        where:
          movingProjects.length === 0
            ? isNull(milestone.id)
            : and(
                eq(milestone.workspaceId, src),
                sql`${milestone.projectId} in (${idList(movingProjects)})`,
              ),
      }),
      db.query.projectUpdate.findMany({
        columns: { id: true },
        where:
          movingProjects.length === 0
            ? isNull(projectUpdate.id)
            : and(
                eq(projectUpdate.workspaceId, src),
                sql`${projectUpdate.projectId} in (${idList(movingProjects)})`,
              ),
      }),
      db.query.intakeClarification.findMany({
        columns: { id: true },
        where:
          intakeIds.length === 0
            ? isNull(intakeClarification.id)
            : and(
                eq(intakeClarification.workspaceId, src),
                sql`${intakeClarification.intakeId} in (${idList(intakeIds)})`,
              ),
      }),
    ])
  const movingMilestones = milestoneRows.map((row) => row.id)
  const projectUpdateIds = projectUpdateRows.map((row) => row.id)
  const intakeClarificationIds = intakeClarificationRows.map((row) => row.id)

  // Initiatives: they move with their updates when every linked project
  // moves (an initiative with no linked projects moves). A linked project
  // that stays keeps the initiative behind and the link is cut.
  const srcInitiatives = await db.query.initiative.findMany({
    columns: { id: true },
    where: eq(initiative.workspaceId, src),
  })
  const initiativeLinks = await db.query.initiativeProject.findMany({
    where:
      srcInitiatives.length === 0
        ? isNull(initiativeProject.initiativeId)
        : sql`${initiativeProject.initiativeId} in (${idList(srcInitiatives.map((row) => row.id))})`,
  })
  const projectsThatMove = new Set(movingProjects)
  const initiativeMoves = new Map<string, boolean>()
  for (const row of srcInitiatives) {
    const linked = initiativeLinks.filter(
      (link) => link.initiativeId === row.id,
    )
    initiativeMoves.set(
      row.id,
      linked.every((link) => projectsThatMove.has(link.projectId)),
    )
  }
  const movingInitiatives = srcInitiatives
    .filter((row) => initiativeMoves.get(row.id))
    .map((row) => row.id)
  // A link is cut when the initiative stays behind (some project stays) and
  // this project moves: the row has no workspace, so a cross-workspace
  // (initiative, project) pair must not survive the move.
  const initiativeLinkCuts = initiativeLinks.filter(
    (link) =>
      !initiativeMoves.get(link.initiativeId) &&
      projectsThatMove.has(link.projectId),
  )
  const initiativeUpdateRows = await db.query.initiativeUpdate.findMany({
    columns: { id: true },
    where:
      movingInitiatives.length === 0
        ? isNull(initiativeUpdate.id)
        : and(
            eq(initiativeUpdate.workspaceId, src),
            sql`${initiativeUpdate.initiativeId} in (${idList(movingInitiatives)})`,
          ),
  })

  // Documents: an artifact moves with its versions and links when every
  // internal link (issue/project/milestone/initiative/intake) points at a
  // record that moves; `url` links are neutral, an `agent_run` or
  // `activity_event` link keeps the document behind, and a dangling
  // internal link is cut. Versions and links follow the document.
  const movingInitiativeIds = new Set(movingInitiatives)
  const movingMilestoneIds = new Set(movingMilestones)
  const movingIntakeIds = new Set(intakeIds)
  const mIssueIdsWithTree = new Set([
    ...mIssueIds,
    ...treeIssues.map((row) => row.id),
  ])
  const srcArtifacts = await db.query.artifact.findMany({
    columns: { id: true },
    where: eq(artifact.workspaceId, src),
  })
  const artifactLinks = await db.query.artifactLink.findMany({
    where:
      srcArtifacts.length === 0
        ? isNull(artifactLink.id)
        : sql`${artifactLink.artifactId} in (${idList(srcArtifacts.map((row) => row.id))})`,
  })
  const linkMoves = (link: {
    targetId: string | null
    targetType: string
  }): boolean | null => {
    // `null` keeps the document behind; `true`/`false` per moving target.
    if (link.targetType === "url") return true
    if (
      link.targetType === "agent_run" ||
      link.targetType === "activity_event"
    ) {
      return null
    }
    if (link.targetId === null) return true
    switch (link.targetType) {
      case "issue":
        return mIssueIdsWithTree.has(link.targetId)
      case "project":
        return projectsThatMove.has(link.targetId)
      case "milestone":
        return movingMilestoneIds.has(link.targetId)
      case "initiative":
        return movingInitiativeIds.has(link.targetId)
      case "intake":
        return movingIntakeIds.has(link.targetId)
      default:
        return null
    }
  }
  // A link whose target is not in the moving set needs one existence check
  // per target type: an existing record keeps its document behind; a
  // dangling target is cut from a document that moves.
  const pendingByType = new Map<string, Set<string>>()
  for (const row of srcArtifacts) {
    for (const link of artifactLinks) {
      if (link.artifactId !== row.id) continue
      if (linkMoves(link) !== false || link.targetId === null) continue
      const set = pendingByType.get(link.targetType) ?? new Set<string>()
      set.add(link.targetId)
      pendingByType.set(link.targetType, set)
    }
  }
  const existingOf: Record<string, (ids: string[]) => Promise<string[]>> = {
    issue: (ids) =>
      (
        db.query.issue.findMany({
          columns: { id: true },
          where: and(
            eq(issue.workspaceId, src),
            sql`${issue.id} in (${idList(ids)})`,
          ),
        }) as Promise<{ id: string }[]>
      ).then((rows) => rows.map((r) => r.id)),
    project: (ids) =>
      (
        db.query.project.findMany({
          columns: { id: true },
          where: and(
            eq(project.workspaceId, src),
            sql`${project.id} in (${idList(ids)})`,
          ),
        }) as Promise<{ id: string }[]>
      ).then((rows) => rows.map((r) => r.id)),
    milestone: (ids) =>
      (
        db.query.milestone.findMany({
          columns: { id: true },
          where: and(
            eq(milestone.workspaceId, src),
            sql`${milestone.id} in (${idList(ids)})`,
          ),
        }) as Promise<{ id: string }[]>
      ).then((rows) => rows.map((r) => r.id)),
    initiative: (ids) =>
      (
        db.query.initiative.findMany({
          columns: { id: true },
          where: and(
            eq(initiative.workspaceId, src),
            sql`${initiative.id} in (${idList(ids)})`,
          ),
        }) as Promise<{ id: string }[]>
      ).then((rows) => rows.map((r) => r.id)),
    intake: (ids) =>
      (
        db.query.intake.findMany({
          columns: { id: true },
          where: and(
            eq(intake.workspaceId, src),
            sql`${intake.id} in (${idList(ids)})`,
          ),
        }) as Promise<{ id: string }[]>
      ).then((rows) => rows.map((r) => r.id)),
  }
  const existing = new Map<string, Set<string>>()
  for (const [type, ids] of pendingByType) {
    const checker = existingOf[type]
    if (!checker) continue
    existing.set(type, new Set(await checker([...ids])))
  }
  const artifactLinkCuts: {
    artifactId: string
    targetId: string
    targetType: string
  }[] = []
  const movingArtifacts: string[] = []
  for (const row of srcArtifacts) {
    const links = artifactLinks.filter((link) => link.artifactId === row.id)
    let moves = true
    const documentCuts: {
      artifactId: string
      targetId: string
      targetType: string
    }[] = []
    for (const link of links) {
      const targetMoves = linkMoves(link)
      if (targetMoves === null) {
        // A neutral target (agent run, activity event or an unknown type)
        // does not move, and the batch has no statement that moves that
        // kind of link: the document stays behind with versions and links.
        moves = false
        break
      }
      if (targetMoves || link.targetId === null) continue
      const targetId = link.targetId
      if (existing.get(link.targetType)?.has(targetId)) {
        // A record that stays: the document and this link stay behind.
        moves = false
        break
      }
      documentCuts.push({
        artifactId: row.id,
        targetId,
        targetType: link.targetType,
      })
    }
    if (moves) {
      movingArtifacts.push(row.id)
      artifactLinkCuts.push(...documentCuts)
    } else {
      // The document stays: its links to moving records are cut (there is
      // no unlink event, so the preview is the only record of the cut).
      for (const link of links) {
        if (linkMoves(link) !== true || link.targetId === null) continue
        artifactLinkCuts.push({
          artifactId: row.id,
          targetId: link.targetId,
          targetType: link.targetType,
        })
      }
    }
  }
  const artifactVersionRows = await db.query.artifactVersion.findMany({
    columns: { id: true },
    where:
      movingArtifacts.length === 0
        ? isNull(artifactVersion.id)
        : sql`${artifactVersion.artifactId} in (${idList(movingArtifacts)})`,
  })

  // Intake promotions: they follow their intake when the promoted record
  // moves; otherwise the link is cut.
  const promotions = await db.query.intakePromotion.findMany({
    where:
      intakeIds.length === 0
        ? isNull(intakePromotion.intakeId)
        : sql`${intakePromotion.intakeId} in (${idList(intakeIds)})`,
  })
  const promotionMoves: {
    intakeId: string
    targetId: string
    targetType: string
  }[] = []
  const promotionCuts: {
    intakeId: string
    targetId: string
    targetType: string
  }[] = []
  for (const row of promotions) {
    const targetMoves =
      (row.targetType === "issue" && mIssueIdsWithTree.has(row.targetId)) ||
      (row.targetType === "project" && projectsThatMove.has(row.targetId)) ||
      (row.targetType === "milestone" &&
        movingMilestoneIds.has(row.targetId)) ||
      (row.targetType === "initiative" && movingInitiativeIds.has(row.targetId))
    ;(targetMoves ? promotionMoves : promotionCuts).push(row)
  }

  // Labels used by the moving issues: paired by (case-insensitive) name in
  // the destination, created there when absent.
  const movingIssueIds = [...mIssueIdsWithTree]
  const dstLabels = (
    await db.query.label.findMany({ where: eq(label.workspaceId, dst) })
  ).reduce((map, row) => {
    map.set(row.name.toLowerCase(), row)
    return map
  }, new Map<string, { id: string; name: string; color: string }>())
  const usedLabelIds = new Set(
    (
      await db.query.issueLabel.findMany({
        columns: { labelId: true },
        where:
          movingIssueIds.length === 0
            ? isNull(issueLabel.issueId)
            : sql`${issueLabel.issueId} in (${idList(movingIssueIds)})`,
      })
    ).map((row) => row.labelId),
  )
  const srcLabelRows =
    usedLabelIds.size === 0
      ? []
      : await db.query.label.findMany({
          where: sql`${label.id} in (${idList([...usedLabelIds])})`,
        })
  const labelPlan: LabelPlanRow[] = srcLabelRows.map((row) => {
    const existingLabel = dstLabels.get(row.name.toLowerCase())
    // The destination id of a created label is allocated by the batch, not
    // here: the plan must stay a pure function of the pre-state, or the
    // preview hash would change on every read. `Map.get` answers
    // `undefined` for an absent name.
    return {
      color: row.color,
      created: existingLabel === undefined,
      name: row.name,
      srcLabelId: row.id,
    }
  })

  // Assignees and subscriptions: the destination's members keep them; the
  // rest is cleared or cut.
  const dstMemberIds = new Set(
    (
      await db.query.workspaceMembership.findMany({
        columns: { userId: true },
        where: eq(workspaceMembership.workspaceId, dst),
      })
    ).map((row) => row.userId),
  )
  const assignees: { issueId: string; userId: string }[] = []
  for (const row of [...teamIssues, ...renumberedRows]) {
    if (row.assigneeUserId !== null && !dstMemberIds.has(row.assigneeUserId)) {
      assignees.push({ issueId: row.id, userId: row.assigneeUserId })
    }
  }
  const subscriptionCuts = (
    await db.query.issueSubscription.findMany({
      columns: { issueId: true, userId: true },
      where: and(
        eq(issueSubscription.workspaceId, src),
        sql`${issueSubscription.issueId} in (${idList(movingIssueIds)})`,
      ),
    })
  )
    .filter((row) => !dstMemberIds.has(row.userId))
    .map((row) => ({ issueId: row.issueId, userId: row.userId }))

  // Relations: both endpoints move together; exactly one endpoint moving
  // cuts the relation (the event names the moving side).
  const relationRows = await db.query.issueRelation.findMany({
    columns: { issueId: true, relatedIssueId: true, type: true },
    where: eq(issueRelation.workspaceId, src),
  })
  const relationCuts: { id: string; relatedIssueId: string; type: string }[] =
    []
  for (const row of relationRows) {
    const issueMoves = mIssueIdsWithTree.has(row.issueId)
    const relatedMoves = mIssueIdsWithTree.has(row.relatedIssueId)
    if (issueMoves && !relatedMoves) {
      relationCuts.push({
        id: row.issueId,
        relatedIssueId: row.relatedIssueId,
        type: row.type,
      })
    } else if (relatedMoves && !issueMoves) {
      // Symmetric: the event's subject is the moving side, the related id
      // the one that stays.
      relationCuts.push({
        id: row.relatedIssueId,
        relatedIssueId: row.issueId,
        type: row.type,
      })
    }
  }
  const parentCuts: { id: string; parentId: string }[] = []
  const projectCuts: { id: string; projectId: string }[] = []
  for (const row of [...teamIssues, ...renumberedRows]) {
    if (row.parentId !== null && !mIssueIdsWithTree.has(row.parentId)) {
      parentCuts.push({ id: row.id, parentId: row.parentId })
    }
    if (row.projectId !== null && !projectsThatMove.has(row.projectId)) {
      projectCuts.push({ id: row.id, projectId: row.projectId })
    }
  }

  // Webhooks of the moved projects: deleted with their history; the
  // pending deliveries close first.
  const webhookRows =
    movingProjects.length === 0
      ? []
      : await db.query.webhook.findMany({
          columns: { id: true, projectId: true, url: true },
          where: and(
            eq(webhook.workspaceId, src),
            sql`${webhook.projectId} in (${idList(movingProjects)})`,
          ),
        })
  const webhookIds = webhookRows.map((row) => row.id)

  // A collision the move could create in the destination (the four key
  // pairs the preview and the claim share): the moving issues' current
  // keys and the renumbered new keys against the destination's current
  // keys and aliases, and the moving issues' aliases against both.
  const keyCollision = await db.all(
    sql`select 1 as hit where exists (${keyCollisionHitSql(
      src,
      dst,
      movingIssueIds,
      renumbered.map((row) => row.toKey),
    )})`,
  )
  if (keyCollision.length > 0) {
    refusals.push("errors.team.issueKeyCollision")
  }

  // The corpus counts: the read-only mirror of the batch, over the
  // pre-move state. The subject ids are stable across the move, so the
  // same predicate serves the batch's trail update.
  const countOf = async (
    query: () => Promise<{ n: number }[]>,
  ): Promise<number> => (await query())[0]?.n ?? 0
  const viewIds = (
    await db.query.view.findMany({
      columns: { id: true },
      where: and(eq(view.teamId, t1), eq(view.workspaceId, src)),
    })
  ).map((row) => row.id)
  const skillIds = (
    await db.query.skill.findMany({
      columns: { id: true },
      where: and(eq(skill.teamId, t1), eq(skill.workspaceId, src)),
    })
  ).map((row) => row.id)
  const subjectPre = sql`(
    (${activityEvent.targetType} = 'issue' and ${activityEvent.issueId} in (${idList(movingIssueIds)}))
    or (${activityEvent.targetType} = 'project' and ${activityEvent.targetId} in (${idList(movingProjects)}))
    or (${activityEvent.targetType} = 'milestone' and ${activityEvent.targetId} in (${idList(movingMilestones)}))
    or (${activityEvent.targetType} = 'cycle' and ${activityEvent.targetId} in (${idList(cycleIds)}))
    or (${activityEvent.targetType} = 'team' and ${activityEvent.targetId} = ${t1})
    or (${activityEvent.targetType} = 'initiative' and ${activityEvent.targetId} in (${idList(movingInitiatives)}))
    or (${activityEvent.targetType} = 'artifact' and ${activityEvent.targetId} in (${idList(movingArtifacts)}))
    or (${activityEvent.targetType} = 'intake' and ${activityEvent.targetId} in (${idList(intakeIds)}))
    or (${activityEvent.targetType} = 'skill' and ${activityEvent.targetId} in (${idList(skillIds)}))
    or (${activityEvent.targetType} = 'view' and ${activityEvent.targetId} in (${idList(viewIds)}))
  )`
  const [activityEvents, notifications, comments, attachments, embeddings] =
    await Promise.all([
      countOf(() =>
        db
          .select({ n: sql<number>`count(*)` })
          .from(activityEvent)
          .where(and(eq(activityEvent.workspaceId, src), subjectPre)),
      ),
      countOf(() =>
        db
          .select({ n: sql<number>`count(*)` })
          .from(notification)
          .where(
            and(
              eq(notification.workspaceId, src),
              sql`${notification.activityEventId} in (
                select ${activityEvent.id} from ${activityEvent}
                where ${activityEvent.workspaceId} = ${src} and ${subjectPre}
              )`,
            ),
          ),
      ),
      countOf(() =>
        db
          .select({ n: sql<number>`count(*)` })
          .from(comment)
          .where(
            and(
              eq(comment.workspaceId, src),
              sql`${comment.issueId} in (${idList(movingIssueIds)})`,
            ),
          ),
      ),
      countOf(() =>
        db
          .select({ n: sql<number>`count(*)` })
          .from(attachment)
          .where(
            and(
              eq(attachment.workspaceId, src),
              sql`(
                (${attachment.targetType} = 'issue' and ${attachment.targetId} in (${idList(movingIssueIds)}))
                or (${attachment.targetType} = 'project' and ${attachment.targetId} in (${idList(movingProjects)}))
                or (${attachment.targetType} = 'artifact' and ${attachment.targetId} in (${idList(movingArtifacts)}))
                or (${attachment.targetType} = 'initiative' and ${attachment.targetId} in (${idList(movingInitiatives)}))
              )`,
            ),
          ),
      ),
      countOf(() =>
        db
          .select({ n: sql<number>`count(*)` })
          .from(embedding)
          .where(
            and(
              eq(embedding.workspaceId, src),
              sql`(
                (${embedding.targetType} = 'issue' and ${embedding.targetId} in (${idList(movingIssueIds)}))
                or (${embedding.targetType} = 'artifact' and ${embedding.targetId} in (${idList(movingArtifacts)}))
              )`,
            ),
          ),
      ),
    ])

  const plan: MovePlan = {
    src,
    dst,
    teamId: t1,
    teamKey: teamRow.key,
    teamSequence: teamRow.issueSequence,
    activityWatermark,
    teamIssues,
    treeIssues,
    renumbered,
    movingProjects,
    movingMilestones,
    projectUpdateIds,
    cycleIds,
    intakeIds,
    intakeClarificationIds,
    movingInitiatives,
    movingInitiativeUpdates: initiativeUpdateRows.map((row) => row.id),
    initiativeLinkCuts,
    movingArtifacts,
    artifactVersionIds: artifactVersionRows.map((row) => row.id),
    artifactLinkCuts,
    promotionMoves,
    promotionCuts,
    labelPlan,
    assignees,
    subscriptionCuts,
    relationCuts,
    parentCuts,
    projectCuts,
    webhookIds,
    counts: {
      activityEvents,
      attachments,
      comments,
      cycles: cycleIds.length,
      documents: movingArtifacts.length,
      embeddings,
      initiativeUpdates: initiativeUpdateRows.length,
      initiatives: movingInitiatives.length,
      intakes: intakeIds.length,
      issues: teamIssues.length,
      labels: labelPlan.length,
      milestones: movingMilestones.length,
      notifications,
      projectUpdates: projectUpdateRows.length,
      projects: movingProjects.length,
      renumbered: renumbered.length,
      skills: skillIds.length,
      views: viewIds.length,
    },
    viewIds,
    skillIds,
  }
  return { plan, refusals: [...new Set(refusals)] }
}

/**
 * The fingerprint the move command requires: the whole pre-state, stable
 * while the state is.
 */
function previewHashOf(plan: MovePlan): string {
  // The activity watermark guards the claim, it is not part of the
  // confirmed corpus: an event written after the plan must not change the
  // hash (it must fail the claim and let the retry re-read).
  const corpus: Record<string, unknown> = { ...plan }
  delete corpus.activityWatermark
  return createHash("sha256").update(stableStringify(corpus)).digest("hex")
}

/**
 * Read-only preview of the move: the corpus counts, short lists (20 each)
 * of what is cut, renumbered, paired/created, cleared or deleted, and the
 * error keys of what refuses. The `previewHash` is what
 * `moveTeamToWorkspace` requires; a state change answers CONFLICT and
 * writes nothing.
 */
export async function previewTeamWorkspaceMove(
  db: AppDatabase,
  input: { targetWorkspaceId: string; teamId: string; userId: string },
): Promise<TeamWorkspaceMovePreview> {
  const { plan, refusals } = await computePlan(db, input)
  if (!plan) {
    return {
      counts: zeroCounts,
      refusals,
      cuts: [],
      cutsTotal: 0,
      labels: [],
      labelsTotal: 0,
      assignees: [],
      assigneesTotal: 0,
      webhooks: [],
      webhooksTotal: 0,
      previewHash: "",
    }
  }
  const webhookRows =
    plan.webhookIds.length === 0
      ? []
      : await db.query.webhook.findMany({
          columns: { id: true, projectId: true, url: true },
          where: sql`${webhook.id} in (${idList(plan.webhookIds)})`,
        })
  const cuts: TeamMovePreviewCut[] = [
    ...plan.renumbered.map((row) => ({
      fromKey: row.fromKey,
      id: row.id,
      kind: "issue_renumbered" as const,
      toKey: row.toKey,
    })),
    ...plan.relationCuts.map((row) => ({
      id: row.id,
      kind: "relation_cut" as const,
      relatedIssueId: row.relatedIssueId,
      type: row.type,
    })),
    ...plan.parentCuts.map((row) => ({
      id: row.id,
      kind: "parent_cut" as const,
      parentId: row.parentId,
    })),
    ...plan.projectCuts.map((row) => ({
      id: row.id,
      kind: "project_cut" as const,
      projectId: row.projectId,
    })),
    ...plan.subscriptionCuts.map((row) => ({
      id: row.issueId,
      kind: "subscription_cut" as const,
      userId: row.userId,
    })),
    ...plan.initiativeLinkCuts.map((row) => ({
      initiativeId: row.initiativeId,
      kind: "initiative_link_cut" as const,
      projectId: row.projectId,
    })),
    ...plan.promotionCuts.map((row) => ({
      intakeId: row.intakeId,
      kind: "promotion_cut" as const,
      targetId: row.targetId,
      targetType: row.targetType,
    })),
    ...plan.artifactLinkCuts.map((row) => ({
      artifactId: row.artifactId,
      kind: "artifact_link_cut" as const,
      targetId: row.targetId,
      targetType: row.targetType,
    })),
  ]
  return {
    counts: plan.counts,
    refusals,
    cuts: cuts.slice(0, previewListMax),
    cutsTotal: cuts.length,
    labels: plan.labelPlan
      .slice(0, previewListMax)
      .map((row) => ({ created: row.created, name: row.name })),
    labelsTotal: plan.labelPlan.length,
    assignees: plan.assignees.slice(0, previewListMax),
    assigneesTotal: plan.assignees.length,
    webhooks: webhookRows.slice(0, previewListMax).map((row) => ({
      projectId: row.projectId ?? "",
      url: row.url,
      webhookId: row.id,
    })),
    webhooksTotal: webhookRows.length,
    previewHash: previewHashOf(plan),
  }
}

/**
 * Executes the move with the preview hash the caller confirmed. Recomputes
 * the plan, refuses on a hash change (CONFLICT, nothing written) or on the
 * preview's refusals, and runs one all-or-nothing batch. A lost claim
 * re-reads and re-checks the hash; the outcome is the team's new location
 * and the moved corpus's counts.
 */
export async function moveTeamToWorkspace(
  db: AppDatabase,
  input: {
    expectedPreviewHash: string
    now?: Date
    targetWorkspaceId: string
    teamId: string
    userId: string
  },
): Promise<{
  counts: TeamWorkspaceMoveCounts
  targetWorkspaceSlug: string
  teamId: string
  teamKey: string
}> {
  const at = input.now ?? new Date()
  let slug = ""
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    const { plan, refusals } = await computePlan(db, input)
    if (!plan) refusalError(refusals[0])
    if (previewHashOf(plan) !== input.expectedPreviewHash) {
      throw new ConflictError("errors.common.conflict")
    }
    if (refusals.length > 0) refusalError(refusals[0])
    const result = await runMoveBatch(
      db,
      { now: at, userId: input.userId },
      plan,
    )
    if (result === null) {
      // The claim lost between the read and the batch: the drift that broke
      // it changes the hash, so the next loop iteration answers CONFLICT.
      continue
    }
    const dstWorkspace = await db.query.workspace.findFirst({
      columns: { slug: true },
      where: eq(workspace.id, plan.dst),
    })
    slug = dstWorkspace?.slug ?? ""
    return {
      counts: result.counts,
      targetWorkspaceSlug: slug,
      teamId: plan.teamId,
      teamKey: plan.teamKey,
    }
  }
  throw new ConflictError("errors.common.conflict")
}

/** The whole move in one `runAtomic`; `null` when the claim lost. */
async function runMoveBatch(
  db: AppDatabase,
  input: { now: Date; userId: string },
  plan: MovePlan,
): Promise<{ counts: TeamWorkspaceMoveCounts } | null> {
  const { now, userId } = input
  const src = plan.src
  const dst = plan.dst
  const t1 = plan.teamId
  const n = plan.renumbered.length

  // The actor seen from each workspace: the events the batch writes there
  // (team move, renumbers, cuts) and their fan-out. The command is
  // session-only, so the actor is always the human user.
  const srcActor: ActivityActor = { kind: "human", userId, workspaceId: src }
  const dstActor: ActivityActor = { kind: "human", userId, workspaceId: dst }
  const movingIssues = idList(
    [...plan.teamIssues, ...plan.treeIssues].map((row) => row.id),
  )
  const movingProjectsSql = idList(plan.movingProjects)

  // The claim: the team still in its workspace, the destination key free,
  // no key collision the move could create there (the same four pairs the
  // preview refused), the activity watermark still the newest event of the
  // two workspaces (any newer event is an interleaved change), the moving
  // projects' webhook set unchanged (webhooks write no activity), the
  // actor still owner on both sides, and every renumbered issue still
  // where the preview saw it.
  const claimWhere = and(
    eq(team.id, t1),
    eq(team.workspaceId, src),
    sql`not exists (
      select 1 from ${team} as t2
      where t2.workspaceId = ${dst} and t2.key = ${plan.teamKey}
    )`,
    sql`not exists (${keyCollisionHitSql(
      src,
      dst,
      [...plan.teamIssues, ...plan.treeIssues].map((row) => row.id),
      plan.renumbered.map((row) => row.toKey),
    )})`,
    sql`not exists (
      select 1 from ${activityEvent} as ev
      where ev.workspaceId in (${src}, ${dst}) and ev.rowid > ${plan.activityWatermark}
    )`,
    sql`(select count(*) from ${webhook} as wh
      where wh.workspaceId = ${src} and wh.projectId in (${movingProjectsSql})
        and wh.id not in (${idList(plan.webhookIds)})) = 0`,
    sql`(select count(*) from ${webhook} as wh
      where wh.workspaceId = ${src} and wh.projectId in (${movingProjectsSql})) = ${plan.webhookIds.length}`,
    sql`exists (
      select 1 from ${workspaceMembership} as m1
      where m1.workspaceId = ${src} and m1.userId = ${userId}
        and m1.role = 'owner'
    )`,
    sql`exists (
      select 1 from ${workspaceMembership} as m2
      where m2.workspaceId = ${dst} and m2.userId = ${userId}
        and m2.role = 'owner'
    )`,
    // One set check over a JSON list of {id, teamId}: a conjunction of one
    // EXISTS per renumbered descendant grew with the corpus and hit
    // SQLite's expression depth limit (1000) on a valid tree of 1001.
    sql`not exists (
      select 1 from json_each(${JSON.stringify(
        plan.renumbered.map((row) => ({ id: row.id, teamId: row.teamId })),
      )}) as r
      where not exists (
        select 1 from ${issue} as ri
        where ri.id = json_extract(r.value, '$.id')
          and ri.workspaceId = ${src}
          and ri.teamId = json_extract(r.value, '$.teamId')
      )
    )`,
  ) as SQL

  const claim = claimEvent(
    db,
    {
      actor: srcActor,
      now,
      payload: {
        fromWorkspaceId: src,
        teamId: t1,
        teamKey: plan.teamKey,
        toWorkspaceId: dst,
      },
      target: { id: t1, type: "team" as ActivityTargetType },
      type: "team.workspace_moved",
    },
    team,
    claimWhere,
  )

  // The composite foreign keys (`cycle(teamId, workspaceId)`,
  // `intake(teamId, workspaceId)`, `milestone(projectId, workspaceId)`)
  // cannot follow a plain `UPDATE team SET workspaceId = …`: no statement
  // order keeps the (child, parent) pair valid at every statement
  // boundary. Scoped triggers move the children inside the parent's own
  // update statement, for the exact src → dst flip only; the unique names
  // keep a concurrent move of another team from moving this move's rows.
  //
  // The `activity_event` append-only update guard forbids the trail's
  // `workspaceId` rewrite. SQLite DDL is transactional, so the whole DDL
  // lifecycle is part of the batch itself: dropping the guard, creating the
  // scoped triggers, the write statements, dropping the scoped triggers and
  // re-creating the guard from its `sqlite_master` text. A failing batch
  // rolls all of it back and the schema is exactly as it was; the drops
  // carry no `if exists`, so a missing object fails the batch instead of a
  // no-op.
  const suffix = generateId().replace(/-/g, "").slice(0, 12)
  const teamTriggerName = `zcmv_team_${suffix}`
  const projectTriggerName = `zcmv_project_${suffix}`
  const guardRows = await db.all<{ sql: string }>(
    sql`select sql from sqlite_master
      where type = 'trigger' and name = 'activity_event_no_update'`,
  )
  const guardSql = guardRows[0]?.sql
  if (guardSql === undefined) {
    throw new Error("activity_event_no_update trigger is missing")
  }
  const teamTriggerSql = sql`create trigger ${sql.raw(teamTriggerName)}
      after update of workspaceId on ${team}
      when old.id = ${sql.raw(sqlQuote(t1))} and old.workspaceId = ${sql.raw(sqlQuote(src))}
        and new.workspaceId = ${sql.raw(sqlQuote(dst))}
      begin
        update ${cycle}
        set workspaceId = new.workspaceId
        where teamId = old.id and workspaceId = old.workspaceId;
        update ${intake}
        set workspaceId = new.workspaceId
        where teamId = old.id and workspaceId = old.workspaceId;
        update ${intakeClarification}
        set workspaceId = new.workspaceId
        where intakeId in (
          select id from ${intake}
          where teamId = old.id and workspaceId = new.workspaceId
        );
      end`
  const projectTriggerSql =
    plan.movingProjects.length > 0
      ? sql`create trigger ${sql.raw(projectTriggerName)}
        after update of workspaceId on ${project}
        when old.workspaceId = ${sql.raw(sqlQuote(src))}
          and new.workspaceId = ${sql.raw(sqlQuote(dst))}
          and old.id in (${sql.raw(plan.movingProjects.map((id) => sqlQuote(id)).join(", "))})
        begin
          update ${milestone}
          set workspaceId = new.workspaceId
          where projectId = old.id and workspaceId = old.workspaceId;
          update ${projectUpdate}
          set workspaceId = new.workspaceId
          where projectId = old.id and workspaceId = old.workspaceId;
        end`
      : null
  const dstInTeam = and(eq(team.id, t1), eq(team.workspaceId, dst)) as SQL

  // The actor's standing on both sides, re-checked at write time.
  const assigneeCase = sql`case
    when ${issue.assigneeUserId} is null then null
    when exists (
      select 1 from ${workspaceMembership} as wm
      where wm.workspaceId = ${dst} and wm.userId = ${issue.assigneeUserId}
    ) then ${issue.assigneeUserId}
    else null
  end`
  const parentCase = sql`case
    when ${issue.parentId} is null then null
    when ${issue.parentId} in (${movingIssues}) then ${issue.parentId}
    else null
  end`
  const projectCase = sql`case
    when ${issue.projectId} is null then null
    when ${issue.projectId} in (${movingProjectsSql}) then ${issue.projectId}
    else null
  end`
  const milestoneCase = sql`case
    when ${issue.milestoneId} is null then null
    when ${issue.milestoneId} in (${idList(plan.movingMilestones)}) then ${issue.milestoneId}
    else null
  end`

  // The team's own issues keep key and number (the corpus moves whole);
  // the parent, project and milestone CASEs cut what would cross the
  // workspace, and the assignee CASE clears what the destination cannot
  // see. Literal id sets: no mid-update table reads.
  const teamIssueUpdate = db
    .update(issue)
    .set({
      assigneeUserId: assigneeCase,
      milestoneId: milestoneCase,
      parentId: parentCase,
      projectId: projectCase,
      updatedAt: now,
      workspaceId: dst,
    })
    .where(and(eq(issue.teamId, t1), eq(issue.workspaceId, src), claim.claimed))
  // The renumbered set's sequence cost: one jump, like the DJA-639 move.
  const sequenceBump =
    n === 0
      ? null
      : db
          .update(team)
          .set({
            issueSequence: sql`${team.issueSequence} + ${n}`,
            updatedAt: now,
          })
          .where(and(dstInTeam, claim.claimed))
  // Per-row renumbering: each row takes the next number in key order (the
  // `cast` keeps the key integer), the old key lands in `issue_key_alias`
  // of the destination where it resolves the issue forever (`ON CONFLICT
  // DO NOTHING`: a key the destination already owns wins), and the
  // `issue.team_changed` event names both keys.
  const renumberedEvents: {
    id: string
    insert: ReturnType<typeof claimEvent>["insert"]
  }[] = []
  const renumberedUpdates: AtomicStatement[] = []
  const renumberedAliases: AtomicStatement[] = []
  for (let i = 0; i < n; i += 1) {
    const row = plan.renumbered[i]
    const offset = n - 1 - i
    renumberedUpdates.push(
      db
        .update(issue)
        .set({
          assigneeUserId: assigneeCase,
          cycleId: null,
          key: sql`(
            select ${team.key} || '-' || (cast(${team.issueSequence} - ${offset} as integer))
            from ${team}
            where ${dstInTeam}
          )`,
          milestoneId: milestoneCase,
          number: sql`(
            select cast(${team.issueSequence} - ${offset} as integer)
            from ${team}
            where ${dstInTeam}
          )`,
          parentId: parentCase,
          projectId: projectCase,
          teamId: t1,
          updatedAt: now,
          workspaceId: dst,
        })
        .where(
          and(eq(issue.id, row.id), eq(issue.workspaceId, src), claim.claimed),
        )
        .returning({ id: issue.id, key: issue.key, number: issue.number }),
    )
    renumberedAliases.push(
      insertWhen(
        db,
        issueKeyAlias,
        {
          createdAt: now,
          issueId: row.id,
          key: row.fromKey,
          workspaceId: dst,
        },
        team,
        and(dstInTeam, claim.claimed) as SQL,
      ).onConflictDoNothing(),
    )
    renumberedEvents.push(
      (() => {
        const event = claimEvent(
          db,
          {
            actor: dstActor,
            issueId: row.id,
            now,
            payload: {
              fromKey: row.fromKey,
              fromTeamId: row.teamId,
              toKey: `${plan.teamKey}-${plan.teamSequence + i + 1}`,
              toTeamId: t1,
            },
            type: "issue.team_changed",
          },
          team,
          and(dstInTeam, claim.claimed) as SQL,
          {
            // The issue update lands before this event in the batch: the
            // new key is already there when the payload is evaluated.
            payload: sql`json_object(
              'fromKey', ${row.fromKey},
              'fromTeamId', ${row.teamId},
              'toKey', (select ${issue.key} from ${issue} where ${issue.id} = ${row.id}),
              'toTeamId', ${t1}
            )`,
          },
        )
        return { id: event.id, insert: event.insert }
      })(),
    )
  }

  // The cuts: the events that already exist for each cut kind, in the
  // destination, for the moving side only.
  const cutWhere = and(dstInTeam, claim.claimed) as SQL
  const cutEvents: { id: string; insert: ReturnType<typeof insertWhen> }[] = []
  const cut = (
    issueId: string,
    type: string,
    payload: Record<string, string>,
  ) => {
    const row = activityEventRow({
      actor: dstActor,
      issueId,
      now,
      payload,
      type,
    })
    cutEvents.push({
      id: row.id,
      insert: insertWhen(db, activityEvent, row, team, cutWhere),
    })
  }
  for (const row of plan.relationCuts) {
    cut(row.id, "issue.relation_removed", {
      relatedIssueId: row.relatedIssueId,
      type: row.type,
    })
  }
  for (const row of plan.parentCuts) {
    cut(row.id, "issue.parent_changed", { from: row.parentId, to: "" })
  }
  for (const row of plan.projectCuts) {
    cut(row.id, "issue.project_changed", { from: row.projectId, to: "" })
  }
  for (const row of plan.assignees) {
    cut(row.issueId, "issue.assigned", {
      assigneeUserId: "",
      previousAssigneeUserId: row.userId,
    })
  }

  // The relations themselves: the rows with exactly one endpoint in the
  // moving set are deleted (either side may be the subject). The events
  // above name the moving side; the event's target is the issue, so the
  // deletion can land next to them.
  const relationCut = db.delete(issueRelation).where(
    and(
      eq(issueRelation.workspaceId, src),
      sql`(
          (${issueRelation.issueId} in (${movingIssues})
            and ${issueRelation.relatedIssueId} not in (${movingIssues}))
          or (${issueRelation.relatedIssueId} in (${movingIssues})
            and ${issueRelation.issueId} not in (${movingIssues}))
        )`,
      claim.claimed,
    ),
  )
  // The rows with both endpoints in the moving set follow the corpus: id,
  // type and date are preserved, only the workspace moves. The destination
  // read (`loadRelationsForIssue`) joins the other end by workspace, so a
  // row left in the source would be invisible on both sides.
  const relationMoveStmt = db
    .update(issueRelation)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(issueRelation.workspaceId, src),
        sql`(
            ${issueRelation.issueId} in (${movingIssues})
            and ${issueRelation.relatedIssueId} in (${movingIssues})
          )`,
        claim.claimed,
      ),
    )

  const teamUpdate = db
    .update(team)
    .set({ updatedAt: now, workspaceId: dst })
    .where(and(eq(team.id, t1), eq(team.workspaceId, src), claim.claimed))
    .returning({ id: team.id })
  const projectMoveStmt =
    plan.movingProjects.length === 0
      ? null
      : db
          .update(project)
          .set({ updatedAt: now, workspaceId: dst })
          .where(
            and(
              eq(project.primaryTeamId, t1),
              eq(project.workspaceId, src),
              claim.claimed,
            ),
          )
          .returning({ id: project.id })

  // The trail: the events whose subject moved. The subject ids are stable
  // across the move, so the batch reads them by id (no mid-update table
  // reads).
  const subject = sql`(
    (${activityEvent.targetType} = 'issue' and ${activityEvent.issueId} in (${movingIssues}))
    or (${activityEvent.targetType} = 'project' and ${activityEvent.targetId} in (${movingProjectsSql}))
    or (${activityEvent.targetType} = 'milestone' and ${activityEvent.targetId} in (${idList(plan.movingMilestones)}))
    or (${activityEvent.targetType} = 'cycle' and ${activityEvent.targetId} in (${idList(plan.cycleIds)}))
    or (${activityEvent.targetType} = 'team' and ${activityEvent.targetId} = ${t1})
    or (${activityEvent.targetType} = 'initiative' and ${activityEvent.targetId} in (${idList(plan.movingInitiatives)}))
    or (${activityEvent.targetType} = 'artifact' and ${activityEvent.targetId} in (${idList(plan.movingArtifacts)}))
    or (${activityEvent.targetType} = 'intake' and ${activityEvent.targetId} in (${idList(plan.intakeIds)}))
    or (${activityEvent.targetType} = 'skill' and ${activityEvent.targetId} in (${idList(plan.skillIds)}))
    or (${activityEvent.targetType} = 'view' and ${activityEvent.targetId} in (${idList(plan.viewIds)}))
  )`

  const commentUpdate = db
    .update(comment)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(comment.workspaceId, src),
        sql`${comment.issueId} in (${movingIssues})`,
        claim.claimed,
      ),
    )
  const activityUpdate = db
    .update(activityEvent)
    .set({ workspaceId: dst })
    .where(
      and(
        // The source's own `team.workspace_moved` claim stays home: the
        // source feed records the departure, the destination the arrival.
        ne(activityEvent.id, claim.id),
        eq(activityEvent.workspaceId, src),
        subject,
        claim.claimed,
      ),
    )
  const notificationUpdate = db
    .update(notification)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(notification.workspaceId, src),
        sql`${notification.activityEventId} in (
          select ${activityEvent.id} from ${activityEvent}
          where ${activityEvent.workspaceId} = ${dst} and ${subject}
        )`,
        claim.claimed,
      ),
    )
  const subscriptionMove = db
    .update(issueSubscription)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(issueSubscription.workspaceId, src),
        sql`${issueSubscription.issueId} in (${movingIssues})`,
        sql`exists (
          select 1 from ${workspaceMembership} as wm
          where wm.workspaceId = ${dst} and wm.userId = ${issueSubscription.userId}
        )`,
        claim.claimed,
      ),
    )
  const subscriptionCut = db.delete(issueSubscription).where(
    and(
      eq(issueSubscription.workspaceId, src),
      sql`${issueSubscription.issueId} in (${movingIssues})`,
      sql`not exists (
          select 1 from ${workspaceMembership} as wm
          where wm.workspaceId = ${dst} and wm.userId = ${issueSubscription.userId}
        )`,
      claim.claimed,
    ),
  )
  const embeddingUpdate = db
    .update(embedding)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(embedding.workspaceId, src),
        sql`(
          (${embedding.targetType} = 'issue' and ${embedding.targetId} in (${movingIssues}))
          or (${embedding.targetType} = 'artifact' and ${embedding.targetId} in (${idList(plan.movingArtifacts)}))
        )`,
        claim.claimed,
      ),
    )
  const collabUpdate = db
    .update(collabDocument)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(collabDocument.workspaceId, src),
        sql`(
          (${collabDocument.targetType} = 'issue' and ${collabDocument.targetId} in (${movingIssues}))
          or (${collabDocument.targetType} = 'project' and ${collabDocument.targetId} in (${movingProjectsSql}))
          or (${collabDocument.targetType} = 'initiative' and ${collabDocument.targetId} in (${idList(plan.movingInitiatives)}))
          or (${collabDocument.targetType} = 'artifact' and ${collabDocument.targetId} in (${idList(plan.movingArtifacts)}))
        )`,
        claim.claimed,
      ),
    )
  const attachmentUpdate = db
    .update(attachment)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(attachment.workspaceId, src),
        sql`(
          (${attachment.targetType} = 'issue' and ${attachment.targetId} in (${movingIssues}))
          or (${attachment.targetType} = 'project' and ${attachment.targetId} in (${movingProjectsSql}))
          or (${attachment.targetType} = 'artifact' and ${attachment.targetId} in (${idList(plan.movingArtifacts)}))
          or (${attachment.targetType} = 'initiative' and ${attachment.targetId} in (${idList(plan.movingInitiatives)}))
        )`,
        claim.claimed,
      ),
    )
  const aliasUpdate = db
    .update(issueKeyAlias)
    .set({ workspaceId: dst })
    .where(
      and(
        eq(issueKeyAlias.workspaceId, src),
        sql`${issueKeyAlias.issueId} in (${movingIssues})`,
        claim.claimed,
      ),
    )
  const initiativeMoveStmt =
    plan.movingInitiatives.length === 0
      ? null
      : db
          .update(initiative)
          .set({ updatedAt: now, workspaceId: dst })
          .where(
            and(
              sql`${initiative.id} in (${idList(plan.movingInitiatives)})`,
              eq(initiative.workspaceId, src),
              claim.claimed,
            ),
          )
  const initiativeLinkCut =
    plan.initiativeLinkCuts.length === 0
      ? null
      : db.delete(initiativeProject).where(
          and(
            sql`${initiativeProject.projectId} in (${idList(plan.movingProjects)})`,
            sql`not exists (
                select 1 from ${initiative} as ini
                where ini.id = ${initiativeProject.initiativeId}
                  and ini.workspaceId = ${dst}
              )`,
            claim.claimed,
          ),
        )
  const initiativeUpdateMove =
    plan.movingInitiativeUpdates.length === 0
      ? null
      : db
          .update(initiativeUpdate)
          .set({ workspaceId: dst })
          .where(
            and(
              sql`${initiativeUpdate.id} in (${idList(plan.movingInitiativeUpdates)})`,
              eq(initiativeUpdate.workspaceId, src),
              claim.claimed,
            ),
          )
  const artifactUpdate =
    plan.movingArtifacts.length === 0
      ? null
      : db
          .update(artifact)
          .set({ updatedAt: now, workspaceId: dst })
          .where(
            and(
              sql`${artifact.id} in (${idList(plan.movingArtifacts)})`,
              eq(artifact.workspaceId, src),
              claim.claimed,
            ),
          )
  const artifactVersionUpdate =
    plan.artifactVersionIds.length === 0
      ? null
      : db
          .update(artifactVersion)
          .set({ workspaceId: dst })
          .where(
            and(
              sql`${artifactVersion.id} in (${idList(plan.artifactVersionIds)})`,
              eq(artifactVersion.workspaceId, src),
              claim.claimed,
            ),
          )
  const artifactLinkMove =
    plan.movingArtifacts.length === 0
      ? null
      : db
          .update(artifactLink)
          .set({ workspaceId: dst })
          .where(
            and(
              eq(artifactLink.workspaceId, src),
              sql`${artifactLink.artifactId} in (${idList(plan.movingArtifacts)})`,
              sql`(
                (${artifactLink.targetType} = 'url')
                or (${artifactLink.targetType} = 'issue' and ${artifactLink.targetId} in (${movingIssues}))
                or (${artifactLink.targetType} = 'project' and ${artifactLink.targetId} in (${movingProjectsSql}))
                or (${artifactLink.targetType} = 'milestone' and ${artifactLink.targetId} in (${idList(plan.movingMilestones)}))
                or (${artifactLink.targetType} = 'initiative' and ${artifactLink.targetId} in (${idList(plan.movingInitiatives)}))
                or (${artifactLink.targetType} = 'intake' and ${artifactLink.targetId} in (${idList(plan.intakeIds)}))
              )`,
              claim.claimed,
            ),
          )
  const artifactLinkCut =
    plan.artifactLinkCuts.length === 0
      ? null
      : db.delete(artifactLink).where(
          and(
            eq(artifactLink.workspaceId, src),
            sql`(
                -- A staying document loses the links to moving records;
                -- not-in over the empty list is true, so with no moving
                -- document the branch covers every document.
                ${artifactLink.artifactId} not in (${idList(plan.movingArtifacts)})
                and (
                  (${artifactLink.targetType} = 'issue' and ${artifactLink.targetId} in (${movingIssues}))
                  or (${artifactLink.targetType} = 'project' and ${artifactLink.targetId} in (${movingProjectsSql}))
                  or (${artifactLink.targetType} = 'milestone' and ${artifactLink.targetId} in (${idList(plan.movingMilestones)}))
                  or (${artifactLink.targetType} = 'initiative' and ${artifactLink.targetId} in (${idList(plan.movingInitiatives)}))
                  or (${artifactLink.targetType} = 'intake' and ${artifactLink.targetId} in (${idList(plan.intakeIds)}))
                )
                or (
                  -- A moving document loses the links whose target is
                  -- dangling or stays behind.
                  ${artifactLink.artifactId} in (${idList(plan.movingArtifacts)})
                  and (
                    (${artifactLink.targetType} = 'issue' and ${artifactLink.targetId} not in (${movingIssues}))
                    or (${artifactLink.targetType} = 'project' and ${artifactLink.targetId} not in (${movingProjectsSql}))
                    or (${artifactLink.targetType} = 'milestone' and ${artifactLink.targetId} not in (${idList(plan.movingMilestones)}))
                    or (${artifactLink.targetType} = 'initiative' and ${artifactLink.targetId} not in (${idList(plan.movingInitiatives)}))
                    or (${artifactLink.targetType} = 'intake' and ${artifactLink.targetId} not in (${idList(plan.intakeIds)}))
                  )
                )
              )`,
            claim.claimed,
          ),
        )
  const intakePromotionMove =
    plan.promotionMoves.length === 0
      ? null
      : db
          .update(intakePromotion)
          .set({ workspaceId: dst })
          .where(
            and(
              eq(intakePromotion.workspaceId, src),
              sql`${intakePromotion.intakeId} in (${idList(plan.intakeIds)})`,
              sql`(
                (${intakePromotion.targetType} = 'issue' and ${intakePromotion.targetId} in (${movingIssues}))
                or (${intakePromotion.targetType} = 'project' and ${intakePromotion.targetId} in (${movingProjectsSql}))
                or (${intakePromotion.targetType} = 'milestone' and ${intakePromotion.targetId} in (${idList(plan.movingMilestones)}))
                or (${intakePromotion.targetType} = 'initiative' and ${intakePromotion.targetId} in (${idList(plan.movingInitiatives)}))
              )`,
              claim.claimed,
            ),
          )
  const intakePromotionCut =
    plan.promotionCuts.length === 0
      ? null
      : db.delete(intakePromotion).where(
          and(
            eq(intakePromotion.workspaceId, src),
            sql`${intakePromotion.intakeId} in (${idList(plan.intakeIds)})`,
            sql`(
                (${intakePromotion.targetType} = 'issue' and ${intakePromotion.targetId} not in (${movingIssues}))
                or (${intakePromotion.targetType} = 'project' and ${intakePromotion.targetId} not in (${movingProjectsSql}))
                or (${intakePromotion.targetType} = 'milestone' and ${intakePromotion.targetId} not in (${idList(plan.movingMilestones)}))
                or (${intakePromotion.targetType} = 'initiative' and ${intakePromotion.targetId} not in (${idList(plan.movingInitiatives)}))
              )`,
            claim.claimed,
          ),
        )
  const viewUpdate =
    plan.counts.views === 0
      ? null
      : db
          .update(view)
          .set({ updatedAt: now, workspaceId: dst })
          .where(
            and(eq(view.teamId, t1), eq(view.workspaceId, src), claim.claimed),
          )
  const skillUpdate =
    plan.counts.skills === 0
      ? null
      : db
          .update(skill)
          .set({ updatedAt: now, workspaceId: dst })
          .where(
            and(
              eq(skill.teamId, t1),
              eq(skill.workspaceId, src),
              claim.claimed,
            ),
          )
  const skillVersionUpdate =
    plan.counts.skills === 0
      ? null
      : db
          .update(skillVersion)
          .set({ workspaceId: dst })
          .where(
            and(
              eq(skillVersion.workspaceId, src),
              sql`${skillVersion.skillId} in (
                select id from ${skill} where teamId = ${t1} and workspaceId = ${dst}
              )`,
              claim.claimed,
            ),
          )
  // Webhooks of the moved projects: the pending deliveries close first
  // (the same terminal state the backlog cap writes), then the webhooks
  // die with their delivery history.
  const webhookDeliveryClose =
    plan.webhookIds.length === 0
      ? null
      : db
          .update(webhookDelivery)
          .set({
            lastError: "webhook_disabled",
            leaseUntil: null,
            status: "failed",
          })
          .where(
            and(
              eq(webhookDelivery.status, "pending"),
              sql`${webhookDelivery.webhookId} in (${idList(plan.webhookIds)})`,
              sql`(${webhookDelivery.leaseUntil} is null or ${webhookDelivery.leaseUntil} < ${now.getTime()})`,
              claim.claimed,
            ),
          )
  const webhookDelete =
    plan.webhookIds.length === 0
      ? null
      : db
          .delete(webhook)
          .where(
            and(
              eq(webhook.workspaceId, src),
              sql`${webhook.id} in (${idList(plan.webhookIds)})`,
              claim.claimed,
            ),
          )
  // Labels: created in the destination only when still absent, then the
  // moving issues' usage repoints at the destination's row by name (the
  // unique index guarantees exactly one).
  const labelStatements: AtomicStatement[] = []
  for (const row of plan.labelPlan) {
    if (!row.created) continue
    labelStatements.push(
      insertWhen(
        db,
        label,
        {
          archivedAt: null,
          color: row.color,
          createdAt: now,
          description: "",
          // The repoint below resolves by name, so the fresh id only needs
          // to be unique inside this attempt.
          id: generateId(),
          name: row.name,
          updatedAt: now,
          workspaceId: dst,
        },
        team,
        and(
          dstInTeam,
          claim.claimed,
          sql`not exists (
            select 1 from ${label} as l
            where l.workspaceId = ${dst} and lower(l.name) = lower(${row.name})
          )`,
        ) as SQL,
      ),
    )
  }
  for (const row of plan.labelPlan) {
    labelStatements.push(
      db
        .update(issueLabel)
        .set({
          labelId: sql`(
            select ${label.id} from ${label}
            where ${label.workspaceId} = ${dst}
              and lower(${label.name}) = lower(${row.name})
          )`,
        })
        .where(
          and(
            eq(issueLabel.labelId, row.srcLabelId),
            sql`${issueLabel.issueId} in (${movingIssues})`,
            claim.claimed,
          ),
        ),
    )
  }

  const teamMoveDst = claimEvent(
    db,
    {
      actor: dstActor,
      now,
      payload: {
        fromWorkspaceId: src,
        teamId: t1,
        teamKey: plan.teamKey,
        toWorkspaceId: dst,
      },
      target: { id: t1, type: "team" as ActivityTargetType },
      type: "team.workspace_moved",
    },
    team,
    cutWhere,
  )
  // One fan-out for the whole batch, in the destination, instead of one
  // per event: the same audience and the `issue_updates` preference, with
  // four statements instead of four per event. The predicate names this
  // attempt's own event ids, which only exist when the claim held, and it
  // also carries `claim.claimed`, so a lost claim leaves every statement
  // of the batch writing nothing. The team's departure and arrival events
  // are out of it: the helper's audience (issue, project lead, initiative
  // owner) has no team branch, so they only land in the activity feed and
  // never notify anyone.
  const fanOut = notificationFanOut(db, {
    actor: dstActor,
    events: sql`(
        ${fanOutEvent.id} in (${idList([
          ...renumberedEvents.map((row) => row.id),
          ...cutEvents.map((row) => row.id),
        ])})
      ) and ${claim.claimed}`,
    now,
  })

  const statements: AtomicStatement[] = []
  const push = (statement: AtomicStatement) => {
    statements.push(statement)
  }
  push(claim.insert)
  push(teamUpdate)
  const teamUpdateIndex = statements.length - 1
  push(teamIssueUpdate)
  // The source GitHub installation does not authorize links in the destination.
  push(
    db
      .delete(issueGithubPr)
      .where(
        and(
          eq(issueGithubPr.workspaceId, src),
          sql`${issueGithubPr.issueId} in (${movingIssues})`,
          claim.claimed,
        ),
      ),
  )
  if (sequenceBump) push(sequenceBump)
  for (const statement of renumberedUpdates) push(statement)
  for (const statement of renumberedAliases) push(statement)
  for (const row of renumberedEvents) push(row.insert)
  for (const row of cutEvents) push(row.insert)
  push(relationCut)
  push(relationMoveStmt)
  if (projectMoveStmt) push(projectMoveStmt)
  if (initiativeMoveStmt) push(initiativeMoveStmt)
  if (initiativeLinkCut) push(initiativeLinkCut)
  if (initiativeUpdateMove) push(initiativeUpdateMove)
  if (artifactUpdate) push(artifactUpdate)
  if (artifactVersionUpdate) push(artifactVersionUpdate)
  if (artifactLinkMove) push(artifactLinkMove)
  if (artifactLinkCut) push(artifactLinkCut)
  if (intakePromotionMove) push(intakePromotionMove)
  if (intakePromotionCut) push(intakePromotionCut)
  push(commentUpdate)
  push(activityUpdate)
  push(notificationUpdate)
  push(subscriptionMove)
  push(subscriptionCut)
  push(embeddingUpdate)
  push(collabUpdate)
  push(attachmentUpdate)
  push(aliasUpdate)
  for (const statement of labelStatements) push(statement)
  if (viewUpdate) push(viewUpdate)
  if (skillUpdate) push(skillUpdate)
  if (skillVersionUpdate) push(skillVersionUpdate)
  if (webhookDeliveryClose) push(webhookDeliveryClose)
  if (webhookDelete) push(webhookDelete)
  push(teamMoveDst.insert)
  for (const statement of fanOut.statements) push(statement)

  // The DDL wraps the write statements inside the same transaction: drop
  // the guard, create the scoped triggers, the writes, drop the scoped
  // triggers, re-create the guard from the `sqlite_master` text read above.
  const headItems: (AtomicStatement | DeferredSql)[] = [
    deferredSql(sql.raw("drop trigger activity_event_no_update")),
    deferredSql(teamTriggerSql),
  ]
  if (projectTriggerSql !== null) {
    headItems.push(deferredSql(projectTriggerSql))
  }
  const tailItems: (AtomicStatement | DeferredSql)[] = []
  if (projectTriggerSql !== null) {
    tailItems.push(deferredSql(sql.raw(`drop trigger ${projectTriggerName}`)))
  }
  tailItems.push(
    deferredSql(sql.raw(`drop trigger ${teamTriggerName}`)),
    deferredSql(sql.raw(guardSql)),
  )
  const written = await runAtomic(db, [
    ...headItems,
    ...statements,
    ...tailItems,
  ])
  // The claim is the first write statement; the team update is the second.
  // The DDL items ahead of them shift the results, so the index saved when
  // the statement was pushed is offset by the head's length. An empty
  // answer means the pre-state moved and the batch wrote nothing.
  const teamRows = written[headItems.length + teamUpdateIndex] as Array<{
    id: string
  }>
  if (teamRows.length === 0) return null
  return { counts: plan.counts }
}

/**
 * Redirect after the move (DJA-640, item 9): when a read by id fails in the
 * page's workspace, the route loader asks where the record lives now. The
 * search is restricted to the workspaces the user belongs to — a record the
 * user has no access to answers nothing, the same as the not-found error of
 * today. `null` keeps the caller's error.
 */
export async function locateRecordInOtherWorkspaces(
  db: AppDatabase,
  input: {
    currentWorkspaceId: string
    id: string
    recordType: "artifact" | "issue" | "project"
    userId: string
  },
): Promise<{ slug: string } | null> {
  const memberships = await db.query.workspaceMembership.findMany({
    columns: { workspaceId: true },
    where: eq(workspaceMembership.userId, input.userId),
  })
  const otherWorkspaces = memberships
    .map((row) => row.workspaceId)
    .filter((workspaceId) => workspaceId !== input.currentWorkspaceId)
  if (otherWorkspaces.length === 0) return null
  const found =
    input.recordType === "issue"
      ? await db.query.issue.findFirst({
          columns: { id: true, workspaceId: true },
          where: and(
            eq(issue.id, input.id),
            inArray(issue.workspaceId, otherWorkspaces),
          ),
        })
      : input.recordType === "project"
        ? await db.query.project.findFirst({
            columns: { id: true, workspaceId: true },
            where: and(
              eq(project.id, input.id),
              inArray(project.workspaceId, otherWorkspaces),
              isNull(project.deletedAt),
            ),
          })
        : await db.query.artifact.findFirst({
            columns: { id: true, workspaceId: true },
            where: and(
              eq(artifact.id, input.id),
              inArray(artifact.workspaceId, otherWorkspaces),
            ),
          })
  if (!found) return null
  const foundWorkspace = await db.query.workspace.findFirst({
    columns: { slug: true },
    where: eq(workspace.id, found.workspaceId),
  })
  if (!foundWorkspace?.slug) return null
  return { slug: foundWorkspace.slug }
}
