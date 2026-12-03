/**
 * DJA-640: moving a team to another workspace. The preview reads the whole
 * pre-state and hashes it; the mutation re-reads, refuses on any drift
 * (stale hash, taken key, key collision), and writes the move as one
 * all-or-nothing batch through scoped triggers for the composite foreign
 * keys (`cycle(teamId, workspaceId)`, `intake(teamId, workspaceId)`,
 * `milestone(projectId, workspaceId)`).
 */
import { and, eq, inArray, or, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentRun,
  artifact,
  artifactLink,
  artifactVersion,
  attachment,
  embedding,
  initiativeUpdate,
  intakePromotion,
  issue,
  issueGithubPr,
  issueKeyAlias,
  issueLabel,
  issueRelation,
  issueSubscription,
  label,
  notification,
  team,
  webhookDelivery,
  workspaceMembership,
} from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { ConflictError, ForbiddenError, NotFoundError } from "@/server/errors"
import { createLocalLibsqlDb } from "@/server/test/local-libsql-db"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { proposeDraft } from "./agent-draft"
import { listPendingAgentDraftRuns, startAgentRun } from "./agent-run"
import { createArtifact, getArtifact } from "./artifact"
import { createCycle } from "./cycle"
import { refreshWorkspaceEmbeddings, searchSemanticIssues } from "./embedding"
import { linkGithubPr, loadGithubPrLink } from "./github-pr"
import { createInitiative, linkInitiativeProject } from "./initiative"
import { createIntake } from "./intake"
import {
  addComment,
  createIssue,
  getIssue,
  listIssues,
  loadRelationsForIssue,
  resolveIssueIdByKey,
  searchIssues,
  setIssueMilestone,
} from "./issue"
import { createLabel } from "./label"
import { createMilestone } from "./milestone"
import { createProject, setIssueProject } from "./project"
import { postProjectUpdate } from "./project-update"
import { addIssueRelation } from "./relation"
import {
  locateRecordInOtherWorkspaces,
  moveTeamToWorkspace,
  previewTeamWorkspaceMove,
} from "./team-workspace-move"
import type { AppDatabase } from "./types"
import { createView } from "./view"
import { createWebhook } from "./webhook"
import { createTeam, createWorkspaceWithOwner } from "./workspace"
import { listWorkspaceActivity } from "./workspace-activity"

const searchEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

const webhookEnv = {
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test" as const,
}

type Corpus = {
  alpha: { id: string; key: string }
  assigned: { id: string; key: string }
  child: { id: string; key: string }
  extra: { id: string; key: string }
  db: ReturnType<typeof createMemoryDb>
  dstActor: WorkspaceActor
  initiativeM: { id: string }
  initiativeS: { id: string }
  labelA: { id: string }
  labelB: { id: string }
  milestone: { id: string }
  milestoneStay: { id: string }
  outsider: { actor: { userId: string }; userId: string }
  owner: Awaited<ReturnType<typeof seedOwner>>
  project: { id: string }
  project2: { id: string }
  projectStay: { id: string }
  target: { workspaceId: string }
  viewId: string
}

async function buildCorpus(
  db: AppDatabase = createMemoryDb(),
): Promise<Corpus> {
  const owner = await seedOwner(db)
  const target = await createWorkspaceWithOwner(db, {
    teamKey: "DST",
    teamName: "Destination",
    userId: owner.userId,
    workspaceName: "Destination Workspace",
  })
  const dstActor = { ...owner.actor, workspaceId: target.workspaceId }
  const second = await createTeam(db, {
    actor: owner.actor,
    key: "SEC",
    name: "Second",
  })
  const outsider = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const now = new Date("2026-10-31T12:00:00Z")

  const labelA = await createLabel(db, { actor: owner.actor, name: "infra" })
  const labelB = await createLabel(db, {
    actor: dstActor,
    name: "INFRA",
  })

  const alpha = (await createIssue(db, {
    actor: owner.actor,
    assigneeUserId: owner.userId,
    description: "Alpha build",
    labelIds: [labelA.id],
    teamId: owner.teamId,
    title: "Alpha",
  })) as unknown as Corpus["alpha"]
  const projectStay = (await createProject(db, {
    actor: owner.actor,
    name: "Other",
    primaryTeamId: second.id,
  })) as unknown as Corpus["projectStay"]
  const assigned = (await createIssue(db, {
    actor: owner.actor,
    assigneeUserId: outsider.userId,
    teamId: owner.teamId,
    title: "Assigned",
  })) as unknown as Corpus["assigned"]
  await setIssueProject(db, {
    actor: owner.actor,
    issueId: assigned.id,
    projectId: projectStay.id,
  })
  const child = (await createIssue(db, {
    actor: owner.actor,
    parentId: alpha.id,
    teamId: second.id,
    title: "Child",
  })) as unknown as Corpus["child"]
  const extra = (await createIssue(db, {
    actor: owner.actor,
    teamId: second.id,
    title: "Stays",
  })) as unknown as Corpus["extra"]

  const project = (await createProject(db, {
    actor: owner.actor,
    name: "Core",
    primaryTeamId: owner.teamId,
  })) as unknown as Corpus["project"]
  const project2 = (await createProject(db, {
    actor: owner.actor,
    name: "Second Core",
    primaryTeamId: owner.teamId,
  })) as unknown as Corpus["project"]
  const milestone = (await createMilestone(db, {
    actor: owner.actor,
    name: "M1",
    projectId: project.id,
  })) as unknown as Corpus["milestone"]
  const milestoneStay = (await createMilestone(db, {
    actor: owner.actor,
    name: "M2",
    projectId: projectStay.id,
  })) as unknown as Corpus["milestoneStay"]
  await setIssueMilestone(db, {
    actor: owner.actor,
    issueId: assigned.id,
    milestoneId: milestoneStay.id,
  })
  await postProjectUpdate(db, {
    actor: owner.actor,
    body: "Progress",
    health: "on_track",
    projectId: project.id,
  })
  const cycleRow = (await createCycle(db, {
    actor: owner.actor,
    name: "Cyc",
    teamId: owner.teamId,
  })) as unknown as { id: string }
  await setIssueCycleIfPossible(db, owner.actor, cycleRow.id, alpha.id)

  const intakeRow = (await createIntake(db, {
    actor: owner.actor,
    context: "Context",
    expectedOutcome: "Outcome",
    teamId: owner.teamId,
    title: "Intake one",
  })) as unknown as { id: string }
  const intakeCut = (await createIntake(db, {
    actor: owner.actor,
    context: "Context",
    expectedOutcome: "Outcome",
    teamId: owner.teamId,
    title: "Intake two",
  })) as unknown as { id: string }
  await db.insert(intakePromotion).values({
    createdAt: now,
    intakeId: intakeRow.id,
    targetId: alpha.id,
    targetType: "issue",
    workspaceId: owner.workspaceId,
  })
  await db.insert(intakePromotion).values({
    createdAt: now,
    intakeId: intakeCut.id,
    targetId: projectStay.id,
    targetType: "project",
    workspaceId: owner.workspaceId,
  })
  const initiativeM = (await createInitiative(db, {
    actor: owner.actor,
    name: "MoveMe",
  })) as unknown as { id: string }
  await linkInitiativeProject(db, {
    actor: owner.actor,
    initiativeId: initiativeM.id,
    projectId: project.id,
  })
  const initiativeS = (await createInitiative(db, {
    actor: owner.actor,
    name: "StayMe",
  })) as unknown as { id: string }
  // A project belongs to at most one initiative: the staying initiative
  // links the staying project plus a second moving one, so that link is
  // the cross-workspace pair the move cuts.
  await linkInitiativeProject(db, {
    actor: owner.actor,
    initiativeId: initiativeS.id,
    projectId: projectStay.id,
  })
  await linkInitiativeProject(db, {
    actor: owner.actor,
    initiativeId: initiativeS.id,
    projectId: project2.id,
  })
  const initiativeUpdateId = generateId()
  await db.insert(initiativeUpdate).values({
    authorUserId: owner.userId,
    body: "Initiative update",
    createdAt: now,
    health: "on_track",
    id: initiativeUpdateId,
    initiativeId: initiativeM.id,
    workspaceId: owner.workspaceId,
  })

  const docM = (await createArtifact(db, owner.actor, {
    kind: "doc",
    links: [
      { target: { id: alpha.id, type: "issue" } },
      { target: { type: "url", url: "https://example.com/docs" } },
    ],
    title: "DocMove",
  })) as unknown as { id: string }
  const docS = (await createArtifact(db, owner.actor, {
    kind: "doc",
    links: [{ target: { id: extra.id, type: "issue" } }],
    title: "DocStay",
  })) as unknown as { id: string }
  // The dangling document: its internal link points at nothing, so the
  // move cuts it and the document still goes.
  const docD = (await createArtifact(db, owner.actor, {
    kind: "doc",
    title: "DocDangling",
  })) as unknown as { id: string }
  await db.insert(artifactLink).values({
    artifactId: docD.id,
    createdAt: now,
    id: generateId(),
    targetId: generateId(),
    targetKey: "PLA-99",
    targetType: "issue",
    workspaceId: owner.workspaceId,
  })

  const hook = await createWebhook(db, {
    actor: owner.actor,
    env: webhookEnv,
    eventTypes: ["issue.commented"],
    projectId: project.id,
    url: "https://hooks.example.com/cinzel",
  })
  await addComment(db, {
    actor: owner.actor,
    body: "Move comment",
    issueId: alpha.id,
  })
  const eventRow = await db.query.activityEvent.findFirst({
    columns: { id: true },
    where: and(
      eq(activityEvent.workspaceId, owner.workspaceId),
      eq(activityEvent.type, "issue.commented"),
    ),
  })
  if (!eventRow) throw new Error("fixture: the comment event is missing")
  await db.insert(webhookDelivery).values({
    attempts: 0,
    createdAt: now,
    eventType: "issue.commented",
    eventId: eventRow.id,
    id: generateId(),
    nextAttemptAt: now,
    status: "pending",
    webhookId: hook.webhook.id,
    workspaceId: owner.workspaceId,
  })

  await db.insert(attachment).values({
    byteSize: 10,
    createdAt: now,
    createdByUserId: owner.userId,
    filename: "plan.txt",
    id: generateId(),
    mediaType: "text/plain",
    sha256: "0".repeat(64),
    status: "ready",
    targetId: alpha.id,
    targetType: "issue",
    updatedAt: now,
    workspaceId: owner.workspaceId,
  })

  const viewRow = (await createView(db, {
    actor: owner.actor,
    name: "View",
    query: {},
    teamId: owner.teamId,
    visibility: "team",
  })) as unknown as { id: string }
  await addIssueRelation(db, {
    actor: owner.actor,
    issueId: alpha.id,
    relatedIssueId: extra.id,
    type: "related",
  })
  await db.insert(issueSubscription).values({
    createdAt: now,
    issueId: alpha.id,
    state: "watching",
    updatedAt: now,
    userId: outsider.userId,
    workspaceId: owner.workspaceId,
  })

  void milestone
  void milestoneStay
  void docM
  void docS
  void docD
  void initiativeM
  void initiativeS
  void initiativeUpdateId
  return {
    alpha,
    assigned,
    child,
    extra,
    db,
    dstActor,
    initiativeM,
    initiativeS,
    labelA,
    labelB,
    milestone,
    milestoneStay,
    outsider,
    owner,
    project,
    project2,
    projectStay,
    target,
    viewId: viewRow.id,
  }
}

