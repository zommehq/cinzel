import { and, eq } from "drizzle-orm"
import { expect, test } from "vitest"
import {
  INTAKE_CLARIFICATION_TEXT_MAX,
  INTAKE_DECLINE_REASON_MAX,
  INTAKE_MARKDOWN_MAX,
  INTAKE_TITLE_MAX,
} from "@/lib/intake-fields"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createIntake } from "@/server/commands/intake"
import { createProject } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import { createTeam } from "@/server/commands/workspace"
import {
  activityEvent,
  initiative,
  issue,
  milestone,
  project,
  team,
} from "@/server/db/schema"
import {
  MCP_TOOLS,
  type McpActor,
  type McpTool,
  type McpToolResult,
  runTool,
  toolNamesForActor,
} from "@/server/mcp-tools"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"

// The intake area is fully key-writable since the operator decision
// 2026-10-02 ("Liberar tudo"): create_intake included. The in-app assistant
// still acts as the session's human and only proposes drafts.

const byId = (id: string): McpTool => {
  const found = MCP_TOOLS.find((item) => item.id === id)
  if (!found) throw new Error(`unknown tool ${id}`)
  return found
}

function agentOf(actor: WorkspaceActor, scopes: ApiScope[]): McpActor {
  return {
    ...actor,
    credentialId: "key_agent",
    kind: "ai_agent",
    scopes,
  }
}

function ctxOf(agent: McpActor, db: AppDatabase) {
  return { actor: agent, db }
}

/** The payload of a tool result, typed at the call site. */
function content<T>(result: McpToolResult): T {
  return result.structuredContent as T
}

type IntakeItem = { id: string; status: string; snoozeExpired: boolean }
type IntakeView = {
  id: string
  origin: string
  status: string
  title?: string
  capturedBy: { kind: string }
  declineReason?: string | null
  duplicateOfIntakeId?: string | null
  snoozedUntil?: Date | null
  snoozeExpired: boolean
  clarifications: Array<{
    id: string
    question: string
    response: string | null
  }>
  promotion: { navigationPath: string | null; targetId: string } | null
}
type PromotionView = {
  navigationPath: string
  targetId: string
  targetType: string
}
type ErrorView = { code: string; key?: string }

async function seedWorkspace(db: AppDatabase) {
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const agent = agentOf(member.actor, ["intakes:read", "intakes:write"])
  return { agent, member, owner }
}

async function seedIntake(
  db: AppDatabase,
  owner: WorkspaceActor,
  teamId: string,
  title: string,
  extra: { context?: string; expectedOutcome?: string; now?: Date } = {},
) {
  return createIntake(db, {
    actor: owner,
    teamId,
    title,
    ...extra,
  })
}

const READ_WRITE_SCOPES: ApiScope[] = ["intakes:read", "intakes:write"]
const WRITE_TOOLS = [
  "create_intake",
  "decline_intake",
  "mark_intake_duplicate",
  "promote_intake",
  "request_intake_clarification",
  "respond_intake_clarification",
  "resume_intake",
  "snooze_intake",
]

test("intakes:read exposes exactly list and get; intakes:write the eight writes", () => {
  const ownerActor: WorkspaceActor = {
    email: "a",
    kind: "human",
    role: "owner",
    userId: "u",
    workspaceId: "w",
  }
  expect(toolNamesForActor(agentOf(ownerActor, ["intakes:read"]))).toEqual([
    "get_intake",
    "list_intakes",
  ])
  expect(toolNamesForActor(agentOf(ownerActor, ["intakes:write"]))).toEqual(
    [...WRITE_TOOLS].sort(),
  )
  expect(
    toolNamesForActor(agentOf(ownerActor, READ_WRITE_SCOPES)).sort(),
  ).toEqual([...["get_intake", "list_intakes"], ...WRITE_TOOLS].sort())
  expect(
    toolNamesForActor(agentOf(ownerActor, ["workspace:read"])),
  ).not.toContain("list_intakes")
  expect(byId("list_intakes").scope).toBe("intakes:read")
  expect(byId("get_intake").scope).toBe("intakes:read")
  for (const id of WRITE_TOOLS) expect(byId(id).scope).toBe("intakes:write")
})

