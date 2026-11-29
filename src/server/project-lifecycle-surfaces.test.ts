import { createHash } from "node:crypto"
import { eq } from "drizzle-orm"
import { expect, test } from "vitest"
import {
  resolveSkillsForRun,
  type SkillRunContext,
} from "@/server/ai/skill-resolution"
import { applyDraft, proposeDraft } from "@/server/commands/agent-draft"
import {
  listPendingAgentDraftRuns,
  startAgentRun,
} from "@/server/commands/agent-run"
import {
  createArtifact,
  getArtifact,
  linkArtifact,
  listArtifacts,
  unlinkArtifact,
  updateArtifact,
} from "@/server/commands/artifact"
import {
  resolveAssistantContext,
  searchAssistantContext,
} from "@/server/commands/assistant-context"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  putAttachmentChunk,
} from "@/server/commands/attachment"
import { loadAttachmentTarget } from "@/server/commands/attachment-target"
import { addFavorite, listFavorites } from "@/server/commands/favorite"
import {
  createInitiative,
  getInitiative,
  linkInitiativeProject,
  unlinkInitiativeProject,
} from "@/server/commands/initiative"
import {
  createIntake,
  getIntake,
  promoteIntake,
} from "@/server/commands/intake"
import {
  createIssue,
  getIssue,
  listActivity,
  listIssues,
  updateIssueContent,
} from "@/server/commands/issue"
import { watchIssue } from "@/server/commands/issue-subscription"
import { pollLive } from "@/server/commands/live"
import {
  completeMilestone,
  createMilestone,
  deleteMilestone,
  recordProjectMilestoneClears,
  reopenMilestone,
  reorderMilestones,
  updateMilestone,
} from "@/server/commands/milestone"
import { listNotifications } from "@/server/commands/notification"
import {
  projectProgressSeries,
  projectProgressSeriesBatch,
} from "@/server/commands/progress"
import {
  archiveProject,
  createProject,
  restoreProject,
  setIssueProject,
  trashProject,
  updateProject,
} from "@/server/commands/project"
import { listProjectActivity } from "@/server/commands/project-activity"
import { postProjectUpdate } from "@/server/commands/project-update"
import { createSkill } from "@/server/commands/skill"
import {
  locateRecordInOtherWorkspaces,
  moveTeamToWorkspace,
  previewTeamWorkspaceMove,
} from "@/server/commands/team-workspace-move"
import { createWebhook } from "@/server/commands/webhook"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import { listWorkspaceActivity } from "@/server/commands/workspace-activity"
import {
  activityEvent,
  agentDraft,
  artifact,
  artifactLink,
  issue,
  notification,
  project,
  team,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"

async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const p = await createProject(db, {
    actor: owner.actor,
    name: "Lifecycle needle",
    primaryTeamId: owner.teamId,
  })
  return { ...owner, db, projectId: p.id }
}