async function setIssueCycleIfPossible(
  db: Corpus["db"],
  actor: Corpus["owner"]["actor"],
  cycleId: string,
  issueId: string,
) {
  // Cycles belong to one team; the move cuts `cycleId`, so the fixture only
  // needs a live cycle row of the moving team, not a linked issue.
  await db.update(issue).set({ cycleId }).where(eq(issue.id, issueId))
  void actor
}

function previewInput(c: Corpus) {
  return {
    targetWorkspaceId: c.target.workspaceId,
    teamId: c.owner.teamId,
    userId: c.owner.userId,
  }
}

describe("team workspace move (DJA-640)", () => {
  test("previews the corpus: counts, cuts, labels, assignees, webhooks and a stable hash", async () => {
    const c = await buildCorpus()
    const preview = await previewTeamWorkspaceMove(c.db, previewInput(c))
    expect(preview.refusals).toEqual([])
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/)
    expect(preview.counts).toMatchObject({
      attachments: 1,
      comments: 1,
      cycles: 1,
      documents: 2,
      initiatives: 1,
      intakes: 2,
      issues: 2,
      labels: 1,
      milestones: 1,
      projectUpdates: 1,
      projects: 2,
      renumbered: 1,
      views: 1,
    })
    expect(preview.counts.activityEvents).toBeGreaterThan(0)
    expect(preview.counts.notifications).toBeGreaterThan(0)
    expect(preview.labels).toEqual([{ created: false, name: "infra" }])
    expect(preview.assignees).toEqual([
      { issueId: c.assigned.id, userId: c.outsider.userId },
    ])
    expect(preview.webhooks).toEqual([
      {
        projectId: c.project.id,
        url: "https://hooks.example.com/cinzel",
        webhookId: expect.any(String),
      },
    ])
    expect(preview.cuts).toEqual(
      expect.arrayContaining([
        {
          fromKey: "SEC-1",
          id: c.child.id,
          kind: "issue_renumbered",
          toKey: "PLA-3",
        },
        {
          id: c.alpha.id,
          kind: "relation_cut",
          relatedIssueId: c.extra.id,
          type: "related",
        },
        { id: c.assigned.id, kind: "project_cut", projectId: c.projectStay.id },
        // The explicit watch, and the auto-watch the assignment wrote.
        { id: c.alpha.id, kind: "subscription_cut", userId: c.outsider.userId },
        {
          id: c.assigned.id,
          kind: "subscription_cut",
          userId: c.outsider.userId,
        },
        {
          initiativeId: expect.any(String),
          kind: "initiative_link_cut",
          projectId: c.project2.id,
        },
        {
          intakeId: expect.any(String),
          kind: "promotion_cut",
          targetId: c.projectStay.id,
          targetType: "project",
        },
        {
          artifactId: expect.any(String),
          kind: "artifact_link_cut",
          targetId: expect.any(String),
          targetType: "issue",
        },
      ]),
    )
    expect(preview.cutsTotal).toBe(8)

    // A stable pre-state answers the same hash; a drift changes it.
    const again = await previewTeamWorkspaceMove(c.db, previewInput(c))
    expect(again.previewHash).toBe(preview.previewHash)
    await createIssue(c.db, {
      actor: c.owner.actor,
      teamId: c.owner.teamId,
      title: "Drift",
    })
    const drifted = await previewTeamWorkspaceMove(c.db, previewInput(c))
    expect(drifted.previewHash).not.toBe(preview.previewHash)
  })

  test("moves the whole corpus atomically and the result mirrors the preview", async () => {
    const c = await buildCorpus()
    const preview = await previewTeamWorkspaceMove(c.db, previewInput(c))
    const result = await moveTeamToWorkspace(c.db, {
      expectedPreviewHash: preview.previewHash,
      now: new Date("2026-10-31T12:00:00Z"),
      targetWorkspaceId: c.target.workspaceId,
      teamId: c.owner.teamId,
      userId: c.owner.userId,
    })
    expect(result).toMatchObject({
      targetWorkspaceSlug: "destination-workspace",
      teamId: c.owner.teamId,
      teamKey: "PLA",
    })
    expect(result.counts).toEqual(preview.counts)
    const { db, owner, target } = c

    const teamRow = await db.query.team.findFirst({
      where: eq(team.id, owner.teamId),
    })
    expect(teamRow?.workspaceId).toBe(target.workspaceId)

    const byId = async (id: string) =>
      (await db.query.issue.findFirst({ where: eq(issue.id, id) }))?.workspaceId
    expect(await byId(c.alpha.id)).toBe(target.workspaceId)
    expect(await byId(c.assigned.id)).toBe(target.workspaceId)
    expect(await byId(c.child.id)).toBe(target.workspaceId)
    expect(await byId(c.extra.id)).toBe(owner.workspaceId)

    // The renumbered descendant: the destination team's next number and the
    // old key as a destination alias.
    const childRow = await db.query.issue.findFirst({
      where: eq(issue.id, c.child.id),
    })
    expect(childRow).toMatchObject({
      key: "PLA-3",
      number: 3,
      teamId: owner.teamId,
      workspaceId: target.workspaceId,
    })
    expect(
      await db.query.issueKeyAlias.findFirst({
        where: eq(issueKeyAlias.issueId, c.child.id),
      }),
    ).toMatchObject({ key: "SEC-1", workspaceId: target.workspaceId })

    // The cuts: project, milestone and assignee cleared on the moving side.
    const assignedRow = await db.query.issue.findFirst({
      where: eq(issue.id, c.assigned.id),
    })
    expect(assignedRow?.assigneeUserId).toBeNull()
    expect(assignedRow?.projectId).toBeNull()
    expect(assignedRow?.milestoneId).toBeNull()
    // The assignee the destination can see keeps the issue.
    expect(
      (await db.query.issue.findFirst({ where: eq(issue.id, c.alpha.id) }))
        ?.assigneeUserId,
    ).toBe(owner.userId)

    // Composite foreign keys: the children followed their parent through the
    // scoped triggers.
    expect(
      (await db.query.cycle.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    expect(
      (await db.query.intake.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(2)
    expect(
      (await db.query.milestone.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    expect(
      (await db.query.projectUpdate.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    expect(
      (await db.query.project.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(2)

    // Initiatives: the fully-linked one moves, the mixed one stays and its
    // link to the moved project is cut.
    expect(
      (await db.query.initiative.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    const links = await db.query.initiativeProject.findMany({})
    expect(
      links.some(
        (row) =>
          row.initiativeId === c.initiativeM.id &&
          row.projectId === c.project.id,
      ),
    ).toBe(true)
    expect(
      links.some(
        (row) =>
          row.initiativeId === c.initiativeS.id &&
          row.projectId === c.projectStay.id,
      ),
    ).toBe(true)
    expect(
      links.some(
        (row) =>
          row.initiativeId === c.initiativeS.id &&
          row.projectId === c.project2.id,
      ),
    ).toBe(false)
    expect(
      (await db.query.initiativeUpdate.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)

    // Promotions: the issue target moves, the staying project target is cut.
    expect(
      (await db.query.intakePromotion.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    expect(
      await db.query.intakePromotion.findMany({
        where: eq(intakePromotion.targetId, c.projectStay.id),
      }),
    ).toEqual([])

    // Documents: the moving-links one and the dangling one move (dangling
    // link cut), the mixed one stays.
    expect(
      (await db.query.artifact.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(2)
    const docLinks = await db.query.artifactLink.findMany({})
    expect(
      docLinks.filter((row) => row.workspaceId === target.workspaceId),
    ).toHaveLength(2)
    expect(
      docLinks.filter((row) => row.workspaceId === owner.workspaceId),
    ).toHaveLength(1)
    expect(
      (await db.query.artifactVersion.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(2)

    // Labels paired by name: the destination's `INFRA` row is reused, no new
    // label created, and the usage repointed.
    const dstLabels = await db.query.label.findMany({
      where: eq(label.workspaceId, target.workspaceId),
    })
    expect(dstLabels.map((row) => row.name)).toEqual(["INFRA"])
    expect(
      (
        await db.query.issueLabel.findFirst({
          where: eq(issueLabel.issueId, c.alpha.id),
        })
      )?.labelId,
    ).toBe(c.labelB.id)

    // The relation with a staying endpoint is cut. The outsider's watches
    // (the explicit one and the auto-watch of the assignment) are cut; the
    // owner's auto-watch on `alpha` moves with the issue: the owner is a
    // member of the destination.
    expect(await db.query.issueRelation.findMany({})).toEqual([])
    const subsLeft = await db.query.issueSubscription.findMany({})
    expect(subsLeft).toHaveLength(1)
    expect(subsLeft[0]?.issueId).toBe(c.alpha.id)
    expect(subsLeft[0]?.userId).toBe(owner.userId)
    expect(subsLeft[0]?.workspaceId).toBe(c.target.workspaceId)

    // The webhook dies with its delivery history.
    expect(await db.query.webhook.findMany({})).toEqual([])
    expect(await db.query.webhookDelivery.findMany({})).toEqual([])

    // The trail and the corpus records follow to the destination.
    expect(
      (await db.query.comment.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    expect(
      (await db.query.attachment.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)
    expect(
      (await db.query.view.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ),
    ).toHaveLength(1)

    // One `team.workspace_moved` per side: the source keeps the departure
    // (source actor), the destination records the arrival (destination
    // actor). Nothing else of the corpus stays in the source.
    const srcMoved = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "team.workspace_moved"),
      ),
    })
    expect(srcMoved).toHaveLength(1)
    expect(srcMoved[0].targetId).toBe(owner.teamId)
    expect(
      (await db.query.notification.findMany({})).filter(
        (row) => row.workspaceId === target.workspaceId,
      ).length,
    ).toBeGreaterThan(0)
    const dstEvents = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, target.workspaceId),
        eq(activityEvent.targetType, "team"),
      ),
    })
    expect(
      dstEvents.filter((row) => row.type === "team.workspace_moved").length,
    ).toBe(1)
    // The source feed keeps nothing of the moved corpus but the departure:
    // issue and project subjects are all gone from the source.
    const straySrc = await db
      .select({ n: sql`count(*)` })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.workspaceId, owner.workspaceId),
          or(
            and(
              eq(activityEvent.targetType, "issue"),
              inArray(activityEvent.issueId, [
                c.alpha.id,
                c.assigned.id,
                c.child.id,
              ]),
            ),
            and(
              eq(activityEvent.targetType, "project"),
              inArray(activityEvent.targetId, [c.project.id, c.project2.id]),
            ),
            and(
              eq(activityEvent.targetType, "milestone"),
              eq(activityEvent.targetId, c.milestone.id),
            ),
          ),
        ),
      )
    expect(straySrc[0]?.n).toBe(0)
  })

  test("answers the refusals without writing: same workspace, foreign key, key collision, non-owner", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    const previewSame = await previewTeamWorkspaceMove(c.db, {
      targetWorkspaceId: owner.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    // Same workspace: the primary refusal is `sameWorkspace`; the key and
    // collision checks also see the team's own rows, so they join in.
    expect(previewSame.refusals).toContain("errors.team.sameWorkspace")

    // Same workspace as the team's own.
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: previewSame.previewHash,
        targetWorkspaceId: owner.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.team.sameWorkspace",
    })

    // A team that already holds the key in the destination.
    const taken = await createTeam(db, {
      actor: c.dstActor,
      key: "PLA",
      name: "Takes the key",
    })
    const previewTaken = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: taken.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    expect(previewTaken.refusals).toContain("errors.team.keyTaken")
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: previewTaken.previewHash,
        targetWorkspaceId: taken.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.team.keyTaken",
    })

    // An issue key the destination already owns for the moving team's
    // key, with no team-key refusal: a second destination workspace whose
    // team does not hold `PLA`, plus a legacy row that keeps the key.
    const collisionTarget = await createWorkspaceWithOwner(db, {
      teamKey: "CT",
      teamName: "Collision",
      userId: owner.userId,
      workspaceName: "Collision Workspace",
    })
    const collisionDstActor = {
      ...owner.actor,
      workspaceId: collisionTarget.workspaceId,
    }
    const collisionTeam = await createTeam(db, {
      actor: collisionDstActor,
      key: "ZZZ",
      name: "Collision Team",
    })
    const legacyKeyAt = new Date("2026-10-31T12:00:00Z")
    await db.insert(issue).values({
      createdAt: legacyKeyAt,
      description: "",
      id: generateId(),
      key: "PLA-1",
      number: 1,
      teamId: collisionTeam.id,
      title: "Collision",
      updatedAt: legacyKeyAt,
      workspaceId: collisionTarget.workspaceId,
    })
    const previewCollision = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: collisionTarget.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    expect(previewCollision.refusals).toEqual(["errors.team.issueKeyCollision"])
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: previewCollision.previewHash,
        targetWorkspaceId: collisionTarget.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.team.issueKeyCollision",
    })

    // A non-owner of the source answers forbidden: the user is a plain
    // member of the source and a full owner of a fresh destination, so
    // the refusal is the role, not a missing workspace or a taken key.
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const memberDst = await createWorkspaceWithOwner(db, {
      teamKey: "NOO",
      teamName: "No Owner Destination",
      userId: member.userId,
      workspaceName: "No Owner Destination",
    })
    const previewMember = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: memberDst.workspaceId,
      teamId: owner.teamId,
      userId: member.userId,
    })
    expect(previewMember.refusals).toEqual(["errors.workspace.forbidden"])
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: previewMember.previewHash,
        targetWorkspaceId: memberDst.workspaceId,
        teamId: owner.teamId,
        userId: member.userId,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      key: "errors.workspace.forbidden",
    })

    // Nothing moved: the team and its corpus are still in the source.
    expect(
      (await db.query.team.findFirst({ where: eq(team.id, owner.teamId) }))
        ?.workspaceId,
    ).toBe(owner.workspaceId)
    expect(
      (await db.query.issue.findFirst({ where: eq(issue.id, c.alpha.id) }))
        ?.workspaceId,
    ).toBe(owner.workspaceId)
  })

  test("answers a foreign workspace and a missing one identically", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    // The actor is the owner of the source, so the gate under test is the
    // destination one: a workspace the actor does not belong to (seeded by
    // another owner, whose team takes the source key, so a preview that
    // queried the destination would add `keyTaken`) and a missing
    // destination id both refuse as invalid with an identical preview in
    // every field.
    const stranger = await seedOutsider(db)
    const foreign = await createWorkspaceWithOwner(db, {
      teamKey: "PLA",
      teamName: "Third",
      userId: stranger.userId,
      workspaceName: "Third",
    })
    const previewForeign = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: foreign.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    const previewMissing = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: generateId(),
      teamId: owner.teamId,
      userId: owner.userId,
    })
    expect(previewForeign).toEqual(previewMissing)
    expect(previewMissing.refusals).toEqual(["errors.workspace.invalid"])
  })

  test("a team of a workspace the actor is not a member of answers exactly like a missing team", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    // The attacker owns their own workspace (the destination) and is not a
    // member of the source. The corpus has a webhook and labels, so the
    // preview below can only stay identical to a missing team id if no
    // corpus is read for them.
    const attacker = await seedOutsider(db)
    const attackerDst = await createWorkspaceWithOwner(db, {
      teamKey: "ATT",
      teamName: "Attacker",
      userId: attacker.userId,
      workspaceName: "Attacker Workspace",
    })
    const previewForeign = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: attackerDst.workspaceId,
      teamId: owner.teamId,
      userId: attacker.userId,
    })
    const previewMissing = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: attackerDst.workspaceId,
      teamId: generateId(),
      userId: attacker.userId,
    })
    expect(previewForeign).toEqual(previewMissing)
    expect(previewForeign.refusals).toEqual(["errors.team.notFound"])
    expect(previewForeign.previewHash).toBe("")
    // The move answers the same code and key in both cases, without
    // writing.
    const before = {
      events: await db.select().from(activityEvent),
      issues: await db.select().from(issue),
    }
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: previewForeign.previewHash,
        targetWorkspaceId: attackerDst.workspaceId,
        teamId: owner.teamId,
        userId: attacker.userId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", key: "errors.team.notFound" })
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: previewMissing.previewHash,
        targetWorkspaceId: attackerDst.workspaceId,
        teamId: generateId(),
        userId: attacker.userId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", key: "errors.team.notFound" })
    expect(await db.select().from(activityEvent)).toEqual(before.events)
    expect(await db.select().from(issue)).toEqual(before.issues)
    expect(
      (await db.query.team.findFirst({ where: eq(team.id, owner.teamId) }))
        ?.workspaceId,
    ).toBe(owner.workspaceId)
  })

  test("only an owner of both sides sees the preview", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    // A non-owner of either side gets the neutral forbidden preview: no
    // counts, labels, webhook urls, keys or hash of the corpus. The corpus
    // has a webhook and labels, so a preview that built the plan could not
    // match it.
    const neutral = {
      assignees: [],
      assigneesTotal: 0,
      counts: {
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
      },
      cuts: [],
      cutsTotal: 0,
      labels: [],
      labelsTotal: 0,
      previewHash: "",
      refusals: ["errors.workspace.forbidden"],
      webhooks: [],
      webhooksTotal: 0,
    }
    // A plain member of the source, owner of a fresh destination.
    const memberSrc = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const memberDst = await createWorkspaceWithOwner(db, {
      teamKey: "MBR",
      teamName: "Member Destination",
      userId: memberSrc.userId,
      workspaceName: "Member Destination",
    })
    expect(
      await previewTeamWorkspaceMove(db, {
        targetWorkspaceId: memberDst.workspaceId,
        teamId: owner.teamId,
        userId: memberSrc.userId,
      }),
    ).toEqual(neutral)
    // An admin of the source, owner of a fresh destination.
    const adminSrc = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const adminDst = await createWorkspaceWithOwner(db, {
      teamKey: "ADM",
      teamName: "Admin Destination",
      userId: adminSrc.userId,
      workspaceName: "Admin Destination",
    })
    expect(
      await previewTeamWorkspaceMove(db, {
        targetWorkspaceId: adminDst.workspaceId,
        teamId: owner.teamId,
        userId: adminSrc.userId,
      }),
    ).toEqual(neutral)
    // The owner of the source, a plain member of the destination.
    const stranger = await seedOutsider(db)
    const memberOfDst = await createWorkspaceWithOwner(db, {
      teamKey: "MEM",
      teamName: "Member Side",
      userId: stranger.userId,
      workspaceName: "Member Side",
    })
    await db.insert(workspaceMembership).values({
      createdAt: new Date(),
      email: owner.actor.email,
      id: generateId(),
      role: "member",
      updatedAt: new Date(),
      userId: owner.userId,
      workspaceId: memberOfDst.workspaceId,
    })
    expect(
      await previewTeamWorkspaceMove(db, {
        targetWorkspaceId: memberOfDst.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      }),
    ).toEqual(neutral)
  })

  test("refuses a stale expectedPreviewHash with CONFLICT and writes nothing", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    const before = {
      events: await db.select().from(activityEvent),
      issues: await db.select().from(issue),
    }
    await expect(
      moveTeamToWorkspace(db, {
        expectedPreviewHash: "0".repeat(64),
        targetWorkspaceId: c.target.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    expect(await db.select().from(activityEvent)).toEqual(before.events)
    expect(await db.select().from(issue)).toEqual(before.issues)
    expect(
      (await db.query.team.findFirst({ where: eq(team.id, owner.teamId) }))
        ?.workspaceId,
    ).toBe(owner.workspaceId)
  })

  test("a race between the preview and the batch answers CONFLICT and writes nothing", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    const preview = await previewTeamWorkspaceMove(db, previewInput(c))
    // A competing real move of the same team breaks the claim between the
    // read and the batch.
    const raced = beforeFirstBatch(db, async () => {
      const rival = await createWorkspaceWithOwner(db, {
        teamKey: "RIV",
        teamName: "Rival",
        userId: owner.userId,
        workspaceName: "Rival",
      })
      const rivalPreview = await previewTeamWorkspaceMove(db, {
        targetWorkspaceId: rival.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      })
      await moveTeamToWorkspace(db, {
        expectedPreviewHash: rivalPreview.previewHash,
        targetWorkspaceId: rival.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      })
    })
    await expect(
      moveTeamToWorkspace(raced, {
        expectedPreviewHash: preview.previewHash,
        targetWorkspaceId: c.target.workspaceId,
        teamId: owner.teamId,
        userId: owner.userId,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    // The rival move won: the team is not in the previewed destination, and
    // the lost batch wrote nothing there (no move event, no issue row).
    const teamRow = await db.query.team.findFirst({
      where: eq(team.id, owner.teamId),
    })
    expect(teamRow?.workspaceId).not.toBe(c.target.workspaceId)
    expect(
      await db
        .select({ n: sql`count(*)` })
        .from(activityEvent)
        .where(
          and(
            eq(activityEvent.workspaceId, c.target.workspaceId),
            eq(activityEvent.type, "team.workspace_moved"),
          ),
        ),
    ).toEqual([{ n: 0 }])
    expect(
      await db
        .select({ n: sql`count(*)` })
        .from(issue)
        .where(eq(issue.workspaceId, c.target.workspaceId)),
    ).toEqual([{ n: 0 }])
  })

  test("moving a team clears only its workspace-specific GitHub PR links", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    const srcGrant = { installationId: "100", repositoryId: "101" }
    const dstGrant = { installationId: "200", repositoryId: "201" }
    const identity = {
      targetWorkspaceId: c.target.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    }
    const issueIds = [c.alpha.id, c.child.id, c.extra.id]
    for (const issueId of issueIds) {
      await linkGithubPr(db, {
        actor: owner.actor,
        issueId,
        readGrant: async () => srcGrant,
        url: "https://github.com/source/private/pull/1",
        verify: async () => ({
          prNumber: 1,
          repositoryId: srcGrant.repositoryId,
        }),
      })
    }
    const preview = await previewTeamWorkspaceMove(db, previewInput(c))
    await moveTeamToWorkspace(db, {
      ...identity,
      expectedPreviewHash: preview.previewHash,
    })

    const retained = await db
      .select({
        issueId: issueGithubPr.issueId,
        workspaceId: issueGithubPr.workspaceId,
      })
      .from(issueGithubPr)
    expect(retained).toEqual([
      { issueId: c.extra.id, workspaceId: owner.workspaceId },
    ])
    for (const issueId of [c.alpha.id, c.child.id]) {
      await expect(
        loadGithubPrLink(db, {
          actor: c.dstActor,
          issueId,
          readGrant: async () => dstGrant,
        }),
      ).resolves.toBeNull()
      await expect(
        linkGithubPr(db, {
          actor: c.dstActor,
          issueId,
          readGrant: async () => dstGrant,
          url: "https://github.com/destination/project/pull/2",
          verify: async () => ({
            prNumber: 2,
            repositoryId: dstGrant.repositoryId,
          }),
        }),
      ).resolves.toMatchObject({
        canonicalUrl: "https://github.com/destination/project/pull/2",
        quality: "awaiting",
      })
    }
  })

  test("the old key resolves in the destination and not in the source", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    const preview = await previewTeamWorkspaceMove(db, previewInput(c))
    await moveTeamToWorkspace(db, {
      expectedPreviewHash: preview.previewHash,
      targetWorkspaceId: c.target.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    const byOld = await resolveIssueIdByKey(db, c.dstActor, "SEC-1")
    expect(byOld).toBe(c.child.id)
    const byNew = await resolveIssueIdByKey(db, c.dstActor, "PLA-3")
    expect(byNew).toBe(c.child.id)
    await expect(
      resolveIssueIdByKey(db, owner.actor, "SEC-1"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      resolveIssueIdByKey(db, owner.actor, "PLA-1"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    const loaded = await getIssue(db, {
      actor: c.dstActor,
      issueId: c.child.id,
    })
    expect(loaded.key).toBe("PLA-3")
    expect(loaded.teamKey).toBe("PLA")
  })

  test("nothing of the team is visible in the source after the move", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    await refreshWorkspaceEmbeddings(db, searchEnv, owner.actor, { limit: 64 })
    const preview = await previewTeamWorkspaceMove(db, previewInput(c))
    await moveTeamToWorkspace(db, {
      expectedPreviewHash: preview.previewHash,
      targetWorkspaceId: c.target.workspaceId,
      teamId: c.owner.teamId,
      userId: owner.userId,
    })

    // List and keyword search in the old workspace: nothing of the corpus.
    const listed = await listIssues(db, owner.actor)
    expect(
      listed.filter(
        (row) =>
          row.id === c.alpha.id ||
          row.id === c.assigned.id ||
          row.id === c.child.id,
      ),
    ).toEqual([])
    expect(await searchIssues(db, searchEnv, owner.actor, "Alpha")).toEqual([])
    expect(
      (await searchIssues(db, searchEnv, c.dstActor, "Alpha")).map(
        (row) => row.id,
      ),
    ).toContain(c.alpha.id)

    // Semantic search: the embeddings moved with the corpus. The query
    // shares its words with the issue's text so the fake provider's
    // cosine clears the search floor.
    expect(
      await searchSemanticIssues(db, searchEnv, owner.actor, "Alpha build"),
    ).toEqual([])
    expect(
      await searchSemanticIssues(db, searchEnv, c.dstActor, "Alpha build"),
    ).toHaveLength(1)

    // Item 10: an embedding whose workspaceId disagrees with its record's
    // never reaches a semantic read, on either side of the move. The move
    // left the corpus consistent, so the disagreement is written by hand.
    await db
      .update(embedding)
      .set({ workspaceId: owner.workspaceId })
      .where(eq(embedding.targetId, c.alpha.id))
    expect(
      await searchSemanticIssues(db, searchEnv, c.dstActor, "Alpha build"),
    ).toEqual([])
    expect(
      await searchSemanticIssues(db, searchEnv, owner.actor, "Alpha build"),
    ).toEqual([])

    // Live feed and notifications of the old workspace: only the departure
    // event (and its own fan-out) may mention the moved team.
    const feed = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.targetType, "issue"),
        inArray(activityEvent.issueId, [c.alpha.id, c.assigned.id, c.child.id]),
      ),
    })
    expect(feed).toEqual([])
    const projectFeed = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        inArray(activityEvent.targetId, [c.project.id, c.project2.id]),
      ),
    })
    expect(projectFeed).toEqual([])
    const teamFeed = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.targetType, "team"),
        eq(activityEvent.targetId, c.owner.teamId),
      ),
    })
    expect(teamFeed).toHaveLength(1)
    expect(teamFeed[0].type).toBe("team.workspace_moved")
    const strayedNotifications = await db
      .select({ n: sql`count(*)` })
      .from(notification)
      .where(
        and(
          eq(notification.workspaceId, owner.workspaceId),
          sql`not exists (
            select 1 from ${activityEvent} as e
            where e.id = ${notification.activityEventId}
              and e.workspaceId = ${owner.workspaceId}
          )`,
        ),
      )
    expect(strayedNotifications[0]?.n).toBe(0)
  })

  test("locates a moved record only in the user's other workspaces", async () => {
    const c = await buildCorpus()
    const { db, owner } = c
    const preview = await previewTeamWorkspaceMove(db, previewInput(c))
    await moveTeamToWorkspace(db, {
      expectedPreviewHash: preview.previewHash,
      targetWorkspaceId: c.target.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })

    // A member of both workspaces: the old read finds the new home.
    const located = await locateRecordInOtherWorkspaces(db, {
      currentWorkspaceId: owner.workspaceId,
      id: c.alpha.id,
      recordType: "issue",
      userId: owner.userId,
    })
    expect(located).toEqual({ slug: "destination-workspace" })
    const locatedProject = await locateRecordInOtherWorkspaces(db, {
      currentWorkspaceId: owner.workspaceId,
      id: c.project.id,
      recordType: "project",
      userId: owner.userId,
    })
    expect(locatedProject).toEqual({ slug: "destination-workspace" })
    // A record that never moved answers nothing.
    expect(
      await locateRecordInOtherWorkspaces(db, {
        currentWorkspaceId: owner.workspaceId,
        id: c.extra.id,
        recordType: "issue",
        userId: owner.userId,
      }),
    ).toBeNull()
    // A user without any other workspace answers nothing: the not-found of
    // today stands.
    const alone = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    expect(
      await locateRecordInOtherWorkspaces(db, {
        currentWorkspaceId: owner.workspaceId,
        id: c.alpha.id,
        recordType: "issue",
        userId: alone.userId,
      }),
    ).toBeNull()
    // The moved team is not in the source list anymore, so the loader's
    // not-found path is what the user sees first.
    const listed = await listIssues(db, owner.actor)
    expect(listed.map((row) => row.id)).not.toContain(c.alpha.id)
  })

  test("answers NOT_FOUND for a missing team without writing", async () => {
    const c = await buildCorpus()
    await expect(
      previewTeamWorkspaceMove(c.db, {
        targetWorkspaceId: c.target.workspaceId,
        teamId: generateId(),
        userId: c.owner.userId,
      }),
    ).resolves.toMatchObject({ refusals: ["errors.team.notFound"] })
    await expect(
      moveTeamToWorkspace(c.db, {
        expectedPreviewHash: "x",
        targetWorkspaceId: c.target.workspaceId,
        teamId: generateId(),
        userId: c.owner.userId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  const drivers = ["sqlite", "libsql"] as const

  /** The two drivers the move can run on: in-memory sync, libsql on file. */
  async function makeMoveDb(driver: (typeof drivers)[number]) {
    if (driver === "sqlite") {
      return { close: () => undefined, db: createMemoryDb() }
    }
    return createLocalLibsqlDb()
  }

  /** The exact DDL the append-only guard carries in `sqlite_master`. */
  async function guardTriggerSql(db: AppDatabase) {
    const rows = await db.all<{ sql: string }>(
      sql`select sql from sqlite_master
        where type = 'trigger' and name = 'activity_event_no_update'`,
    )
    return rows[0]?.sql
  }

  /** Every `message` in the `cause` chain: drivers wrap the driver error. */
  function errorChainMessage(error: unknown): string {
    let message = ""
    let cause: unknown = error
    while (cause instanceof Error) {
      message += `${cause.message}\n`
      cause = cause.cause
    }
    return message
  }

  test.each(drivers)(
    "moves the corpus and leaves the activity guard as it was (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const before = await guardTriggerSql(db)
        expect(before).toBeDefined()
        const c = await buildCorpus(db)
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          now: new Date("2026-10-31T12:00:00Z"),
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        // The guard the batch re-created is byte-identical to the one it
        // dropped, and no scoped trigger of the move is left behind.
        expect(await guardTriggerSql(db)).toBe(before)
        expect(
          (
            await db.all<{ n: number }>(
              sql`select count(*) as n from sqlite_master
                where type = 'trigger' and name like 'zcmv_%'`,
            )
          )[0]?.n,
        ).toBe(0)
        // The guard still fires on a row the move rewrote.
        const movedEvent = await db.query.activityEvent.findFirst({
          where: and(
            eq(activityEvent.workspaceId, c.target.workspaceId),
            eq(activityEvent.type, "issue.commented"),
          ),
        })
        if (!movedEvent) throw new Error("corpus comment event missing")
        let guardError: unknown
        try {
          await db.run(
            sql`update activity_event
              set workspaceId = ${c.owner.workspaceId}
              where id = ${movedEvent.id}`,
          )
        } catch (error) {
          guardError = error
        }
        expect(errorChainMessage(guardError)).toContain(
          "activity_event is append-only",
        )
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "a batch that fails after dropping the guard leaves the guard, no scoped trigger and no row moved (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const before = await guardTriggerSql(db)
        const c = await buildCorpus(db)
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        const sourceEvents = (
          await db.query.activityEvent.findMany({
            where: eq(activityEvent.workspaceId, c.owner.workspaceId),
          })
        ).length
        // The first `update issue` of the batch (the corpus repoint) runs
        // after the guard's drop, so the injected abort lands inside the
        // transaction and has to roll the DDL back with the rest.
        await db.run(
          sql.raw(
            `create trigger cin99_inject_failure before update on issue
              for each row when old.workspaceId = '${c.owner.workspaceId}'
              begin select raise(abort, 'injected'); end`,
          ),
        )
        let moveError: unknown
        try {
          await moveTeamToWorkspace(db, {
            expectedPreviewHash: preview.previewHash,
            now: new Date("2026-10-31T12:00:00Z"),
            targetWorkspaceId: c.target.workspaceId,
            teamId: c.owner.teamId,
            userId: c.owner.userId,
          })
        } catch (error) {
          moveError = error
        }
        await db.run(sql.raw("drop trigger cin99_inject_failure"))
        expect(errorChainMessage(moveError)).toContain("injected")
        // The schema is exactly as it was before the attempt.
        expect(await guardTriggerSql(db)).toBe(before)
        expect(
          (
            await db.all<{ n: number }>(
              sql`select count(*) as n from sqlite_master
                where type = 'trigger' and name like 'zcmv_%'`,
            )
          )[0]?.n,
        ).toBe(0)
        // Nothing of the corpus moved: team, issues and the activity trail
        // keep the source workspace's state, and no departure event exists.
        const teamRow = await db.query.team.findFirst({
          where: eq(team.id, c.owner.teamId),
        })
        expect(teamRow?.workspaceId).toBe(c.owner.workspaceId)
        for (const id of [c.alpha.id, c.assigned.id, c.child.id]) {
          expect(
            (await db.query.issue.findFirst({ where: eq(issue.id, id) }))
              ?.workspaceId,
          ).toBe(c.owner.workspaceId)
        }
        expect(
          (
            await db.query.activityEvent.findMany({
              where: eq(activityEvent.workspaceId, c.owner.workspaceId),
            })
          ).length,
        ).toBe(sourceEvents)
        expect(
          await db.query.activityEvent.findFirst({
            where: eq(activityEvent.type, "team.workspace_moved"),
          }),
        ).toBeUndefined()
      } finally {
        close()
      }
    },
  )

  /**
   * Every row of every user table by rowid: the whole pre-state a refused
   * or failed move must leave untouched. `sqlite_master` (the trigger DDL)
   * is compared separately, so it stays out here.
   */
  async function dbSnapshot(db: AppDatabase) {
    const tables = (
      await db.all<{ name: string }>(
        sql`select name from sqlite_master
          where type = 'table'
            and name <> '__migrations'
            and name not like 'sqlite_%'
          order by name`,
      )
    ).map((row) => row.name)
    const out: Record<string, unknown[]> = {}
    for (const name of tables) {
      out[name] = await db.all(
        sql`select * from ${sql.raw(name)} order by rowid`,
      )
    }
    return out
  }

  /** The first chunk of a drizzle `sql` template: how to spot the `begin`. */
  function isBeginRun(arg: unknown): boolean {
    const chunks = (arg as { queryChunks?: unknown[] } | null)?.queryChunks
    return JSON.stringify(chunks?.[0]) === JSON.stringify({ value: ["begin"] })
  }

  /**
   * A `db` that runs `interleave` exactly once before the move's first
   * atomic batch and counts how many batches the move starts: sqlite
   * counts the sync fallback's `begin` runs, libsql counts the `batch`
   * calls. The interleave itself writes through the original `db`.
   */
  function raceDb(
    driver: (typeof drivers)[number],
    db: AppDatabase,
    interleave: () => Promise<void>,
  ): { attempts: { n: number }; db: AppDatabase } {
    const attempts = { n: 0 }
    let interleaved = false
    const arm = async () => {
      if (!interleaved) {
        interleaved = true
        await interleave()
      }
    }
    if (driver === "sqlite") {
      const target = db as unknown as {
        run: (arg: unknown) => Promise<unknown>
      }
      return {
        attempts,
        db: new Proxy(db, {
          get(t, prop) {
            if (prop === "run") {
              return async (arg: unknown) => {
                await arm()
                if (isBeginRun(arg)) attempts.n += 1
                return target.run(arg)
              }
            }
            const value = Reflect.get(t, prop)
            return typeof value === "function" ? value.bind(t) : value
          },
        }) as AppDatabase,
      }
    }
    const target = db as unknown as {
      batch: (items: readonly unknown[]) => Promise<unknown[]>
    }
    return {
      attempts,
      db: new Proxy(db, {
        get(t, prop) {
          if (prop === "batch") {
            return async (items: readonly unknown[]) => {
              await arm()
              attempts.n += 1
              return target.batch(items)
            }
          }
          const value = Reflect.get(t, prop)
          return typeof value === "function" ? value.bind(t) : value
        },
      }) as AppDatabase,
    }
  }

  test.each(drivers)(
    "a lost claim writes nothing anywhere, guard and rows as they were (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        // The actor loses the destination's owner role between the plan
        // and the batch: the claim must refuse the write — every one of
        // them, including the statement that used to skip the claim.
        let afterInterleave: Record<string, unknown[]> | null = null
        const { db: raced } = raceDb(driver, db, async () => {
          await db
            .update(workspaceMembership)
            .set({ role: "member" })
            .where(
              and(
                eq(workspaceMembership.workspaceId, c.target.workspaceId),
                eq(workspaceMembership.userId, c.owner.userId),
              ),
            )
          // The pre-state the refused move must leave untouched: taken
          // after the demotion, before the batch's first write.
          afterInterleave = await dbSnapshot(db)
        })
        let moveError: unknown
        try {
          await moveTeamToWorkspace(raced, {
            expectedPreviewHash: preview.previewHash,
            now: new Date("2026-10-31T12:00:00Z"),
            targetWorkspaceId: c.target.workspaceId,
            teamId: c.owner.teamId,
            userId: c.owner.userId,
          })
        } catch (error) {
          moveError = error
        }
        expect(moveError).toBeInstanceOf(ForbiddenError)
        expect(afterInterleave).not.toBeNull()
        expect(await dbSnapshot(db)).toEqual(afterInterleave)
        // The DDL that ran around the lost claim leaves no trace either.
        expect(await guardTriggerSql(db)).toBeDefined()
        expect(
          (
            await db.all<{ n: number }>(
              sql`select count(*) as n from sqlite_master
                where type = 'trigger' and name like 'zcmv_%'`,
            )
          )[0]?.n,
        ).toBe(0)
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "an issue created after the plan answers CONFLICT and moves nothing (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        let afterInterleave: Record<string, unknown[]> | null = null
        const { db: raced } = raceDb(driver, db, async () => {
          await createIssue(db, {
            actor: c.owner.actor,
            teamId: c.owner.teamId,
            title: "Fresh",
          })
          afterInterleave = await dbSnapshot(db)
        })
        await expect(
          moveTeamToWorkspace(raced, {
            expectedPreviewHash: preview.previewHash,
            now: new Date("2026-10-31T12:00:00Z"),
            targetWorkspaceId: c.target.workspaceId,
            teamId: c.owner.teamId,
            userId: c.owner.userId,
          }),
        ).rejects.toBeInstanceOf(ConflictError)
        expect(afterInterleave).not.toBeNull()
        expect(await dbSnapshot(db)).toEqual(afterInterleave)
        expect(
          (
            await db.query.team.findFirst({
              where: eq(team.id, c.owner.teamId),
            })
          )?.workspaceId,
        ).toBe(c.owner.workspaceId)
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "an unrelated event after the plan retries and moves on the second attempt (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        // An unused label in the source: an event the plan never saw, but
        // the corpus it moves is exactly the confirmed one, so the retry
        // keeps the confirmed hash and succeeds.
        const { attempts, db: raced } = raceDb(driver, db, async () => {
          await createLabel(db, { actor: c.owner.actor, name: "Unrelated" })
        })
        const result = await moveTeamToWorkspace(raced, {
          expectedPreviewHash: preview.previewHash,
          now: new Date("2026-10-31T12:00:00Z"),
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        expect(result).toMatchObject({
          targetWorkspaceSlug: "destination-workspace",
          teamId: c.owner.teamId,
          teamKey: "PLA",
        })
        expect(result.counts).toEqual(preview.counts)
        // The first batch lost the claim (the label's event is newer than
        // the watermark); the retry re-read the watermark and moved.
        expect(attempts.n).toBe(2)
        expect(
          (
            await db.query.team.findFirst({
              where: eq(team.id, c.owner.teamId),
            })
          )?.workspaceId,
        ).toBe(c.target.workspaceId)
        // The unrelated label is untouched by the move.
        expect(
          await db.query.label.findFirst({
            where: and(
              eq(label.workspaceId, c.owner.workspaceId),
              eq(label.name, "Unrelated"),
            ),
          }),
        ).toMatchObject({ name: "Unrelated" })
      } finally {
        close()
      }
    },
  )

  /** A raw destination issue holding `key` (its own key, not an alias). */
  async function dstIssue(
    db: AppDatabase,
    target: { workspaceId: string },
    key: string,
  ): Promise<string> {
    const dstTeam = await db.query.team.findFirst({
      where: and(eq(team.workspaceId, target.workspaceId), eq(team.key, "DST")),
    })
    if (!dstTeam) throw new Error("fixture: the destination team is missing")
    const id = generateId()
    const now = new Date("2026-10-31T12:00:00Z")
    await db.insert(issue).values({
      createdAt: now,
      description: "",
      id,
      key,
      number: 1,
      teamId: dstTeam.id,
      title: "Holds the key",
      updatedAt: now,
      workspaceId: target.workspaceId,
    })
    return id
  }

  /** A raw alias row: `key` in `workspaceId` resolving to `issueId`. */
  function aliasRow(
    db: AppDatabase,
    workspaceId: string,
    issueId: string,
    key: string,
  ) {
    const now = new Date("2026-10-31T12:00:00Z")
    return db.insert(issueKeyAlias).values({
      createdAt: now,
      issueId,
      key,
      workspaceId,
    })
  }

  // The four collision pairs of the decision (the renumbered new keys
  // count as the moving issues' current keys): each one is a preview
  // refusal and a refused move, never an internal `UNIQUE` error.
  const aliasPairs = [
    {
      label:
        "a current key of a moving issue against a current key of the destination",
      setup: async (c: Corpus) => {
        // `alpha` moves with the key `PLA-1`.
        await dstIssue(c.db, c.target, "PLA-1")
      },
    },
    {
      label:
        "a current key of a moving issue against an alias of the destination",
      setup: async (c: Corpus) => {
        // The destination resolves `PLA-1` (the moving key) through an alias.
        const holder = await dstIssue(c.db, c.target, "DSTX-1")
        await aliasRow(c.db, c.target.workspaceId, holder, "PLA-1")
      },
    },
    {
      label:
        "an alias of a moving issue against a current key of the destination",
      setup: async (c: Corpus) => {
        // `alpha` carries the legacy alias `LEGACY-A` into the destination.
        await aliasRow(c.db, c.owner.workspaceId, c.alpha.id, "LEGACY-A")
        await dstIssue(c.db, c.target, "LEGACY-A")
      },
    },
    {
      label: "an alias of a moving issue against an alias of the destination",
      setup: async (c: Corpus) => {
        await aliasRow(c.db, c.owner.workspaceId, c.assigned.id, "LEGACY-B")
        const holder = await dstIssue(c.db, c.target, "DSTX-2")
        await aliasRow(c.db, c.target.workspaceId, holder, "LEGACY-B")
      },
    },
  ]

  test.each(aliasPairs.map((pair) => [pair.label]))(
    "refuses the collision of %s without writing and never with a UNIQUE error",
    async (label) => {
      const pair = aliasPairs.find((row) => row.label === label)
      if (!pair) throw new Error("fixture: the pair is missing")
      const c = await buildCorpus()
      await pair.setup(c)
      const preview = await previewTeamWorkspaceMove(c.db, previewInput(c))
      expect(preview.refusals).toContain("errors.team.issueKeyCollision")
      // The refusal is the domain answer, before any batch: the move never
      // reaches the unique index.
      await expect(
        moveTeamToWorkspace(c.db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION",
        key: "errors.team.issueKeyCollision",
      })
      // Nothing moved: the team and its corpus keep the source workspace,
      // and the destination's own issue is untouched.
      expect(
        (
          await c.db.query.team.findFirst({
            where: eq(team.id, c.owner.teamId),
          })
        )?.workspaceId,
      ).toBe(c.owner.workspaceId)
      expect(
        (await c.db.query.issue.findFirst({ where: eq(issue.id, c.alpha.id) }))
          ?.workspaceId,
      ).toBe(c.owner.workspaceId)
      expect(
        await c.db
          .select({ n: sql`count(*)` })
          .from(issue)
          .where(eq(issue.workspaceId, c.target.workspaceId)),
      ).toEqual([{ n: 1 }])
    },
  )

  test.each(drivers)(
    "a webhook created after the plan answers CONFLICT and moves nothing (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        let afterInterleave: Record<string, unknown[]> | null = null
        const { db: raced } = raceDb(driver, db, async () => {
          // Webhooks write no activity: the watermark stays put and only
          // the claim's webhook set guard sees this.
          await createWebhook(db, {
            actor: c.owner.actor,
            env: webhookEnv,
            eventTypes: ["issue.commented"],
            projectId: c.project.id,
            url: "https://hooks.example.com/second",
          })
          afterInterleave = await dbSnapshot(db)
        })
        await expect(
          moveTeamToWorkspace(raced, {
            expectedPreviewHash: preview.previewHash,
            now: new Date("2026-10-31T12:00:00Z"),
            targetWorkspaceId: c.target.workspaceId,
            teamId: c.owner.teamId,
            userId: c.owner.userId,
          }),
        ).rejects.toBeInstanceOf(ConflictError)
        expect(afterInterleave).not.toBeNull()
        expect(await dbSnapshot(db)).toEqual(afterInterleave)
        expect(
          (
            await db.query.team.findFirst({
              where: eq(team.id, c.owner.teamId),
            })
          )?.workspaceId,
        ).toBe(c.owner.workspaceId)
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "internal relations move with both ends, keeping id, type and date (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const blocks = await addIssueRelation(db, {
          actor: c.owner.actor,
          issueId: c.alpha.id,
          relatedIssueId: c.assigned.id,
          type: "blocks",
        })
        const before = await db.query.issueRelation.findFirst({
          where: eq(issueRelation.id, blocks.id),
        })
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        // The destination read of the real consumer sees the relation...
        const relations = await loadRelationsForIssue(
          db,
          c.target.workspaceId,
          c.alpha.id,
        )
        expect(relations).toHaveLength(1)
        expect(relations[0]).toMatchObject({
          id: blocks.id,
          type: "blocks",
        })
        expect(relations[0].issue.id).toBe(c.assigned.id)
        const row = await db.query.issueRelation.findFirst({
          where: eq(issueRelation.id, blocks.id),
        })
        expect(row?.workspaceId).toBe(c.target.workspaceId)
        // id, type and date were preserved, only the workspace moved.
        expect(row?.createdAt.getTime()).toBe(before?.createdAt.getTime())
        // ...and the source no longer holds the row.
        expect(
          await db.query.issueRelation.findFirst({
            where: and(
              eq(issueRelation.id, blocks.id),
              eq(issueRelation.workspaceId, c.owner.workspaceId),
            ),
          }),
        ).toBeUndefined()
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "a mixed document stays and loses the link to a moved issue (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const mixed = (await createArtifact(db, c.owner.actor, {
          kind: "doc",
          links: [
            { target: { id: c.alpha.id, type: "issue" } },
            { target: { id: c.extra.id, type: "issue" } },
          ],
          title: "Mixed",
        })) as unknown as { id: string }
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        // The link to the moving issue is previewed as a cut...
        expect(preview.cuts).toContainEqual({
          artifactId: mixed.id,
          kind: "artifact_link_cut",
          targetId: c.alpha.id,
          targetType: "issue",
        })
        await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        // ...the document stays in the source with the link to the
        // staying issue and no reference to the moved one.
        const doc = await getArtifact(db, c.owner.actor, mixed.id)
        expect(doc.workspaceId).toBe(c.owner.workspaceId)
        expect(doc.links.map((link) => link.targetId)).toEqual([c.extra.id])
        expect(
          doc.links.find((link) => link.targetId === c.extra.id),
        ).toMatchObject({ missing: false })
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "a document pinned to a nonmoving agent run stays, with its versions and the run link (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const now = new Date("2026-10-31T12:00:00Z")
        const runId = generateId()
        await db.insert(agentRun).values({
          contextId: c.alpha.id,
          contextType: "issue",
          id: runId,
          model: "fake",
          prompt: "Prompt",
          provider: "fake",
          reviewStatus: "pending",
          startedAt: now,
          status: "completed",
          workspaceId: c.owner.workspaceId,
        })
        const pinned = (await createArtifact(db, c.owner.actor, {
          kind: "doc",
          links: [
            { target: { id: c.alpha.id, type: "issue" } },
            { target: { id: runId, type: "agent_run" } },
          ],
          title: "Pinned",
        })) as unknown as { id: string }
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        // The neutral link keeps the document behind, and its link to the
        // moving issue is previewed as a cut.
        expect(preview.cuts).toContainEqual({
          artifactId: pinned.id,
          kind: "artifact_link_cut",
          targetId: c.alpha.id,
          targetType: "issue",
        })
        await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        const doc = await db.query.artifact.findFirst({
          where: eq(artifact.id, pinned.id),
        })
        expect(doc?.workspaceId).toBe(c.owner.workspaceId)
        const versions = await db.query.artifactVersion.findMany({
          where: eq(artifactVersion.artifactId, pinned.id),
        })
        expect(versions.length).toBeGreaterThan(0)
        expect(
          versions.every(
            (version) => version.workspaceId === c.owner.workspaceId,
          ),
        ).toBe(true)
        // The run link stays in the source; the link to the moved issue
        // is cut (decision 4).
        const links = await db.query.artifactLink.findMany({
          where: eq(artifactLink.artifactId, pinned.id),
        })
        expect(links).toHaveLength(1)
        expect(links[0]).toMatchObject({
          targetId: runId,
          targetType: "agent_run",
          workspaceId: c.owner.workspaceId,
        })
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "a foreign destination and an absent destination answer the same neutral preview (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        // The foreign workspace (seeded by another owner) holds a team with
        // the source's key: a preview that queried the destination would
        // add `errors.team.keyTaken` to the refusals, so the two answers
        // below can only stay identical if the destination is never read.
        const foreign = await seedOwner(db)
        const toForeign = await previewTeamWorkspaceMove(db, {
          teamId: c.owner.teamId,
          targetWorkspaceId: foreign.workspaceId,
          userId: c.owner.userId,
        })
        const toAbsent = await previewTeamWorkspaceMove(db, {
          teamId: c.owner.teamId,
          targetWorkspaceId: generateId(),
          userId: c.owner.userId,
        })
        expect(toForeign).toEqual(toAbsent)
        expect(toForeign).toMatchObject({
          assignees: [],
          assigneesTotal: 0,
          cuts: [],
          cutsTotal: 0,
          labels: [],
          labelsTotal: 0,
          previewHash: "",
          refusals: ["errors.workspace.invalid"],
          webhooks: [],
          webhooksTotal: 0,
        })
        for (const value of Object.values(toForeign.counts)) {
          expect(value).toBe(0)
        }
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "records the departure and the arrival without notifying anyone (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        // An extra member on each side: the team events have no audience in
        // the fan-out (issue, project lead or initiative owner only), so the
        // move lands in the activity feed of both sides and nowhere in an
        // inbox, including the author's.
        const dstMember = await seedMember(db, {
          role: "member",
          workspaceId: c.target.workspaceId,
        })
        const assignedEventsBefore = await db.query.activityEvent.findMany({
          where: and(
            eq(activityEvent.issueId, c.assigned.id),
            eq(activityEvent.type, "issue.assigned"),
          ),
        })
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        const departure = await db.query.activityEvent.findFirst({
          where: and(
            eq(activityEvent.workspaceId, c.owner.workspaceId),
            eq(activityEvent.type, "team.workspace_moved"),
          ),
        })
        expect(departure?.targetId).toBe(c.owner.teamId)
        const arrival = await db.query.activityEvent.findFirst({
          where: and(
            eq(activityEvent.workspaceId, c.target.workspaceId),
            eq(activityEvent.type, "team.workspace_moved"),
          ),
        })
        expect(arrival?.targetId).toBe(c.owner.teamId)
        const teamEventNotifications = await db.query.notification.findMany({
          where: inArray(notification.activityEventId, [
            departure?.id as string,
            arrival?.id as string,
          ]),
        })
        expect(teamEventNotifications).toEqual([])
        // The departure keeps its team readable in the source's public
        // activity: the projected key alone (the team no longer joins there)
        // fills both the payload and the title.
        const srcFeed = await listWorkspaceActivity(db, c.owner.actor, {})
        const departureItem = srcFeed.items.find(
          (item) =>
            item.type === "team.workspace_moved" &&
            item.targetId === c.owner.teamId,
        )
        expect(departureItem?.payload).toEqual({ teamKey: "PLA" })
        expect(departureItem?.targetTitle).toBe("PLA")
        // The assignee cut of `c.assigned` is a cut with its own event
        // (`issue.assigned`); it went through the fan-out with the normal
        // audience of its type, which the batch leaves empty: the assignee
        // was cleared (the outsider is not a destination member), the
        // creator is the author, and there is no commenter or watcher. The
        // inbox rows of the destination are the moved ones, none of which
        // points at the cut event.
        const assignedEventsAfter = await db.query.activityEvent.findMany({
          where: and(
            eq(activityEvent.issueId, c.assigned.id),
            eq(activityEvent.type, "issue.assigned"),
          ),
        })
        const cutEvent = assignedEventsAfter.find(
          (row) => !assignedEventsBefore.some((before) => before.id === row.id),
        )
        expect(cutEvent?.workspaceId).toBe(c.target.workspaceId)
        expect(
          await db.query.notification.findMany({
            where: eq(notification.activityEventId, cutEvent?.id as string),
          }),
        ).toEqual([])
        const dstInbox = await db.query.notification.findMany({
          where: eq(notification.workspaceId, c.target.workspaceId),
        })
        expect(dstInbox.length).toBeGreaterThan(0)
        expect(
          dstInbox.filter((row) => row.userId === dstMember.userId).length,
        ).toBeLessThan(dstInbox.length)
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "hides the pending draft of a document that moved with the team (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const c = await buildCorpus(db)
        const doc = (await createArtifact(db, c.owner.actor, {
          kind: "doc",
          links: [{ target: { id: c.alpha.id, type: "issue" } }],
          title: "Draft target",
        })) as unknown as { id: string }
        const run = await startAgentRun(db, c.owner.actor, {
          contextId: doc.id,
          contextType: "artifact",
          maxRunsPerHour: 100,
          model: "test-model",
          prompt: "Update the doc",
          provider: "fake",
        })
        await proposeDraft(db, {
          kind: "artifact.update",
          payload: { artifactId: doc.id, bodyMarkdown: "# Moved target" },
          run,
        })
        expect(await listPendingAgentDraftRuns(db, c.owner.actor)).toHaveLength(
          1,
        )
        const preview = await previewTeamWorkspaceMove(db, previewInput(c))
        await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: c.target.workspaceId,
          teamId: c.owner.teamId,
          userId: c.owner.userId,
        })
        // The draft row stays in the source (audit), but its target is in
        // the destination, so the source stops offering the pending review.
        const drafts = await db.query.agentDraft.findMany({})
        expect(drafts).toHaveLength(1)
        expect(drafts[0]).toMatchObject({
          status: "pending",
          workspaceId: c.owner.workspaceId,
        })
        expect(await listPendingAgentDraftRuns(db, c.owner.actor)).toEqual([])
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "a team with 501 renumbered descendants previews and moves (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const owner = await seedOwner(db)
        const target = await createWorkspaceWithOwner(db, {
          teamKey: "DST",
          teamName: "Destination",
          userId: owner.userId,
          workspaceName: "Destination Workspace",
        })
        const root = await createIssue(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title: "Root",
        })
        const other = await createTeam(db, {
          actor: owner.actor,
          key: "SEC",
          name: "Second",
        })
        // 501 descendants of the moving team's root, on another team: every
        // one is renumbered. The collision predicate used to build a union
        // of one SELECT per new key and hit SQLite's 500-term compound
        // SELECT limit here; the keys now travel as one json_each list.
        const now = new Date()
        await db.insert(issue).values(
          Array.from({ length: 501 }, (_, i) => ({
            createdAt: now,
            description: "",
            id: generateId(),
            key: `SEC-${i + 1}`,
            number: i + 1,
            parentId: root.id,
            teamId: other.id,
            title: `Descendant ${i + 1}`,
            updatedAt: now,
            workspaceId: owner.workspaceId,
          })),
        )
        await db
          .update(team)
          .set({ issueSequence: 501 })
          .where(eq(team.id, other.id))
        const input = {
          targetWorkspaceId: target.workspaceId,
          teamId: owner.teamId,
          userId: owner.userId,
        }
        const preview = await previewTeamWorkspaceMove(db, input)
        expect(preview.refusals).toEqual([])
        expect(preview.counts.renumbered).toBe(501)
        const result = await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: target.workspaceId,
          teamId: owner.teamId,
          userId: owner.userId,
        })
        expect(result.counts.renumbered).toBe(501)
        const movedTeam = await db.query.team.findFirst({
          where: eq(team.id, owner.teamId),
        })
        expect(movedTeam?.workspaceId).toBe(target.workspaceId)
        const movedIssues = await db.query.issue.findMany({
          where: and(
            eq(issue.workspaceId, target.workspaceId),
            eq(issue.teamId, owner.teamId),
          ),
        })
        expect(movedIssues).toHaveLength(502)
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "a team with 1001 renumbered descendants previews and moves (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const owner = await seedOwner(db)
        const target = await createWorkspaceWithOwner(db, {
          teamKey: "DST",
          teamName: "Destination",
          userId: owner.userId,
          workspaceName: "Destination Workspace",
        })
        const root = await createIssue(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title: "Root",
        })
        // 1001 descendants of the moving team's root, on another team:
        // every one is renumbered. The previous claim guarded each one
        // with its own EXISTS and the predicate died at SQLite's
        // expression depth before the first write (CIN-99 review 2,
        // finding N2). Fixture writes stay in batches of 128, below the
        // statement limits; only the command is under test.
        const other = await createTeam(db, {
          actor: owner.actor,
          key: "SEC",
          name: "Second",
        })
        const now = new Date()
        const rows = Array.from({ length: 1001 }, (_, i) => ({
          createdAt: now,
          description: "",
          id: generateId(),
          key: `SEC-${i + 1}`,
          number: i + 1,
          parentId: root.id,
          teamId: other.id,
          title: `Descendant ${i + 1}`,
          updatedAt: now,
          workspaceId: owner.workspaceId,
        }))
        for (let start = 0; start < rows.length; start += 128) {
          await db.insert(issue).values(rows.slice(start, start + 128))
        }
        await db
          .update(team)
          .set({ issueSequence: 1001 })
          .where(eq(team.id, other.id))
        const preview = await previewTeamWorkspaceMove(db, {
          targetWorkspaceId: target.workspaceId,
          teamId: owner.teamId,
          userId: owner.userId,
        })
        expect(preview.refusals).toEqual([])
        expect(preview.counts.renumbered).toBe(1001)
        const result = await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: target.workspaceId,
          teamId: owner.teamId,
          userId: owner.userId,
        })
        expect(result.counts.renumbered).toBe(1001)
        const movedIssues = await db.query.issue.findMany({
          where: and(
            eq(issue.workspaceId, target.workspaceId),
            eq(issue.teamId, owner.teamId),
          ),
        })
        expect(movedIssues).toHaveLength(1002)
      } finally {
        close()
      }
    },
    60_000,
  )

  test.each(drivers)(
    "a team with 8192 own issues previews and moves (%s)",
    async (driver) => {
      const { db, close } = await makeMoveDb(driver)
      try {
        const owner = await seedOwner(db)
        const target = await createWorkspaceWithOwner(db, {
          teamKey: "DST",
          teamName: "Destination",
          userId: owner.userId,
          workspaceName: "Destination Workspace",
        })
        await createIssue(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title: "Root",
        })
        // 8191 more own issues, inserted in batches of 128, like the
        // reviewer's probe: a dynamic id filter with one bound variable
        // per id cannot be prepared by the libSQL driver once the corpus
        // is this large (finding N3). Fixture writes stay in batches of
        // 128, below the statement limits; only the command is under test.
        const now = new Date()
        const rows = Array.from({ length: 8191 }, (_, i) => ({
          id: generateId(),
          key: `PLA-${i + 2}`,
          number: i + 2,
          teamId: owner.teamId,
          title: `Own issue ${i + 2}`,
          description: "",
          createdAt: now,
          updatedAt: now,
          workspaceId: owner.workspaceId,
        }))
        for (let start = 0; start < rows.length; start += 128) {
          await db.insert(issue).values(rows.slice(start, start + 128))
        }
        await db
          .update(team)
          .set({ issueSequence: 8192 })
          .where(eq(team.id, owner.teamId))
        const preview = await previewTeamWorkspaceMove(db, {
          targetWorkspaceId: target.workspaceId,
          teamId: owner.teamId,
          userId: owner.userId,
        })
        expect(preview.refusals).toEqual([])
        expect(preview.counts.issues).toBe(8192)
        const result = await moveTeamToWorkspace(db, {
          expectedPreviewHash: preview.previewHash,
          targetWorkspaceId: target.workspaceId,
          teamId: owner.teamId,
          userId: owner.userId,
        })
        expect(result.counts.issues).toBe(8192)
        const movedIssues = await db.query.issue.findMany({
          where: and(
            eq(issue.workspaceId, target.workspaceId),
            eq(issue.teamId, owner.teamId),
          ),
        })
        expect(movedIssues).toHaveLength(8192)
      } finally {
        close()
      }
    },
    60_000,
  )
})