test("intake input schemas mirror the server functions and the command limits", () => {
  const question = byId("request_intake_clarification").input
  expect(question.safeParse({ intakeId: "  ", question: "x" }).success).toBe(
    false,
  )
  expect(question.safeParse({ intakeId: "i1", question: "   " }).success).toBe(
    false,
  )
  expect(
    question.safeParse({
      intakeId: "i1",
      question: "x".repeat(INTAKE_CLARIFICATION_TEXT_MAX),
    }).success,
  ).toBe(true)
  expect(
    question.safeParse({
      intakeId: "i1",
      question: "x".repeat(INTAKE_CLARIFICATION_TEXT_MAX + 1),
    }).success,
  ).toBe(false)
  const response = byId("respond_intake_clarification").input
  expect(
    response.safeParse({
      clarificationId: "c1",
      intakeId: "i1",
      response: "x".repeat(INTAKE_CLARIFICATION_TEXT_MAX + 1),
    }).success,
  ).toBe(false)
  const reason = byId("decline_intake").input
  expect(reason.safeParse({ intakeId: "i1", reason: "   " }).success).toBe(
    false,
  )
  expect(
    reason.safeParse({
      intakeId: "i1",
      reason: "x".repeat(INTAKE_DECLINE_REASON_MAX),
    }).success,
  ).toBe(true)
  const snooze = byId("snooze_intake").input
  expect(
    snooze.safeParse({ intakeId: "i1", snoozedUntil: "2026-10-03T12:00:00Z" })
      .success,
  ).toBe(true)
  expect(
    snooze.safeParse({ intakeId: "i1", snoozedUntil: "tomorrow" }).success,
  ).toBe(false)
  const promote = byId("promote_intake").input
  expect(
    promote.safeParse({ intakeId: "i1", targetType: "epic" }).success,
  ).toBe(false)
  expect(
    promote.safeParse({ intakeId: "i1", targetType: "issue", surprise: true })
      .success,
  ).toBe(false)
  expect(
    promote.safeParse({
      intakeId: "i1",
      name: "N",
      projectId: "p1",
      targetType: "milestone",
      description: "D",
      title: "T",
    }).success,
  ).toBe(true)
  const list = byId("list_intakes").input
  expect(list.safeParse({ teamId: "" }).success).toBe(false)
  expect(list.safeParse({ teamId: "t1", surprise: true }).success).toBe(false)
  const create = byId("create_intake").input
  expect(create.safeParse({ teamId: "t1", title: "   " }).success).toBe(false)
  expect(
    create.safeParse({ teamId: "t1", title: "x".repeat(INTAKE_TITLE_MAX) })
      .success,
  ).toBe(true)
  expect(
    create.safeParse({
      teamId: "t1",
      title: "x".repeat(INTAKE_TITLE_MAX + 1),
    }).success,
  ).toBe(false)
  expect(create.safeParse({ teamId: "", title: "x" }).success).toBe(false)
  expect(
    create.safeParse({
      context: "x".repeat(INTAKE_MARKDOWN_MAX + 1),
      teamId: "t1",
      title: "x",
    }).success,
  ).toBe(false)
  expect(
    create.safeParse({
      expectedOutcome: "x".repeat(INTAKE_MARKDOWN_MAX),
      teamId: "t1",
      title: "x",
    }).success,
  ).toBe(true)
  expect(
    create.safeParse({ context: "c", teamId: "t1", title: "x", surprise: true })
      .success,
  ).toBe(false)
})