test("archived project remains in context, favorites, documents and initiative progress; trash leaves every surface", async () => {
  const f = await fixture()
  const ini = await createInitiative(f.db, {
    actor: f.actor,
    name: "Initiative",
  })
  await linkInitiativeProject(f.db, { ...f, initiativeId: ini.id })
  await addFavorite(f.db, f.actor, { kind: "project", targetId: f.projectId })
  const doc = await createArtifact(f.db, f.actor, {
    kind: "spec",
    title: "Doc",
    links: [{ target: { type: "project", id: f.projectId } }],
  })
  await archiveProject(f.db, f)
  for (const q of ["", "needle"])
    expect(
      (await searchAssistantContext(f.db, f.actor, { q })).some(
        (r) => r.id === f.projectId,
      ),
    ).toBe(true)
  expect(
    await resolveAssistantContext(f.db, f.actor, {
      type: "project",
      id: f.projectId,
    }),
  ).not.toBeNull()
  expect(await listFavorites(f.db, f.actor)).toHaveLength(1)
  expect(
    (await getInitiative(f.db, { actor: f.actor, initiativeId: ini.id }))
      .projects[0],
  ).toMatchObject({ id: f.projectId, archivedAt: expect.any(Date) })
  expect((await listArtifacts(f.db, f.actor)).items[0].projects).toHaveLength(1)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  for (const q of ["", "needle"])
    expect(
      (await searchAssistantContext(f.db, f.actor, { q })).some(
        (r) => r.id === f.projectId,
      ),
    ).toBe(false)
  expect(
    await resolveAssistantContext(f.db, f.actor, {
      type: "project",
      id: f.projectId,
    }),
  ).toBeNull()
  expect(await listFavorites(f.db, f.actor)).toHaveLength(0)
  const detail = await getInitiative(f.db, {
    actor: f.actor,
    initiativeId: ini.id,
  })
  expect(detail.projects).toHaveLength(0)
  expect(detail.totalProjectCount).toBe(0)
  expect((await getArtifact(f.db, f.actor, doc.id)).links[0]).toMatchObject({
    missing: true,
    title: "",
  })
  expect((await listArtifacts(f.db, f.actor)).items[0].projects).toHaveLength(0)
  await expect(projectProgressSeries(f.db, f.actor, f)).rejects.toThrow(
    "errors.project.notFound",
  )
  expect(
    await projectProgressSeriesBatch(f.db, f.actor, [f.projectId]),
  ).toEqual(new Map())
  await expect(
    startAgentRun(f.db, f.actor, {
      contextType: "project",
      contextId: f.projectId,
      model: "fake",
      provider: "fake",
      prompt: "Context",
    }),
  ).rejects.toThrow()
  await expect(
    loadAttachmentTarget(f.db, f.workspaceId, {
      type: "project",
      id: f.projectId,
    }),
  ).rejects.toThrow("errors.project.notFound")
})

test("trash refuses every public project writer without new activity", async () => {
  const f = await fixture()
  const m = await createMilestone(f.db, { ...f, name: "Milestone" })
  const i = await createIssue(f.db, {
    ...f,
    title: "Outside",
    projectId: undefined,
  })
  const ini = await createInitiative(f.db, {
    actor: f.actor,
    name: "Initiative",
  })
  const doc = await createArtifact(f.db, f.actor, {
    kind: "spec",
    title: "Doc",
  })
  const intake = await createIntake(f.db, {
    ...f,
    title: "Request",
    context: "Request",
    expectedOutcome: "Delivered",
  })
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const before = await f.db.select().from(activityEvent)
  const attempts = [
    () => updateProject(f.db, { ...f, name: "Change" }),
    () => postProjectUpdate(f.db, { ...f, body: "Update", health: "on_track" }),
    () => createMilestone(f.db, { ...f, name: "New" }),
    () => updateMilestone(f.db, { ...f, milestoneId: m.id, name: "Change" }),
    () => completeMilestone(f.db, { ...f, milestoneId: m.id }),
    () => reopenMilestone(f.db, { ...f, milestoneId: m.id }),
    () => deleteMilestone(f.db, { ...f, milestoneId: m.id }),
    () => reorderMilestones(f.db, { ...f, milestoneIds: [m.id] }),
    () => setIssueProject(f.db, { ...f, issueId: i.id }),
    () => createIssue(f.db, { ...f, title: "New" }),
    () => linkInitiativeProject(f.db, { ...f, initiativeId: ini.id }),
    () =>
      linkArtifact(f.db, f.actor, {
        artifactId: doc.id,
        target: { type: "project", id: f.projectId },
      }),
    () =>
      addFavorite(f.db, f.actor, { kind: "project", targetId: f.projectId }),
    () =>
      promoteIntake(f.db, {
        ...f,
        intakeId: intake.id,
        targetType: "milestone",
      }),
  ]
  for (const attempt of attempts)
    await expect(attempt()).rejects.toThrow("errors.project.deleted")
  expect(await f.db.select().from(activityEvent)).toEqual(before)
})

