import { eq } from "drizzle-orm"
import { expect, test } from "vitest"
import { formatMention } from "@/lib/mentions"
import { user } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { createAgent, updateAgent } from "./agent-member"
import { createArtifact, getArtifact, listArtifacts } from "./artifact"
import {
  createInitiative,
  listInitiatives,
  listInitiativeUpdates,
  postInitiativeUpdate,
} from "./initiative"
import {
  addComment,
  assignIssue,
  createIssue,
  getIssue,
  listActivity,
  listComments,
  listIssues,
} from "./issue"
import { listNotifications } from "./notification"
import {
  createProject,
  getProject,
  listProjects,
  setIssueProject,
  updateProject,
} from "./project"
import { listProjectActivity } from "./project-activity"
import { listProjectUpdates, postProjectUpdate } from "./project-update"
import { createView, listViews } from "./view"
import { requireActor } from "./workspace"
import { listWorkspaceActivity } from "./workspace-activity"

test("read projections identify disabled agent authors separately from audit actor kind", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    name: "Hermes",
    role: "member",
    workspaceId: owner.workspaceId,
  })
  await db
    .update(user)
    .set({
      agentOwnerUserId: owner.userId,
      agentWorkspaceId: owner.workspaceId,
      kind: "agent",
    })
    .where(eq(user.id, member.userId))
  const actor = {
    ...member.actor,
    credentialId: "agent-key",
    kind: "ai_agent" as const,
  }
  const project = await createProject(db, { actor: owner.actor, name: "Core" })
  const issue = await createIssue(db, {
    actor,
    teamId: owner.teamId,
    title: "Agent issue",
  })
  await setIssueProject(db, { actor, issueId: issue.id, projectId: project.id })
  await assignIssue(db, {
    actor: owner.actor,
    assigneeUserId: member.userId,
    issueId: issue.id,
  })
  await addComment(db, {
    actor,
    body: formatMention({ userId: owner.userId, name: "Owner" }),
    issueId: issue.id,
  })
  await addComment(db, {
    actor: owner.actor,
    body: "Human control",
    issueId: issue.id,
  })
  const projectUpdate = await postProjectUpdate(db, {
    actor,
    body: "Update",
    health: "on_track",
    projectId: project.id,
  })
  const initiative = await createInitiative(db, {
    actor,
    name: "Agent initiative",
    ownerUserId: actor.userId,
  })
  await postInitiativeUpdate(db, {
    actor,
    body: "Update",
    health: "on_track",
    initiativeId: initiative.id,
  })
  await db.update(user).set({ banned: true }).where(eq(user.id, member.userId))
  const comments = await listComments(db, {
    actor: owner.actor,
    issueId: issue.id,
  })
  expect(comments[0]).toMatchObject({
    authorImage: null,
    authorKind: "agent",
    authorName: "Hermes",
  })
  expect(comments[1]).toMatchObject({
    authorKind: "human",
    authorName: "Owner",
  })
  const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
  expect(detail).toMatchObject({
    assigneeKind: "agent",
    assigneeName: "Hermes",
    createdByKind: "agent",
  })
  expect(
    (await listIssues(db, owner.actor)).find((row) => row.id === issue.id),
  ).toMatchObject({ assigneeKind: "agent" })
  const activity = await listActivity(db, {
    actor: owner.actor,
    issueId: issue.id,
  })
  expect(activity.find((row) => row.type === "issue.created")).toMatchObject({
    actorImage: null,
    actorUserKind: "agent",
    actorName: "Hermes",
  })
  const workspace = await listWorkspaceActivity(db, owner.actor, {})
  expect(
    workspace.items.find((row) => row.type === "issue.created")?.actor,
  ).toMatchObject({ kind: "ai_agent", userKind: "agent", name: "Hermes" })
  const projectFeed = await listProjectActivity(db, owner.actor, {
    projectId: project.id,
  })
  expect(
    projectFeed.find((row) => row.type === "issue.created")?.actor,
  ).toMatchObject({ image: null, userKind: "agent", name: "Hermes" })
  const projectUpdates = await listProjectUpdates(db, {
    actor: owner.actor,
    projectId: project.id,
  })
  expect(projectUpdates[0]?.author).toMatchObject({
    kind: "agent",
    image: null,
    name: "Hermes",
  })
  const projectDetail = await getProject(db, {
    actor: owner.actor,
    projectId: project.id,
  })
  expect(projectDetail.latestUpdate).toMatchObject({
    id: projectUpdate.id,
    author: { kind: "agent", image: null },
  })
  const initiativeUpdates = await listInitiativeUpdates(db, {
    actor: owner.actor,
    initiativeId: initiative.id,
  })
  expect(initiativeUpdates[0]?.author).toMatchObject({
    kind: "agent",
    image: null,
    name: "Hermes",
  })
  const notifications = await listNotifications(db, owner.actor)
  expect(
    notifications.items.find((row) => row.event.type === "issue.mentioned")
      ?.actor,
  ).toMatchObject({ image: null, kind: "agent", name: "Hermes" })
})

test("owner and lead summaries carry agent identity through existing joins after deactivation", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const agent = await createAgent(db, {
    actor: owner.actor,
    name: "Summary agent",
    image: "https://example.com/robot.png",
  })
  const project = await createProject(db, {
    actor: owner.actor,
    name: "Project",
  })
  await updateProject(db, {
    actor: owner.actor,
    projectId: project.id,
    leadUserId: agent.id,
  })
  const initiative = await createInitiative(db, {
    actor: owner.actor,
    name: "Initiative",
    ownerUserId: agent.id,
  })
  const document = await createArtifact(db, owner.actor, {
    title: "Document",
    kind: "doc",
    ownerUserId: agent.id,
  })
  const agentActor = await requireActor(db, {
    userId: agent.id,
    workspaceId: owner.workspaceId,
  })
  const view = await createView(db, {
    actor: agentActor,
    name: "View",
    query: {},
    visibility: "workspace",
  })
  await updateAgent(db, { actor: owner.actor, agentId: agent.id, banned: true })
  expect(
    (await listProjects(db, owner.actor)).find((row) => row.id === project.id),
  ).toMatchObject({
    leadKind: "agent",
    leadImage: agent.image,
    leadName: agent.name,
  })
  expect(
    (await listInitiatives(db, owner.actor)).find(
      (row) => row.id === initiative.id,
    ),
  ).toMatchObject({
    ownerKind: "agent",
    ownerImage: agent.image,
    ownerName: agent.name,
  })
  expect((await getArtifact(db, owner.actor, document.id)).owner).toMatchObject(
    { kind: "agent", image: agent.image, name: agent.name },
  )
  expect(
    (await listArtifacts(db, owner.actor)).items.find(
      (row) => row.id === document.id,
    )?.owner,
  ).toMatchObject({ kind: "agent", image: agent.image })
  expect(
    (await listViews(db, owner.actor)).find((row) => row.id === view.id)?.owner,
  ).toMatchObject({ kind: "agent", image: agent.image, name: agent.name })
})