test("create_intake writes through createIntake with the ai_agent actor and is workspace-scoped", async () => {
  const db = createMemoryDb()
  const { agent, owner } = await seedWorkspace(db)

  const created = await runTool(byId("create_intake"), ctxOf(agent, db), {
    context: "  The context  ",
    expectedOutcome: "The outcome",
    teamId: owner.teamId,
    title: "  Captured by the agent  ",
  })
  const createdView = content<
    IntakeView & {
      createdByUserId: string
      origin: string
    }
  >(created)
  expect(createdView.status).toBe("open")
  expect(createdView.title).toBe("Captured by the agent")
  // Direct capture keeps the `human` provenance; the acting agent is the
  // audit trail (asserted below) and the key's user owns the row.
  expect(createdView.origin).toBe("human")
  expect(createdView.createdByUserId).toBe(agent.userId)

  const events = await db
    .select({
      actorCredentialId: activityEvent.actorCredentialId,
      actorKind: activityEvent.actorKind,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(eq(activityEvent.targetId, createdView.id))
  expect(events).toHaveLength(1)
  expect(events[0]).toEqual({
    actorCredentialId: "key_agent",
    actorKind: "ai_agent",
    type: "intake.created",
  })

  // It shows up in the team's queue and in get_intake.
  const listed = content<{ items: IntakeItem[] }>(
    await runTool(byId("list_intakes"), ctxOf(agent, db), {
      teamId: owner.teamId,
    }),
  )
  expect(listed.items).toHaveLength(1)
  expect(listed.items[0].id).toBe(createdView.id)

  // A team from another workspace is out of reach.
  const otherOwner = await seedOwner(db)
  const foreign = await runTool(byId("create_intake"), ctxOf(agent, db), {
    teamId: otherOwner.teamId,
    title: "Elsewhere",
  })
  expect(content<ErrorView>(foreign)).toEqual({
    code: "NOT_FOUND",
    key: "errors.common.notFound",
  })

  // A key without the write scope cannot even see the tool.
  const reader = agentOf({ ...owner.actor }, ["intakes:read"])
  expect(toolNamesForActor(reader)).not.toContain("create_intake")
})

test("list_intakes and get_intake read through the commands, scoped to the workspace and team", async () => {
  const db = createMemoryDb()
  const { agent, owner } = await seedWorkspace(db)
  const first = await seedIntake(db, owner.actor, owner.teamId, "First", {
    now: new Date("2026-09-28T12:00:00.000Z"),
  })
  const second = await seedIntake(db, owner.actor, owner.teamId, "Second", {
    now: new Date("2026-09-28T12:00:01.000Z"),
  })

  const listed = await runTool(byId("list_intakes"), ctxOf(agent, db), {
    teamId: owner.teamId,
  })
  const items = content<{ items: IntakeItem[] }>(listed).items
  expect(items.map((row) => row.id)).toEqual([second.id, first.id])
  expect(items[0].status).toBe("open")
  expect(items[0].snoozeExpired).toBe(false)

  const detail = content<IntakeView>(
    await runTool(byId("get_intake"), ctxOf(agent, db), { intakeId: first.id }),
  )
  expect(detail.title).toBe("First")
  expect(detail.status).toBe("open")
  expect(detail.capturedBy).toEqual({ kind: "human" })
  expect(detail.clarifications).toEqual([])
  expect(detail.promotion).toBeNull()

  // An intake captured directly by the keyed agent keeps the `human`
  // origin (the 0023 CHECK) but get_intake surfaces the capturing actor
  // from the activity data.
  const agentIntake = content<IntakeView>(
    await runTool(byId("create_intake"), ctxOf(agent, db), {
      teamId: owner.teamId,
      title: "Captured by the key",
    }),
  )
  const agentDetail = content<IntakeView>(
    await runTool(byId("get_intake"), ctxOf(agent, db), {
      intakeId: agentIntake.id,
    }),
  )
  expect(agentDetail.origin).toBe("human")
  expect(agentDetail.capturedBy).toEqual({ kind: "ai_agent" })
  // The create_intake return (the fresh detail) carries it too.
  expect(agentIntake.capturedBy).toEqual({ kind: "ai_agent" })

  const qa = await createTeam(db, { actor: owner.actor, key: "QA", name: "QA" })
  const empty = await runTool(byId("list_intakes"), ctxOf(agent, db), {
    teamId: qa.id,
  })
  expect(content<{ items: IntakeItem[] }>(empty).items).toEqual([])

  const otherOwner = await seedOwner(db)
  const foreign = await seedIntake(
    db,
    otherOwner.actor,
    otherOwner.teamId,
    "Elsewhere",
  )
  const miss = await runTool(byId("get_intake"), ctxOf(agent, db), {
    intakeId: foreign.id,
  })
  expect(miss.structuredContent).toEqual({
    code: "NOT_FOUND",
    key: "errors.common.notFound",
  })
  const otherList = await runTool(byId("list_intakes"), ctxOf(agent, db), {
    teamId: otherOwner.teamId,
  })
  expect(content<{ items: IntakeItem[] }>(otherList).items).toEqual([])
})

test("request and respond of a clarification move the intake open -> needs_info -> open", async () => {
  const db = createMemoryDb()
  const { agent, owner } = await seedWorkspace(db)
  const seed = await seedIntake(db, owner.actor, owner.teamId, "Needs info")

  const requested = await runTool(
    byId("request_intake_clarification"),
    ctxOf(agent, db),
    { intakeId: seed.id, question: "Who owns the target platform?" },
  )
  const requestedView = content<IntakeView>(requested)
  expect(requestedView.status).toBe("needs_info")
  const question = requestedView.clarifications[0]
  expect(question.question).toBe("Who owns the target platform?")

  const events = await db
    .select({ actorKind: activityEvent.actorKind })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, seed.id),
        eq(activityEvent.type, "intake.clarification_requested"),
      ),
    )
  expect(events).toHaveLength(1)
  expect(events[0].actorKind).toBe("ai_agent")

  const answered = await runTool(
    byId("respond_intake_clarification"),
    ctxOf(agent, db),
    {
      clarificationId: question.id,
      intakeId: seed.id,
      response: "The platform team.",
    },
  )
  const answeredView = content<IntakeView>(answered)
  expect(answeredView.status).toBe("open")
  expect(answeredView.clarifications[0].response).toBe("The platform team.")
  const answeredEvents = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, seed.id),
        eq(activityEvent.type, "intake.clarification_answered"),
      ),
    )
  expect(answeredEvents).toHaveLength(1)

  // Answering the same question twice fails: it is no longer the newest
  // unanswered clarification.
  const stale = await runTool(
    byId("respond_intake_clarification"),
    ctxOf(agent, db),
    {
      clarificationId: question.id,
      intakeId: seed.id,
      response: "Again?",
    },
  )
  expect(stale.structuredContent).toEqual({
    code: "CONFLICT",
    key: "errors.common.conflict",
  })

  // A second question exists now; the first (answered) one is out of reach.
  const secondQuestion = await runTool(
    byId("request_intake_clarification"),
    ctxOf(agent, db),
    { intakeId: seed.id, question: "Second question" },
  )
  expect(content<IntakeView>(secondQuestion).status).toBe("needs_info")
  const outOfOrder = await runTool(
    byId("respond_intake_clarification"),
    ctxOf(agent, db),
    {
      clarificationId: question.id,
      intakeId: seed.id,
      response: "Old answer",
    },
  )
  expect(content<ErrorView>(outOfOrder).code).toBe("CONFLICT")
})