test("team move retains archived and trashed projects, their lifecycle fields and their issues", async () => {
  const f = await fixture()
  const p = await createProject(f.db, {
    actor: f.actor,
    name: "Trash",
    primaryTeamId: f.teamId,
  })
  const i = await createIssue(f.db, {
    ...f,
    projectId: p.id,
    title: "Goes along",
  })
  await archiveProject(f.db, f)
  await archiveProject(f.db, { ...f, projectId: p.id })
  await trashProject(f.db, { ...f, projectId: p.id, expectedIssueCount: 1 })
  const before = await f.db.select().from(project)
  const target = await createWorkspaceWithOwner(f.db, {
    userId: f.userId,
    workspaceName: "Destination",
    teamName: "Target",
    teamKey: "DST",
  })
  const input = {
    teamId: f.teamId,
    targetWorkspaceId: target.workspaceId,
    userId: f.userId,
  }
  const preview = await previewTeamWorkspaceMove(f.db, input)
  expect(preview.refusals).toEqual([])
  expect(preview.counts.projects).toBe(2)
  await moveTeamToWorkspace(f.db, {
    ...input,
    expectedPreviewHash: preview.previewHash,
  })
  for (const { updatedAt: _updatedAt, ...row } of before)
    expect(
      await f.db.query.project.findFirst({ where: eq(project.id, row.id) }),
    ).toMatchObject({ ...row, workspaceId: target.workspaceId })
  expect(
    await f.db.query.issue.findFirst({ where: eq(issue.id, i.id) }),
  ).toMatchObject({
    workspaceId: target.workspaceId,
    projectId: p.id,
    deletedAt: before.find((r) => r.id === p.id)?.deletedAt,
  })
  expect(
    await locateRecordInOtherWorkspaces(f.db, {
      currentWorkspaceId: f.workspaceId,
      userId: f.userId,
      recordType: "project",
      id: p.id,
    }),
  ).toBeNull()
  expect(
    await locateRecordInOtherWorkspaces(f.db, {
      currentWorkspaceId: f.workspaceId,
      userId: f.userId,
      recordType: "project",
      id: f.projectId,
    }),
  ).not.toBeNull()
  expect(
    await f.db
      .select({ id: notification.id })
      .from(notification)
      .innerJoin(
        activityEvent,
        eq(activityEvent.id, notification.activityEventId),
      )
      .where(eq(activityEvent.type, "issue.deleted")),
  ).toHaveLength(0)
})

test("creating or linking a document loses atomically to project trash", async () => {
  for (const create of [true, false]) {
    const f = await fixture()
    const doc = await createArtifact(f.db, f.actor, {
      kind: "spec",
      title: "Existing",
    })
    await archiveProject(f.db, f)
    const raced = beforeFirstBatch(f.db, async () => {
      await trashProject(f.db, { ...f, expectedIssueCount: 0 })
    })
    const target = { type: "project" as const, id: f.projectId }
    await expect(
      create
        ? createArtifact(raced, f.actor, {
            kind: "spec",
            title: "New",
            links: [{ target }],
          })
        : linkArtifact(raced, f.actor, { artifactId: doc.id, target }),
    ).rejects.toThrow("errors.project.deleted")
    expect((await listArtifacts(f.db, f.actor)).items).toHaveLength(1)
    expect((await getArtifact(f.db, f.actor, doc.id)).links).toHaveLength(0)
  }
})

test("a watcher of 100 issues gets feed tombstones without 100 inbox notifications", async () => {
  const f = await fixture()
  const follower = await seedMember(f.db, {
    role: "member",
    workspaceId: f.workspaceId,
  })
  let first = ""
  for (let n = 0; n < 100; n++) {
    const i = await createIssue(f.db, { ...f, title: `Followed ${n}` })
    first ||= i.id
    await watchIssue(f.db, follower.actor, { issueId: i.id })
  }
  const before = await f.db.select().from(notification)
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 100 })
  expect(await f.db.select().from(notification)).toEqual(before)
  expect(
    await f.db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.deleted")),
  ).toHaveLength(100)
  expect(
    (
      await listActivity(f.db, { actor: follower.actor, issueId: first })
    ).filter((row) => row.type === "issue.deleted"),
  ).toHaveLength(1)
  expect(
    (await listNotifications(f.db, follower.actor)).items.filter(
      (row) => row.event.type === "issue.deleted",
    ),
  ).toHaveLength(0)
  expect(
    (await f.db.query.issue.findFirst({ where: eq(issue.id, first) }))
      ?.deletedAt,
  ).not.toBeNull()
})