test("snooze_intake and resume_intake guard their statuses and the future bound", async () => {
  const db = createMemoryDb()
  const { agent, owner } = await seedWorkspace(db)
  const seed = await seedIntake(db, owner.actor, owner.teamId, "Snoozable")
  const future = new Date(Date.now() + 3_600_000).toISOString()

  const snoozed = await runTool(byId("snooze_intake"), ctxOf(agent, db), {
    intakeId: seed.id,
    snoozedUntil: future,
  })
  const snoozedView = content<IntakeView>(snoozed)
  expect(snoozedView.status).toBe("snoozed")
  expect(snoozedView.snoozeExpired).toBe(false)

  const past = await runTool(byId("snooze_intake"), ctxOf(agent, db), {
    intakeId: seed.id,
    snoozedUntil: new Date(Date.now() - 3_600_000).toISOString(),
  })
  expect(past.structuredContent).toEqual({
    code: "VALIDATION",
    key: "errors.intake.snoozeMustBeFuture",
  })

  const resumed = await runTool(byId("resume_intake"), ctxOf(agent, db), {
    intakeId: seed.id,
  })
  const resumedView = content<IntakeView>(resumed)
  expect(resumedView.status).toBe("open")
  expect(resumedView.snoozedUntil).toBeNull()

  const openResume = await runTool(byId("resume_intake"), ctxOf(agent, db), {
    intakeId: seed.id,
  })
  expect(openResume.structuredContent).toEqual({
    code: "CONFLICT",
    key: "errors.common.conflict",
  })
  const openResumeEvents = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, seed.id),
        eq(activityEvent.type, "intake.resumed"),
      ),
    )
  expect(openResumeEvents).toHaveLength(1)

  // Snoozing a needs_info intake is a conflict, not a silent change.
  const needsInfo = await seedIntake(db, owner.actor, owner.teamId, "Info2")
  await runTool(byId("request_intake_clarification"), ctxOf(agent, db), {
    intakeId: needsInfo.id,
    question: "Blocked on info",
  })
  const wrongStatus = await runTool(byId("snooze_intake"), ctxOf(agent, db), {
    intakeId: needsInfo.id,
    snoozedUntil: future,
  })
  expect(content<ErrorView>(wrongStatus).code).toBe("CONFLICT")
})