test("skill resolution keeps archived project team but omits trashed project team", async () => {
  const f = await fixture()
  const teamSkill = await createSkill(f.db, f.actor, {
    name: "Team",
    description: "",
    bodyMarkdown: "Team guidance",
    scope: "team",
    teamId: f.teamId,
  })
  const workspaceSkill = await createSkill(f.db, f.actor, {
    name: "Workspace",
    description: "",
    bodyMarkdown: "Workspace guidance",
    scope: "workspace",
  })
  const run = await startAgentRun(f.db, f.actor, {
    contextType: "project",
    contextId: f.projectId,
    model: "fake",
    provider: "fake",
    prompt: "Skills",
  })
  if (run.contextType !== "project") throw new Error("Expected project run")
  const context: SkillRunContext = {
    contextId: run.contextId,
    contextType: run.contextType,
  }
  await archiveProject(f.db, f)
  expect(
    (await resolveSkillsForRun(f.db, f.actor, context)).map((r) => r.skillId),
  ).toEqual([workspaceSkill.id, teamSkill.id])
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  expect(
    (await resolveSkillsForRun(f.db, f.actor, context)).map((r) => r.skillId),
  ).toEqual([workspaceSkill.id])
})

test("agent run reservation refuses project trashed between context read and batch", async () => {
  const f = await fixture()
  const input = {
    contextType: "project" as const,
    contextId: f.projectId,
    provider: "fake",
    model: "fake",
    prompt: "Reserve",
  }
  await archiveProject(f.db, f)
  const control = await startAgentRun(f.db, f.actor, input)
  expect(control.contextId).toBe(f.projectId)
  const raced = beforeFirstBatch(f.db, async () => {
    await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  })
  await expect(startAgentRun(raced, f.actor, input)).rejects.toMatchObject({
    code: "NOT_FOUND",
    key: "errors.agentRun.contextNotFound",
  })
  const runs = await f.db.query.agentRun.findMany()
  expect(runs.map((r) => r.id)).toEqual([control.id])
})

test("pending project draft stays for archived project and disappears in trash", async () => {
  const f = await fixture()
  const run = await startAgentRun(f.db, f.actor, {
    contextType: "project",
    contextId: f.projectId,
    provider: "fake",
    model: "fake",
    prompt: "Draft",
  })
  await proposeDraft(f.db, {
    run,
    kind: "artifact.create",
    payload: { kind: "spec", title: "Proposal", bodyMarkdown: "Draft body" },
  })
  await archiveProject(f.db, f)
  expect(await listPendingAgentDraftRuns(f.db, f.actor)).toEqual([
    expect.objectContaining({ runId: run.id, draftCount: 1 }),
  ])
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  expect(await listPendingAgentDraftRuns(f.db, f.actor)).toEqual([])
  expect(await f.db.query.agentDraft.findMany()).toHaveLength(1)
})

test.each(["project", "milestone"] as const)(
  "intake promotion navigation keeps archive and hides trash for %s",
  async (targetType) => {
    const f = await fixture()
    const intake = await createIntake(f.db, { ...f, title: "Promotion" })
    const promoted = await promoteIntake(f.db, {
      ...f,
      intakeId: intake.id,
      targetType,
    })
    const projectId = targetType === "project" ? promoted.targetId : f.projectId
    const input = { ...f, projectId }
    await archiveProject(f.db, input)
    expect(
      (await getIntake(f.db, { actor: f.actor, intakeId: intake.id })).promotion
        ?.navigationPath,
    ).toBe(`/projects/${projectId}`)
    await trashProject(f.db, { ...input, expectedIssueCount: 0 })
    expect(
      (await getIntake(f.db, { actor: f.actor, intakeId: intake.id })).promotion
        ?.navigationPath,
    ).toBeNull()
  },
)