test("decline_intake and mark_intake_duplicate write through the commands", async () => {
  const db = createMemoryDb()
  const { agent, owner } = await seedWorkspace(db)

  const declined = await runTool(byId("decline_intake"), ctxOf(agent, db), {
    intakeId: (await seedIntake(db, owner.actor, owner.teamId, "Skip")).id,
    reason: "  Out of scope for now.  ",
  })
  const declinedView = content<IntakeView>(declined)
  expect(declinedView.status).toBe("declined")
  expect(declinedView.declineReason).toBe("Out of scope for now.")
  const declinedEvents = await db
    .select({ actorKind: activityEvent.actorKind })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, declinedView.id),
        eq(activityEvent.type, "intake.declined"),
      ),
    )
  expect(declinedEvents).toHaveLength(1)
  expect(declinedEvents[0].actorKind).toBe("ai_agent")

  // A snoozed intake cannot be declined (only open / needs_info).
  const snoozed = await seedIntake(db, owner.actor, owner.teamId, "Later")
  await runTool(byId("snooze_intake"), ctxOf(agent, db), {
    intakeId: snoozed.id,
    snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
  })
  const wrongStatus = await runTool(byId("decline_intake"), ctxOf(agent, db), {
    intakeId: snoozed.id,
    reason: "No more",
  })
  expect(content<ErrorView>(wrongStatus).code).toBe("CONFLICT")

  const a = await seedIntake(db, owner.actor, owner.teamId, "Duplicate A")
  const b = await seedIntake(db, owner.actor, owner.teamId, "Duplicate B")
  const marked = await runTool(
    byId("mark_intake_duplicate"),
    ctxOf(agent, db),
    {
      duplicateOfIntakeId: b.id,
      intakeId: a.id,
    },
  )
  const markedView = content<IntakeView>(marked)
  expect(markedView.status).toBe("duplicate")
  expect(markedView.duplicateOfIntakeId).toBe(b.id)
  const duplicateEvents = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, a.id),
        eq(activityEvent.type, "intake.duplicate"),
      ),
    )
  expect(duplicateEvents).toHaveLength(1)

  // Self-duplication needs a fresh open intake: a is already a duplicate.
  const selfSource = await seedIntake(db, owner.actor, owner.teamId, "Self")
  const self = await runTool(byId("mark_intake_duplicate"), ctxOf(agent, db), {
    duplicateOfIntakeId: selfSource.id,
    intakeId: selfSource.id,
  })
  expect(self.structuredContent).toEqual({
    code: "VALIDATION",
    key: "errors.intake.duplicateSelf",
  })

  // The canonical must live in the same team (and workspace).
  const qa = await createTeam(db, { actor: owner.actor, key: "QA", name: "QA" })
  const otherTeam = await seedIntake(db, owner.actor, qa.id, "In QA")
  const crossSource = await seedIntake(db, owner.actor, owner.teamId, "Cross")
  const crossTeam = await runTool(
    byId("mark_intake_duplicate"),
    ctxOf(agent, db),
    { duplicateOfIntakeId: otherTeam.id, intakeId: crossSource.id },
  )
  expect(crossTeam.structuredContent).toEqual({
    code: "NOT_FOUND",
    key: "errors.common.notFound",
  })

  const c = await seedIntake(db, owner.actor, owner.teamId, "Duplicate C")
  await runTool(byId("mark_intake_duplicate"), ctxOf(agent, db), {
    duplicateOfIntakeId: b.id,
    intakeId: c.id,
  })
  const canonicalAlreadyDuplicate = await runTool(
    byId("mark_intake_duplicate"),
    ctxOf(agent, db),
    { duplicateOfIntakeId: a.id, intakeId: b.id },
  )
  expect(content<ErrorView>(canonicalAlreadyDuplicate).code).toBe("CONFLICT")
})

test("promote_intake covers initiative, project, milestone and issue with the command's input union", async () => {
  const db = createMemoryDb()
  const { agent, owner } = await seedWorkspace(db)

  const initiativeIntake = await seedIntake(
    db,
    owner.actor,
    owner.teamId,
    "To initiative",
    {
      context: "The context says",
      expectedOutcome: "the outcome expects",
    },
  )
  const toInitiative = await runTool(byId("promote_intake"), ctxOf(agent, db), {
    intakeId: initiativeIntake.id,
    name: "Initiative from intake",
    targetType: "initiative",
  })
  const toInitiativeView = content<PromotionView>(toInitiative)
  expect(toInitiativeView.targetType).toBe("initiative")
  const initiativeId = toInitiativeView.targetId
  expect(toInitiativeView.navigationPath).toBe(`/initiatives/${initiativeId}`)
  const [initiativeRow] = await db
    .select()
    .from(initiative)
    .where(eq(initiative.id, initiativeId))
  expect(initiativeRow.name).toBe("Initiative from intake")
  expect(initiativeRow.ownerUserId).toBe(agent.userId)
  expect(initiativeRow.description).toBe(
    "The context says\n\nthe outcome expects",
  )

  const promotedView = content<
    IntakeView & {
      promotion: { navigationPath: string | null; targetId: string }
    }
  >(
    await runTool(byId("get_intake"), ctxOf(agent, db), {
      intakeId: initiativeIntake.id,
    }),
  )
  expect(promotedView.status).toBe("promoted")
  expect(promotedView.promotion.targetId).toBe(initiativeId)
  expect(promotedView.promotion.navigationPath).toBe(
    `/initiatives/${initiativeId}`,
  )
  const promotedEvents = await db
    .select({ actorKind: activityEvent.actorKind })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, initiativeIntake.id),
        eq(activityEvent.type, "intake.promoted"),
      ),
    )
  expect(promotedEvents).toHaveLength(1)
  expect(promotedEvents[0].actorKind).toBe("ai_agent")

  const toProject = await runTool(byId("promote_intake"), ctxOf(agent, db), {
    intakeId: (await seedIntake(db, owner.actor, owner.teamId, "To project"))
      .id,
    name: "Project from intake",
    targetType: "project",
  })
  const toProjectView = content<PromotionView>(toProject)
  const projectId = toProjectView.targetId
  expect(toProjectView.navigationPath).toBe(`/projects/${projectId}`)
  const [projectRow] = await db
    .select()
    .from(project)
    .where(eq(project.id, projectId))
  expect(projectRow.name).toBe("Project from intake")
  expect(projectRow.primaryTeamId).toBe(owner.teamId)
  expect(projectRow.leadUserId).toBeNull()

  const standalone = await createProject(db, {
    actor: owner.actor,
    name: "Standalone project",
    primaryTeamId: owner.teamId,
  })
  const toMilestone = await runTool(byId("promote_intake"), ctxOf(agent, db), {
    intakeId: (await seedIntake(db, owner.actor, owner.teamId, "To milestone"))
      .id,
    name: "Milestone from intake",
    projectId: standalone.id,
    targetType: "milestone",
  })
  const toMilestoneView = content<PromotionView>(toMilestone)
  const milestoneId = toMilestoneView.targetId
  expect(toMilestoneView.navigationPath).toBe(`/projects/${standalone.id}`)
  const [milestoneRow] = await db
    .select()
    .from(milestone)
    .where(eq(milestone.id, milestoneId))
  expect(milestoneRow.name).toBe("Milestone from intake")
  expect(milestoneRow.projectId).toBe(standalone.id)
  const milestoneWithoutProject = await runTool(
    byId("promote_intake"),
    ctxOf(agent, db),
    {
      intakeId: (await seedIntake(db, owner.actor, owner.teamId, "No project"))
        .id,
      name: "No project",
      targetType: "milestone",
    },
  )
  expect(milestoneWithoutProject.structuredContent).toEqual({
    code: "VALIDATION",
    key: "errors.milestone.projectRequired",
  })
  const milestoneUnknownProject = await runTool(
    byId("promote_intake"),
    ctxOf(agent, db),
    {
      intakeId: (
        await seedIntake(db, owner.actor, owner.teamId, "Unknown project")
      ).id,
      projectId: "missing-project",
      targetType: "milestone",
    },
  )
  expect(milestoneUnknownProject.structuredContent).toEqual({
    code: "NOT_FOUND",
    key: "errors.project.notFound",
  })

  const toIssue = await runTool(byId("promote_intake"), ctxOf(agent, db), {
    intakeId: (await seedIntake(db, owner.actor, owner.teamId, "To issue")).id,
    title: "Issue from intake",
    targetType: "issue",
  })
  const toIssueView = content<PromotionView>(toIssue)
  const issueId = toIssueView.targetId
  expect(toIssueView.navigationPath).toBe(`/issues/${issueId}`)
  const [issueRow] = await db.select().from(issue).where(eq(issue.id, issueId))
  expect(issueRow.title).toBe("Issue from intake")
  expect(issueRow.teamId).toBe(owner.teamId)
  const [teamRow] = await db
    .select()
    .from(team)
    .where(eq(team.id, owner.teamId))
  expect(issueRow.key).toBe(`${teamRow.key}-${teamRow.issueSequence}`)

  // Guards: a declined intake cannot be promoted, and a promotion happens once.
  const declined = await seedIntake(db, owner.actor, owner.teamId, "To decline")
  await runTool(byId("decline_intake"), ctxOf(agent, db), {
    intakeId: declined.id,
    reason: "Not now",
  })
  const wrongStatus = await runTool(byId("promote_intake"), ctxOf(agent, db), {
    intakeId: declined.id,
    targetType: "project",
  })
  expect(content<ErrorView>(wrongStatus).code).toBe("CONFLICT")
  const twice = await runTool(byId("promote_intake"), ctxOf(agent, db), {
    intakeId: initiativeIntake.id,
    targetType: "project",
  })
  expect(content<ErrorView>(twice).code).toBe("CONFLICT")
})