test("live project scope keeps archive and trash but hides missing or foreign projects", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  const input = {
    cursor: "0",
    heartbeat: true,
    scope: { type: "project" as const, id: f.projectId },
  }
  await expect(pollLive(f.db, f.actor, input)).resolves.toHaveProperty("events")
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  await expect(pollLive(f.db, f.actor, input)).resolves.toHaveProperty("events")
  const foreign = await seedOwner(f.db)
  const foreignProject = await createProject(f.db, {
    actor: foreign.actor,
    name: "Foreign",
  })
  for (const id of [foreignProject.id, "missing"])
    await expect(
      pollLive(f.db, f.actor, { ...input, scope: { type: "project", id } }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
})

test("issue list associated project name keeps archive and omits trash", async () => {
  const f = await fixture()
  const i = await createIssue(f.db, { ...f, title: "Associated" })
  await archiveProject(f.db, f)
  expect((await listIssues(f.db, f.actor))[0]).toMatchObject({
    id: i.id,
    projectName: "Lifecycle needle",
  })
  await trashProject(f.db, { ...f, expectedIssueCount: 1 })
  expect((await listIssues(f.db, f.actor, { deleted: true }))[0]).toMatchObject(
    { id: i.id, projectName: null },
  )
})

test("issue detail associated project name keeps archive and omits trash", async () => {
  const f = await fixture()
  const i = await createIssue(f.db, { ...f, title: "Associated" })
  await archiveProject(f.db, f)
  expect(await getIssue(f.db, { actor: f.actor, issueId: i.id })).toMatchObject(
    { projectName: "Lifecycle needle" },
  )
  await trashProject(f.db, { ...f, expectedIssueCount: 1 })
  expect(await getIssue(f.db, { actor: f.actor, issueId: i.id })).toMatchObject(
    { projectName: null },
  )
  await expect(
    updateIssueContent(f.db, { ...f, issueId: i.id, title: "Cannot edit" }),
  ).rejects.toMatchObject({ key: "errors.issue.deleted" })
})

test("project activity preserves archive and trash history", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  const before = await listProjectActivity(f.db, f.actor, f)
  expect(before.some((e) => e.type === "project.archived")).toBe(true)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const after = await listProjectActivity(f.db, f.actor, f)
  expect(after.map((e) => e.id)).toEqual(
    expect.arrayContaining(before.map((e) => e.id)),
  )
  expect(after.some((e) => e.type === "project.deleted")).toBe(true)
})

test("workspace activity preserves archive and trash history", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  const before = (await listWorkspaceActivity(f.db, f.actor, {})).items
  expect(before.some((e) => e.type === "project.archived")).toBe(true)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const after = (await listWorkspaceActivity(f.db, f.actor, {})).items
  expect(after.map((e) => e.id)).toEqual(
    expect.arrayContaining(before.map((e) => e.id)),
  )
  expect(after.some((e) => e.type === "project.deleted")).toBe(true)
})

test("notification history remains readable after project archive and trash", async () => {
  const f = await fixture()
  const lead = await seedMember(f.db, {
    workspaceId: f.workspaceId,
    role: "member",
  })
  await updateProject(f.db, { ...f, leadUserId: lead.userId })
  await postProjectUpdate(f.db, {
    ...f,
    health: "on_track",
    body: "Historical update",
  })
  const original = (await listNotifications(f.db, lead.actor)).items
  expect(original.some((n) => n.event.type === "project.update_posted")).toBe(
    true,
  )
  await archiveProject(f.db, f)
  expect(
    (await listNotifications(f.db, lead.actor)).items.map((n) => n.id),
  ).toEqual(original.map((n) => n.id))
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  expect(
    (await listNotifications(f.db, lead.actor)).items.map((n) => n.event),
  ).toEqual(original.map((n) => n.event))
})

test("webhook registration rejects trashed project with the literal project error", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  await expect(
    createWebhook(f.db, {
      ...f,
      url: "https://example.com/hook",
      env: {
        ENV: "test",
        BETTER_AUTH_SECRET: "synthetic-test-secret-32-characters",
      },
    }),
  ).rejects.toMatchObject({ key: "errors.project.deleted" })
  expect(await f.db.query.webhook.findMany()).toHaveLength(0)
})

test("attachment writers reject trashed project as NOT_FOUND and preserve uploads", async () => {
  const f = await fixture()
  const data = new Uint8Array([42])
  const input = {
    byteSize: 1,
    filename: "fixture.bin",
    mediaType: "application/octet-stream",
    sha256: createHash("sha256").update(data).digest("hex"),
    target: { type: "project" as const, id: f.projectId },
  }
  const upload = await beginAttachment(f.db, f.actor, input)
  await putAttachmentChunk(f.db, f.actor, {
    attachmentId: upload.id,
    data,
    index: 0,
  })
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const before = await f.db.query.attachment.findMany()
  for (const write of [
    () => beginAttachment(f.db, f.actor, input),
    () =>
      putAttachmentChunk(f.db, f.actor, {
        attachmentId: upload.id,
        data,
        index: 0,
      }),
    () => completeAttachment(f.db, f.actor, { attachmentId: upload.id }),
    () => cancelAttachmentUpload(f.db, f.actor, { attachmentId: upload.id }),
  ])
    await expect(write()).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
  expect(await f.db.query.attachment.findMany()).toEqual(before)
  expect(await f.db.query.attachmentChunk.findMany()).toHaveLength(1)
})

test("initiative unlink refuses trashed project and retains the link for restore", async () => {
  const f = await fixture()
  const ini = await createInitiative(f.db, {
    actor: f.actor,
    name: "Keep link",
  })
  await linkInitiativeProject(f.db, { ...f, initiativeId: ini.id })
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  await expect(
    unlinkInitiativeProject(f.db, { ...f, initiativeId: ini.id }),
  ).rejects.toMatchObject({ key: "errors.project.deleted" })
  expect(await f.db.query.initiativeProject.findMany()).toHaveLength(1)
})

test("project milestone clears refuses trashed project without new events", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const before = await f.db.select().from(activityEvent)
  await expect(recordProjectMilestoneClears(f.db, f)).rejects.toMatchObject({
    key: "errors.project.deleted",
  })
  expect(await f.db.select().from(activityEvent)).toEqual(before)
})

test("document milestone target refuses trashed parent for create and link", async () => {
  const f = await fixture()
  const m = await createMilestone(f.db, { ...f, name: "Document target" })
  const doc = await createArtifact(f.db, f.actor, {
    kind: "spec",
    title: "Existing",
  })
  await archiveProject(f.db, f)
  const target = { type: "milestone" as const, id: m.id }
  await linkArtifact(f.db, f.actor, { artifactId: doc.id, target })
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  for (const write of [
    () =>
      createArtifact(f.db, f.actor, {
        kind: "spec",
        title: "Refused",
        links: [{ target }],
      }),
    () => linkArtifact(f.db, f.actor, { artifactId: doc.id, target }),
  ])
    await expect(write()).rejects.toMatchObject({
      key: "errors.project.deleted",
    })
  expect((await listArtifacts(f.db, f.actor)).items).toHaveLength(1)
})

async function issueDraftFixture() {
  const f = await fixture()
  const run = await startAgentRun(f.db, f.actor, {
    contextType: "project",
    contextId: f.projectId,
    provider: "fake",
    model: "fake",
    prompt: "Draft issue",
  })
  const draft = await proposeDraft(f.db, {
    run,
    kind: "issue.create",
    payload: { teamId: f.teamId, title: "Draft issue" },
  })
  return { ...f, draft }
}

test("draft issue context trash refuses retries without issues, sequence or events", async () => {
  const f = await issueDraftFixture()
  // Isolate the run context guard from the recorded-target guard (legacy draft).
  await f.db
    .update(agentDraft)
    .set({ targetType: null, targetId: null })
    .where(eq(agentDraft.id, f.draft.id))
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const before = {
    issues: await f.db.select().from(issue),
    teams: await f.db.select().from(team),
    events: await f.db.select().from(activityEvent),
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      applyDraft(f.db, f.actor, { draftId: f.draft.id }),
    ).rejects.toMatchObject({ key: "errors.project.deleted" })
    expect({
      issues: await f.db.select().from(issue),
      teams: await f.db.select().from(team),
      events: await f.db.select().from(activityEvent),
    }).toEqual(before)
    expect(
      await f.db.query.agentDraft.findFirst({
        where: eq(agentDraft.id, f.draft.id),
      }),
    ).toMatchObject({ status: "pending" })
  }
})

test("live draft issue is born in project with one creation and project event", async () => {
  const f = await issueDraftFixture()
  const applied = await applyDraft(f.db, f.actor, { draftId: f.draft.id })
  expect(
    await f.db.query.issue.findFirst({
      where: eq(issue.id, applied.appliedRecordId ?? ""),
    }),
  ).toMatchObject({ projectId: f.projectId })
  const events = await f.db.select().from(activityEvent)
  for (const type of ["issue.created", "issue.project_changed"])
    expect(
      events.filter(
        (e) => e.type === type && e.targetId === applied.appliedRecordId,
      ),
    ).toHaveLength(1)
})

test("draft project target stays pending in trash and applies after restore", async () => {
  const f = await issueDraftFixture()
  await archiveProject(f.db, f)
  await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  const before = await f.db.select().from(activityEvent)
  await expect(
    applyDraft(f.db, f.actor, { draftId: f.draft.id }),
  ).rejects.toMatchObject({ key: "errors.draft.notFound" })
  expect(
    await f.db.query.agentDraft.findFirst({
      where: eq(agentDraft.id, f.draft.id),
    }),
  ).toMatchObject({ status: "pending" })
  expect(await f.db.select().from(activityEvent)).toEqual(before)
  await restoreProject(f.db, f)
  expect(
    await applyDraft(f.db, f.actor, { draftId: f.draft.id }),
  ).toMatchObject({ status: "applied" })
})

test.each(["project", "milestone"] as const)(
  "unlink %s trash preserves link, timestamp and events; content stays editable",
  async (type) => {
    const f = await fixture()
    const m = await createMilestone(f.db, { ...f, name: "Linked" })
    const doc = await createArtifact(f.db, f.actor, {
      kind: "spec",
      title: "Linked doc",
      links: [
        { target: { type, id: type === "project" ? f.projectId : m.id } },
      ],
    })
    const link = (await getArtifact(f.db, f.actor, doc.id)).links[0]
    if (!link) throw new Error("Missing fixture link")
    const member = await seedMember(f.db, {
      workspaceId: f.workspaceId,
      role: "member",
    })
    await archiveProject(f.db, f)
    await trashProject(f.db, { ...f, expectedIssueCount: 0 })
    const before = {
      docs: await f.db.select().from(artifact),
      links: await f.db.select().from(artifactLink),
      events: await f.db.select().from(activityEvent),
    }
    // No batch is allowed when the preflight already knows the project is trash.
    let batches = 0
    const observed = beforeFirstBatch(f.db, async () => {
      batches++
    })
    await expect(
      unlinkArtifact(observed, member.actor, {
        artifactId: doc.id,
        linkId: link.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.deleted" })
    expect(batches).toBe(0)
    expect({
      docs: await f.db.select().from(artifact),
      links: await f.db.select().from(artifactLink),
      events: await f.db.select().from(activityEvent),
    }).toEqual(before)
    await updateArtifact(f.db, member.actor, {
      artifactId: doc.id,
      expectedVersion: doc.currentVersion,
      bodyMarkdown: "Editable in trash",
    })
    expect((await getArtifact(f.db, member.actor, doc.id)).bodyMarkdown).toBe(
      "Editable in trash",
    )
    await restoreProject(f.db, f)
    expect(
      (await getArtifact(f.db, member.actor, doc.id)).links.map((l) => l.id),
    ).toEqual([link.id])
    await unlinkArtifact(f.db, member.actor, {
      artifactId: doc.id,
      linkId: link.id,
    })
    expect((await getArtifact(f.db, member.actor, doc.id)).links).toHaveLength(
      0,
    )
  },
)

test.each([false, true])(
  "unlink orphan milestone succeeds with project trash=%s",
  async (trashed) => {
    const f = await fixture()
    const m = await createMilestone(f.db, { ...f, name: "Deleted target" })
    const doc = await createArtifact(f.db, f.actor, {
      kind: "spec",
      title: "Orphan link",
      links: [{ target: { type: "milestone", id: m.id } }],
    })
    const link = (await getArtifact(f.db, f.actor, doc.id)).links[0]
    if (!link) throw new Error("Missing fixture link")
    await deleteMilestone(f.db, { ...f, milestoneId: m.id })
    expect(await f.db.query.milestone.findFirst()).toBeUndefined()
    if (trashed) {
      await archiveProject(f.db, f)
      await trashProject(f.db, { ...f, expectedIssueCount: 0 })
    }
    expect(await f.db.query.artifactLink.findFirst()).toMatchObject({
      id: link.id,
    })
    const before = await f.db.select().from(activityEvent)
    const member = await seedMember(f.db, {
      role: "member",
      workspaceId: f.workspaceId,
    })
    await unlinkArtifact(f.db, member.actor, {
      artifactId: doc.id,
      linkId: link.id,
    })
    expect(await f.db.select().from(artifactLink)).toEqual([])
    const added = (await f.db.select().from(activityEvent)).filter(
      (e) => !before.some((b) => b.id === e.id),
    )
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({
      type: "artifact.unlinked",
      targetId: doc.id,
    })
  },
)
