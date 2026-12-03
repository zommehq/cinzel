import { and, eq, inArray, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { INTAKE_MARKDOWN_MAX, INTAKE_TITLE_MAX } from "@/lib/intake-fields"
import {
  activityEvent,
  agentDraft,
  initiative,
  intake,
  intakeClarification,
  intakeClarificationResponse,
  intakePromotion,
  issue,
  milestone,
  notification,
  project,
  team,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { proposeDraft } from "./agent-draft"
import { startAgentRun } from "./agent-run"
import {
  applyIntakeDraft,
  createIntake,
  declineIntake,
  getIntake,
  listIntakes,
  markIntakeDuplicate,
  promoteIntake,
  requestIntakeClarification,
  respondToIntakeClarification,
  resumeIntake,
  snoozeIntake,
} from "./intake"
import { setNotificationPreference } from "./notification-preference"
import { createProject } from "./project"

function createIntakeReadGate() {
  let blocked = false
  let allowedReads = 0
  let intakeReads = 0
  const db = createMemoryDb({
    onQuery(query) {
      if (
        blocked &&
        /^\s*select\b/i.test(query) &&
        /\bfrom\s+["`]?intake["`]?\b/i.test(query)
      ) {
        intakeReads += 1
        if (intakeReads > allowedReads) {
          throw new Error("Intake reads are disabled in this test")
        }
      }
    },
  })
  return {
    allowReads(count: number) {
      allowedReads = count
      intakeReads = 0
      blocked = true
    },
    db,
    unblock() {
      blocked = false
    },
  }
}

import { createTeam } from "./workspace"

async function eventsForIntake(
  db: ReturnType<typeof createMemoryDb>,
  id: string,
) {
  return db
    .select()
    .from(activityEvent)
    .where(eq(activityEvent.targetId, id))
    .orderBy(activityEvent.createdAt, activityEvent.id)
}

describe("intake commands", () => {
  // Mutation captured: restoring the post-commit getIntake call makes this blocked-read create fail.
  test("returns the created Intake without reading it after the batch commits", async () => {
    const gate = createIntakeReadGate()
    const db = gate.db
    const owner = await seedOwner(db)
    gate.allowReads(0)
    const result = await createIntake(db, {
      actor: owner.actor,
      context: "Context",
      expectedOutcome: "Outcome",
      teamId: owner.teamId,
      title: "No post-commit read",
    })
    gate.unblock()

    expect(result).toMatchObject({
      clarifications: [],
      context: "Context",
      createdByUserId: owner.userId,
      declineReason: null,
      duplicateOfIntakeId: null,
      expectedOutcome: "Outcome",
      origin: "human",
      promotion: null,
      snoozeExpired: false,
      snoozedUntil: null,
      status: "open",
      teamId: owner.teamId,
      title: "No post-commit read",
      workspaceId: owner.workspaceId,
    })
    await expect(
      db.select().from(intake).where(eq(intake.id, result.id)),
    ).resolves.toHaveLength(1)
  })

  // Mutation captured: removing the Project promotion branch must leave no Project for that request.
  test("promotes once to each supported destination and reloads its persisted link", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const milestoneProject = await createProject(db, {
      actor: owner.actor,
      name: "Milestone parent",
      primaryTeamId: owner.teamId,
    })
    const cases = [
      {
        targetType: "initiative" as const,
        table: initiative,
        path: "/initiatives/",
      },
      { targetType: "project" as const, table: project, path: "/projects/" },
      { targetType: "issue" as const, table: issue, path: "/issues/" },
      {
        targetType: "milestone" as const,
        table: milestone,
        path: `/projects/${milestoneProject.id}`,
      },
    ]
    const targetIds: Partial<
      Record<"initiative" | "project" | "milestone" | "issue", string>
    > = {}

    for (const entry of cases) {
      const source = await createIntake(db, {
        actor: owner.actor,
        context: "Default context",
        expectedOutcome: "Default outcome",
        teamId: owner.teamId,
        title: `Promote ${entry.targetType}`,
      })
      const result = await promoteIntake(db, {
        actor: owner.actor,
        intakeId: source.id,
        name: `Target ${entry.targetType}`,
        title:
          entry.targetType === "issue"
            ? `Target ${entry.targetType}`
            : undefined,
        projectId:
          entry.targetType === "milestone" ? milestoneProject.id : undefined,
        targetType: entry.targetType,
      })
      expect(result.targetType).toBe(entry.targetType)
      expect(result.navigationPath).toBe(
        entry.targetType === "milestone"
          ? entry.path
          : `${entry.path}${result.targetId}`,
      )
      targetIds[entry.targetType] = result.targetId
      expect(
        await db
          .select()
          .from(entry.table)
          .where(eq(entry.table.id, result.targetId)),
      ).toHaveLength(1)
      await expect(
        getIntake(db, { actor: owner.actor, intakeId: source.id }),
      ).resolves.toMatchObject({
        promotion: {
          intakeId: source.id,
          targetId: result.targetId,
          targetType: entry.targetType,
          navigationPath:
            entry.targetType === "milestone"
              ? entry.path
              : `${entry.path}${result.targetId}`,
        },
        status: "promoted",
      })
      expect(
        (await eventsForIntake(db, source.id)).filter(
          (event) => event.type === "intake.promoted",
        ),
      ).toHaveLength(1)
    }

    expect(await db.select().from(intakePromotion)).toHaveLength(4)
    expect(await db.select().from(notification)).toEqual([])
    const [promotedInitiative] = await db
      .select()
      .from(initiative)
      .where(eq(initiative.id, targetIds.initiative ?? ""))
    expect(promotedInitiative).toMatchObject({
      description: "Default context\n\nDefault outcome",
      workspaceId: owner.workspaceId,
    })
    const [promotedProject] = await db
      .select()
      .from(project)
      .where(eq(project.id, targetIds.project ?? ""))
    expect(promotedProject).toMatchObject({
      description: "Default context\n\nDefault outcome",
      primaryTeamId: owner.teamId,
      workspaceId: owner.workspaceId,
    })
    const [promotedIssue] = await db
      .select()
      .from(issue)
      .where(eq(issue.id, targetIds.issue ?? ""))
    expect(promotedIssue).toMatchObject({
      description: "Default context\n\nDefault outcome",
      key: "PLA-1",
      number: 1,
      teamId: owner.teamId,
      workspaceId: owner.workspaceId,
    })
    const [promotedMilestone] = await db
      .select()
      .from(milestone)
      .where(eq(milestone.id, targetIds.milestone ?? ""))
    expect(promotedMilestone).toMatchObject({
      description: "Default context\n\nDefault outcome",
      projectId: milestoneProject.id,
      workspaceId: owner.workspaceId,
    })
    const [teamRow] = await db
      .select()
      .from(team)
      .where(eq(team.id, owner.teamId))
    expect(teamRow.issueSequence).toBe(1)
  })

  // Mutation captured: removing the status UPDATE RETURNING check makes a committed promotion answer with a false conflict.
  test("returns promotion success without querying the Intake after commit", async () => {
    const gate = createIntakeReadGate()
    const db = gate.db
    const owner = await seedOwner(db)
    const source = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Deterministic promotion response",
    })
    gate.allowReads(1)

    const result = await promoteIntake(db, {
      actor: owner.actor,
      intakeId: source.id,
      targetType: "project",
    })

    gate.unblock()
    expect(result).toMatchObject({
      navigationPath: `/projects/${result.targetId}`,
      targetType: "project",
    })
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: source.id }),
    ).resolves.toMatchObject({
      promotion: {
        navigationPath: `/projects/${result.targetId}`,
        targetId: result.targetId,
      },
      status: "promoted",
    })
  })

  // Mutation captured: using openGuard instead of promotionGuard leaves an orphan Initiative for a pre-linked Intake.
  test("rejects foreign milestone projects and non-open states without creating targets", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherWorkspace = await seedOwner(db)
    const linked = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Already linked",
    })
    await db.insert(intakePromotion).values({
      createdAt: new Date(),
      intakeId: linked.id,
      targetId: "orphan-target",
      targetType: "initiative",
      workspaceId: owner.workspaceId,
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: linked.id,
        targetType: "initiative",
      }),
    ).rejects.toMatchObject({ key: "errors.common.conflict", status: 409 })
    expect(await db.select().from(initiative)).toEqual([])
    const open = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Foreign project target",
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: open.id,
        name: "No cross workspace milestone",
        projectId: (
          await createProject(db, {
            actor: otherWorkspace.actor,
            name: "Foreign project",
          })
        ).id,
        targetType: "milestone",
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound", status: 404 })
    const declined = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Already declined",
    })
    await declineIntake(db, {
      actor: owner.actor,
      intakeId: declined.id,
      reason: "Out of scope",
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: declined.id,
        name: "Must not exist",
        targetType: "initiative",
      }),
    ).rejects.toMatchObject({ key: "errors.common.conflict", status: 409 })
    const needsInfo = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Needs information",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: needsInfo.id,
      question: "What result do you expect?",
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: needsInfo.id,
        targetType: "issue",
      }),
    ).rejects.toMatchObject({ key: "errors.common.conflict", status: 409 })
    const snoozed = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Snoozed item",
    })
    await snoozeIntake(db, {
      actor: owner.actor,
      intakeId: snoozed.id,
      snoozedUntil: new Date("2030-01-01T00:00:00Z"),
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: snoozed.id,
        targetType: "project",
      }),
    ).rejects.toMatchObject({ key: "errors.common.conflict", status: 409 })
    const canonical = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Canonical item",
    })
    const duplicate = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Duplicate item",
    })
    await markIntakeDuplicate(db, {
      actor: owner.actor,
      duplicateOfIntakeId: canonical.id,
      intakeId: duplicate.id,
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: duplicate.id,
        targetType: "initiative",
      }),
    ).rejects.toMatchObject({ key: "errors.common.conflict", status: 409 })
    expect(await db.select().from(initiative)).toEqual([])
    expect(await db.select().from(milestone)).toEqual([])
  })

  // Mutation captured: returning a concurrent caller's persisted target makes both calls report success.
  test("concurrent promotion creates one target, one link, and one event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const source = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Concurrent promotion",
    })
    const results = await Promise.allSettled(
      Array.from({ length: 2 }, () =>
        promoteIntake(db, {
          actor: owner.actor,
          intakeId: source.id,
          name: "One project",
          targetType: "project",
        }),
      ),
    )
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1)
    expect(await db.select().from(intakePromotion)).toHaveLength(1)
    expect(await db.select().from(project)).toHaveLength(1)
    expect(
      (await eventsForIntake(db, source.id)).filter(
        (event) => event.type === "intake.promoted",
      ),
    ).toHaveLength(1)
  })

  // Mutation captured: replacing the transaction rollback with a commit leaves the Issue and reserved number after failure.
  test("rolls back an inserted Issue and its reserved number if the final state write fails", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const source = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rollback issue promotion",
    })
    await db.run(sql`
      create trigger fail_intake_promoted before update on intake
      when new.status = 'promoted'
      begin select raise(abort, 'injected promotion failure'); end
    `)
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: source.id,
        targetType: "issue",
      }),
    ).rejects.toThrow(/injected promotion failure/)
    const [teamRow] = await db
      .select()
      .from(team)
      .where(eq(team.id, owner.teamId))
    expect(teamRow.issueSequence).toBe(0)
    expect(await db.select().from(issue)).toEqual([])
    expect(await db.select().from(intakePromotion)).toEqual([])
    expect(
      (await eventsForIntake(db, source.id)).map((event) => event.type),
    ).toEqual(["intake.created"])
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: source.id }),
    ).resolves.toMatchObject({ status: "open", promotion: null })
  })

  test("captures separate Markdown fields and lists by workspace and team", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherWorkspace = await seedOwner(db)

    const older = await createIntake(db, {
      actor: owner.actor,
      context: "## Current behavior\n\nIt fails.",
      expectedOutcome: "The user can retry.",
      now: new Date("2026-09-25T10:00:00Z"),
      teamId: owner.teamId,
      title: "  Retry behavior  ",
    })
    const newer = await createIntake(db, {
      actor: owner.actor,
      now: new Date("2026-09-26T10:00:00Z"),
      teamId: owner.teamId,
      title: "Simplify setup",
    })
    const otherWorkspaceIntake = await createIntake(db, {
      actor: otherWorkspace.actor,
      teamId: otherWorkspace.teamId,
      title: "Other workspace intake",
    })

    expect(older).toMatchObject({
      context: "## Current behavior\n\nIt fails.",
      createdByUserId: owner.userId,
      expectedOutcome: "The user can retry.",
      origin: "human",
      status: "open",
      teamId: owner.teamId,
      title: "Retry behavior",
      workspaceId: owner.workspaceId,
      snoozeExpired: false,
      clarifications: [],
    })
    expect(older.createdAt).toEqual(new Date("2026-09-25T10:00:00Z"))
    await expect(
      listIntakes(db, {
        actor: owner.actor,
        now: new Date("2026-09-26T11:00:00Z"),
        teamId: owner.teamId,
      }),
    ).resolves.toMatchObject([
      { id: newer.id, snoozeExpired: false },
      { id: older.id, snoozeExpired: false },
    ])
    await expect(
      listIntakes(db, {
        actor: owner.actor,
        teamId: otherWorkspace.teamId,
      }),
    ).resolves.toEqual([])

    // Mutation captured: removing the workspace predicate exposes another workspace's record.
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: otherWorkspaceIntake.id }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    await expect(
      getIntake(db, { actor: otherWorkspace.actor, intakeId: older.id }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })

    await expect(
      listIntakes(db, {
        actor: otherWorkspace.actor,
        teamId: owner.teamId,
      }),
    ).resolves.toEqual([])
  })

  test("rejects blank or oversized title, oversized Markdown, and a foreign team", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherWorkspace = await seedOwner(db)

    await expect(
      createIntake(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "   ",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.titleRequired" })
    await expect(
      createIntake(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "x".repeat(INTAKE_TITLE_MAX + 1),
      }),
    ).rejects.toMatchObject({ key: "errors.issue.titleTooLong" })
    const paddedTitle = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: ` ${"x".repeat(INTAKE_TITLE_MAX)} `,
    })
    expect(paddedTitle.title).toBe("x".repeat(INTAKE_TITLE_MAX))
    await expect(
      requestIntakeClarification(db, {
        actor: owner.actor,
        intakeId: paddedTitle.id,
        question: "x".repeat(INTAKE_MARKDOWN_MAX + 1),
      }),
    ).rejects.toMatchObject({ key: "errors.intake.textTooLong" })
    await expect(
      createIntake(db, {
        actor: owner.actor,
        context: "x".repeat(INTAKE_MARKDOWN_MAX + 1),
        teamId: owner.teamId,
        title: "Too much context",
      }),
    ).rejects.toMatchObject({ key: "errors.intake.textTooLong" })
    await expect(
      createIntake(db, {
        actor: owner.actor,
        expectedOutcome: "x".repeat(INTAKE_MARKDOWN_MAX + 1),
        teamId: owner.teamId,
        title: "Too much outcome",
      }),
    ).rejects.toMatchObject({ key: "errors.intake.textTooLong" })

    // Mutation captured: dropping the scoped Team lookup loses the stable rejection for a foreign Team.
    await expect(
      createIntake(db, {
        actor: owner.actor,
        teamId: otherWorkspace.teamId,
        title: "Foreign team",
      }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    await expect(
      listIntakes(db, { actor: owner.actor, teamId: owner.teamId }),
    ).resolves.toMatchObject([{ title: "x".repeat(INTAKE_TITLE_MAX) }])
  })

  test("records human Intake authorship without notifying the personal inbox", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherWorkspace = await seedOwner(db)
    // Mutation captured: accepting caller-supplied provenance stores a spoofed author and origin.
    const input = {
      actor: owner.actor,
      createdByUserId: otherWorkspace.userId,
      expectedOutcome: "A successful response",
      origin: "ai_agent",
      teamId: owner.teamId,
      title: "Retry behavior",
    }

    const created = await createIntake(db, input)
    const [event] = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))

    expect(event).toMatchObject({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: owner.userId,
      issueId: null,
      payload: JSON.stringify({ status: "open", teamId: owner.teamId }),
      targetId: created.id,
      targetType: "intake",
      type: "intake.created",
      workspaceId: owner.workspaceId,
    })
    expect(created).toMatchObject({
      createdByUserId: owner.userId,
      origin: "human",
    })
    expect(await db.select().from(notification)).toEqual([])
  })

  test("accepts humans and accountable API-key agents; refuses agent actors without a credential", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    // A human still works.
    const human = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Human write",
    })
    expect(human.origin).toBe("human")

    // An ai_agent acting through an API key (credentialId) now works. A direct
    // capture keeps the `human` provenance (the 0023 CHECK ties `ai_agent`
    // origin to a sourceAgentDraftId, which only applyIntakeDraft sets), so
    // the AI authorship is carried by the activity event (actorKind +
    // actorCredentialId) and the owner (createdByUserId).
    const keyedAgent: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_intake",
      kind: "ai_agent",
    }
    const created = await createIntake(db, {
      actor: keyedAgent,
      teamId: owner.teamId,
      title: "Keyed AI write",
    })
    expect(created.origin).toBe("human")
    expect(created.createdByUserId).toBe(owner.userId)
    const [event] = await db
      .select({
        actorCredentialId: activityEvent.actorCredentialId,
        actorKind: activityEvent.actorKind,
        type: activityEvent.type,
      })
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(event).toMatchObject({
      actorCredentialId: "key_intake",
      actorKind: "ai_agent",
      type: "intake.created",
    })

    // An ai_agent without a credentialId is still refused.
    const bareAgent: WorkspaceActor = { ...owner.actor, kind: "ai_agent" }
    await expect(
      createIntake(db, {
        actor: bareAgent,
        teamId: owner.teamId,
        title: "Direct AI write",
      }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    // Only the two accepted rows exist; the refused write persisted nothing.
    const rows = await db.select().from(intake)
    expect(rows.map((row) => row.title).sort()).toEqual([
      "Human write",
      "Keyed AI write",
    ])
  })

  test("getIntake reports the capturing actor from the intake.created event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    // A human capture: capturedBy mirrors the event's actorKind.
    const humanIntake = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Human capture",
    })
    expect(
      await getIntake(db, { actor: owner.actor, intakeId: humanIntake.id }),
    ).toMatchObject({
      capturedBy: { kind: "human" },
      origin: "human",
    })

    // A keyed API-key agent capture: the event carries ai_agent while
    // origin stays human (the 0023 CHECK) — the display must come from
    // the event, which is exactly what capturedBy surfaces.
    const keyedAgent: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_intake",
      kind: "ai_agent",
    }
    const agentIntake = await createIntake(db, {
      actor: keyedAgent,
      teamId: owner.teamId,
      title: "Agent capture",
    })
    // The create return value carries the capture kind too (the caller just
    // wrote the event), so a re-read is not needed for the fresh record.
    expect(agentIntake).toMatchObject({
      capturedBy: { kind: "ai_agent" },
      origin: "human",
    })
    expect(
      await getIntake(db, { actor: owner.actor, intakeId: agentIntake.id }),
    ).toMatchObject({
      capturedBy: { kind: "ai_agent" },
      origin: "human",
    })

    // A legacy row without the intake.created event falls back to origin.
    await db.insert(intake).values({
      context: "",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      createdByUserId: owner.userId,
      expectedOutcome: "",
      id: "legacy-intake",
      origin: "human",
      sourceAgentDraftId: null,
      status: "open",
      teamId: owner.teamId,
      title: "Legacy row",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      workspaceId: owner.workspaceId,
    })
    expect(
      await getIntake(db, { actor: owner.actor, intakeId: "legacy-intake" }),
    ).toMatchObject({
      capturedBy: { kind: "human" },
      origin: "human",
    })
  })

  test("rolls back capture when inserting intake.created fails", async () => {
    // Mutation captured: separating the Intake insert from its event leaves an unaudited capture.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await db.run(sql`
      create trigger fail_intake_created before insert on activity_event
      when new.type = 'intake.created'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      createIntake(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Must roll back",
      }),
    ).rejects.toThrow(/injected/)
    await expect(
      listIntakes(db, { actor: owner.actor, teamId: owner.teamId }),
    ).resolves.toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "intake.created")),
    ).toEqual([])
  })

  test("keeps Intake history on Team delete and blocks Workspace cascade", async () => {
    const teamDb = createMemoryDb()
    const teamOwner = await seedOwner(teamDb)
    const teamCanonical = await createIntake(teamDb, {
      actor: teamOwner.actor,
      teamId: teamOwner.teamId,
      title: "Team canonical",
    })
    await createIntake(teamDb, {
      actor: teamOwner.actor,
      teamId: teamOwner.teamId,
      title: "Team duplicate",
    }).then((duplicate) =>
      markIntakeDuplicate(teamDb, {
        actor: teamOwner.actor,
        duplicateOfIntakeId: teamCanonical.id,
        intakeId: duplicate.id,
      }),
    )
    const teamIntakesBefore = await teamDb.select().from(intake)
    const teamEventsBefore = await teamDb
      .select({ id: activityEvent.id })
      .from(activityEvent)
    await teamDb.delete(team).where(eq(team.id, teamOwner.teamId))
    expect(await teamDb.select().from(intake)).toEqual([])
    expect(
      await teamDb.select({ id: activityEvent.id }).from(activityEvent),
    ).toEqual(teamEventsBefore)
    expect(teamIntakesBefore).toHaveLength(2)

    const workspaceDb = createMemoryDb()
    const workspaceOwner = await seedOwner(workspaceDb)
    const workspaceCanonical = await createIntake(workspaceDb, {
      actor: workspaceOwner.actor,
      teamId: workspaceOwner.teamId,
      title: "Workspace canonical",
    })
    const workspaceDuplicate = await createIntake(workspaceDb, {
      actor: workspaceOwner.actor,
      teamId: workspaceOwner.teamId,
      title: "Workspace duplicate",
    })
    await markIntakeDuplicate(workspaceDb, {
      actor: workspaceOwner.actor,
      duplicateOfIntakeId: workspaceCanonical.id,
      intakeId: workspaceDuplicate.id,
    })
    const workspaceIntakesBefore = await workspaceDb.select().from(intake)
    const workspaceEventsBefore = await workspaceDb
      .select({ id: activityEvent.id })
      .from(activityEvent)
    await expect(
      workspaceDb
        .delete(workspace)
        .where(eq(workspace.id, workspaceOwner.workspaceId)),
    ).rejects.toThrow(/activity_event is append-only/)
    expect(await workspaceDb.select().from(intake)).toEqual(
      workspaceIntakesBefore,
    )
    expect(
      await workspaceDb.select({ id: activityEvent.id }).from(activityEvent),
    ).toEqual(workspaceEventsBefore)
    expect(
      await workspaceDb.select({ id: workspace.id }).from(workspace),
    ).toEqual([{ id: workspaceOwner.workspaceId }])

    const protectedDb = createMemoryDb()
    const protectedOwner = await seedOwner(protectedDb)
    const protectedCanonical = await createIntake(protectedDb, {
      actor: protectedOwner.actor,
      teamId: protectedOwner.teamId,
      title: "Protected canonical",
    })
    const protectedDuplicate = await createIntake(protectedDb, {
      actor: protectedOwner.actor,
      teamId: protectedOwner.teamId,
      title: "Protected duplicate",
    })
    await markIntakeDuplicate(protectedDb, {
      actor: protectedOwner.actor,
      duplicateOfIntakeId: protectedCanonical.id,
      intakeId: protectedDuplicate.id,
    })
    expect(() =>
      protectedDb
        .delete(intake)
        .where(eq(intake.id, protectedCanonical.id))
        .run(),
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  test("requests and answers clarifications as immutable, scoped records", async () => {
    // Mutation captured: updating an existing question in place destroys the request/response history.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherWorkspace = await seedOwner(db)
    const aiActor: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_intake",
      kind: "ai_agent",
    }
    const created = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Retry behavior",
    })

    await expect(
      requestIntakeClarification(db, {
        actor: owner.actor,
        intakeId: created.id,
        question: "  \n  ",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.intake.inputRequired",
      status: 400,
    })
    expect(await eventsForIntake(db, created.id)).toHaveLength(1)

    const requested = await requestIntakeClarification(db, {
      actor: aiActor,
      intakeId: created.id,
      now: new Date("2026-09-26T10:10:00Z"),
      question: "  Which request fails?  ",
    })
    expect(requested).toMatchObject({
      status: "needs_info",
      clarifications: [
        {
          question: "Which request fails?",
          requestedByUserId: owner.userId,
          response: null,
        },
      ],
    })
    const clarificationId = requested.clarifications[0]?.id
    expect(clarificationId).toBeTruthy()

    await expect(
      respondToIntakeClarification(db, {
        actor: owner.actor,
        clarificationId: clarificationId ?? "",
        intakeId: created.id,
        response: "  \n  ",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.intake.inputRequired",
      status: 400,
    })
    expect(await eventsForIntake(db, created.id)).toHaveLength(2)
    expect(await db.select().from(intakeClarificationResponse)).toHaveLength(0)

    await expect(
      respondToIntakeClarification(db, {
        actor: otherWorkspace.actor,
        clarificationId: clarificationId ?? "",
        intakeId: created.id,
        response: "It is the retry endpoint.",
      }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })

    const answered = await respondToIntakeClarification(db, {
      actor: owner.actor,
      clarificationId: clarificationId ?? "",
      intakeId: created.id,
      now: new Date("2026-09-26T10:20:00Z"),
      response: "It is the retry endpoint.",
    })
    expect(answered).toMatchObject({
      status: "open",
      clarifications: [
        {
          question: "Which request fails?",
          requestedByUserId: owner.userId,
          response: "It is the retry endpoint.",
          respondedByUserId: owner.userId,
        },
      ],
    })

    await expect(
      respondToIntakeClarification(db, {
        actor: owner.actor,
        clarificationId: clarificationId ?? "",
        intakeId: created.id,
        response: "A second response",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    const nextRequest = await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: new Date("2026-09-26T10:30:00Z"),
      question: "Which client is affected?",
    })
    expect(nextRequest.clarifications).toMatchObject([
      { id: clarificationId, response: "It is the retry endpoint." },
      { question: "Which client is affected?", response: null },
    ])

    const events = await eventsForIntake(db, created.id)
    const requestedEvent = events.find(
      (event) => event.type === "intake.clarification_requested",
    )
    const answerEvent = events.find(
      (event) => event.type === "intake.clarification_answered",
    )
    expect(requestedEvent).toMatchObject({
      actorCredentialId: "key_intake",
      actorKind: "ai_agent",
      actorUserId: owner.userId,
      // CIN-140: the event pins the notification to this exact question —
      // the id is internal (the public projection drops it, below).
      payload: JSON.stringify({
        from: "open",
        to: "needs_info",
        clarificationId,
      }),
      targetType: "intake",
      workspaceId: owner.workspaceId,
    })
    expect(answerEvent).toMatchObject({
      actorKind: "human",
      actorUserId: owner.userId,
      payload: JSON.stringify({ from: "needs_info", to: "open" }),
      type: "intake.clarification_answered",
    })
    expect(requestedEvent?.payload).not.toContain("Which request fails?")
    expect(answerEvent?.payload).not.toContain("retry endpoint")
    expect(await db.select().from(intakeClarification)).toHaveLength(2)
    expect(await db.select().from(intakeClarificationResponse)).toHaveLength(1)
    // CIN-133: the question now reaches the creator's inbox. The agent that
    // asked ran for this same member, so the audience of an `ai_agent` event
    // is not self-excluded, and the answer (a human write by the same
    // member) adds no second row.
    const notices = await db
      .select({ id: notification.id })
      .from(notification)
      .innerJoin(
        activityEvent,
        eq(notification.activityEventId, activityEvent.id),
      )
      .where(
        sql`${notification.userId} = ${owner.userId} and ${activityEvent.type} = 'intake.clarification_requested'`,
      )
    expect(notices).toHaveLength(1)
    expect(await db.select().from(notification)).toHaveLength(1)
  })

  test("conflicts if the answered question is no longer unanswered and latest at batch time", async () => {
    // Mutation captured: omitting the unanswered/latest guards commits a stale response event or hits the unique index.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Clarification race",
    })
    const first = await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: new Date("2026-09-26T10:00:00Z"),
      question: "Question one?",
    })
    const firstId = first.clarifications[0]?.id ?? ""
    const racedDb = beforeFirstBatch(db, async () => {
      await respondToIntakeClarification(db, {
        actor: owner.actor,
        clarificationId: firstId,
        intakeId: created.id,
        now: new Date("2026-09-26T10:01:00Z"),
        response: "Answered question one.",
      })
      await requestIntakeClarification(db, {
        actor: owner.actor,
        intakeId: created.id,
        now: new Date("2026-09-26T10:02:00Z"),
        question: "Question two?",
      })
    })

    await expect(
      respondToIntakeClarification(racedDb, {
        actor: owner.actor,
        clarificationId: firstId,
        intakeId: created.id,
        now: new Date("2026-09-26T10:03:00Z"),
        response: "Stale answer.",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: created.id }),
    ).resolves.toMatchObject({
      status: "needs_info",
      clarifications: [
        { question: "Question one?", response: "Answered question one." },
        { question: "Question two?", response: null },
      ],
    })
    const eventTypes = (await eventsForIntake(db, created.id)).map(
      (event) => event.type,
    )
    expect(eventTypes).toHaveLength(4)
    expect(
      eventTypes.filter((type) => type === "intake.clarification_answered"),
    ).toHaveLength(1)
    expect(
      eventTypes.filter((type) => type === "intake.clarification_requested"),
    ).toHaveLength(2)
  })

  test("snoozes only into the future, surfaces expired items, and resumes manually", async () => {
    // Mutation captured: adding an expiry filter hides snoozed Intakes from the attention list.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date("2026-09-26T10:00:00Z")
    const created = await createIntake(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Retry behavior",
    })

    await expect(
      snoozeIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        now,
        snoozedUntil: now,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.intake.snoozeMustBeFuture",
      status: 400,
    })
    await expect(
      snoozeIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        now,
        snoozedUntil: new Date(Number.NaN),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.intake.snoozeMustBeFuture",
      status: 400,
    })
    expect(await eventsForIntake(db, created.id)).toHaveLength(1)

    const snoozed = await snoozeIntake(db, {
      actor: owner.actor,
      intakeId: created.id,
      now,
      snoozedUntil: new Date("2026-09-26T11:00:00Z"),
    })
    expect(snoozed).toMatchObject({
      status: "snoozed",
      snoozeExpired: false,
      snoozedUntil: new Date("2026-09-26T11:00:00Z"),
    })
    const beforeAttention = await eventsForIntake(db, created.id)
    const attention = await listIntakes(db, {
      actor: owner.actor,
      now: new Date("2026-09-26T12:00:00Z"),
      teamId: owner.teamId,
    })
    expect(attention).toMatchObject([
      {
        id: created.id,
        snoozeExpired: true,
        status: "snoozed",
      },
    ])
    await expect(
      getIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        now: new Date("2026-09-26T12:00:00Z"),
      }),
    ).resolves.toMatchObject({ status: "snoozed", snoozeExpired: true })
    expect(await eventsForIntake(db, created.id)).toEqual(beforeAttention)

    const resumed = await resumeIntake(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: new Date("2026-09-26T12:01:00Z"),
    })
    expect(resumed).toMatchObject({
      status: "open",
      snoozedUntil: null,
      snoozeExpired: false,
    })
    await expect(
      resumeIntake(db, { actor: owner.actor, intakeId: created.id }),
    ).rejects.toMatchObject({ key: "errors.common.conflict" })
    expect(await eventsForIntake(db, created.id)).toHaveLength(3)
    expect(await db.select().from(notification)).toEqual([])
  })

  test("declines from open or needs_info only with a nonblank reason", async () => {
    // Mutation captured: allowing a blank reason makes a terminal decline unauditable.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Retry behavior",
    })
    await expect(
      declineIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        reason: "   ",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.intake.inputRequired",
      status: 400,
    })
    expect(await eventsForIntake(db, created.id)).toHaveLength(1)

    const requested = await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "Which client is affected?",
    })
    const declined = await declineIntake(db, {
      actor: owner.actor,
      intakeId: requested.id,
      now: new Date("2026-09-26T10:30:00Z"),
      reason: "  Not actionable this quarter.  ",
    })
    expect(declined).toMatchObject({
      status: "declined",
      declineReason: "Not actionable this quarter.",
    })
    const declineEvent = (await eventsForIntake(db, created.id)).find(
      (event) => event.type === "intake.declined",
    )
    expect(declineEvent).toMatchObject({
      payload: JSON.stringify({ from: "needs_info", to: "declined" }),
      type: "intake.declined",
    })
    expect(declineEvent?.payload).not.toContain("Not actionable")
    await expect(
      declineIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        reason: "Again",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    expect(await eventsForIntake(db, created.id)).toHaveLength(3)
    expect(await db.select().from(notification)).toEqual([])
  })

  test("marks only another Intake in the same workspace and Team as duplicate", async () => {
    // Mutation captured: allowing a foreign or same-record canonical target breaks workspace isolation.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherWorkspace = await seedOwner(db)
    const anotherTeam = await createTeam(db, {
      actor: owner.actor,
      key: "ALT",
      name: "Alternative",
    })
    const canonical = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Canonical request",
    })
    const source = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Repeated request",
    })
    const otherTeamTarget = await createIntake(db, {
      actor: owner.actor,
      teamId: anotherTeam.id,
      title: "Other team request",
    })
    const foreignWorkspaceTarget = await createIntake(db, {
      actor: otherWorkspace.actor,
      teamId: otherWorkspace.teamId,
      title: "Foreign request",
    })

    await expect(
      markIntakeDuplicate(db, {
        actor: owner.actor,
        duplicateOfIntakeId: source.id,
        intakeId: source.id,
      }),
    ).rejects.toMatchObject({ key: "errors.intake.duplicateSelf" })
    await expect(
      markIntakeDuplicate(db, {
        actor: owner.actor,
        duplicateOfIntakeId: otherTeamTarget.id,
        intakeId: source.id,
      }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    await expect(
      markIntakeDuplicate(db, {
        actor: owner.actor,
        duplicateOfIntakeId: foreignWorkspaceTarget.id,
        intakeId: source.id,
      }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    expect(await eventsForIntake(db, source.id)).toHaveLength(1)

    const duplicate = await markIntakeDuplicate(db, {
      actor: owner.actor,
      duplicateOfIntakeId: canonical.id,
      intakeId: source.id,
    })
    expect(duplicate).toMatchObject({
      duplicateOfIntakeId: canonical.id,
      status: "duplicate",
    })
    const event = (await eventsForIntake(db, source.id)).find(
      (row) => row.type === "intake.duplicate",
    )
    expect(event).toMatchObject({
      payload: JSON.stringify({ from: "open", to: "duplicate" }),
      targetType: "intake",
      type: "intake.duplicate",
    })
    await expect(
      markIntakeDuplicate(db, {
        actor: owner.actor,
        duplicateOfIntakeId: canonical.id,
        intakeId: source.id,
      }),
    ).rejects.toMatchObject({ key: "errors.common.conflict" })
    await expect(
      markIntakeDuplicate(db, {
        actor: owner.actor,
        duplicateOfIntakeId: source.id,
        intakeId: canonical.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    expect(await eventsForIntake(db, source.id)).toHaveLength(2)
    expect(await eventsForIntake(db, canonical.id)).toHaveLength(1)
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: canonical.id }),
    ).resolves.toMatchObject({
      status: "open",
      duplicateOfIntakeId: null,
    })
    expect(await db.select().from(notification)).toEqual([])
  })

  test("rechecks canonical status in the batch guard", async () => {
    // Mutation captured: removing the canonical status predicate admits a duplicate during the read-to-batch race.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const canonical = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Canonical candidate",
    })
    const source = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Duplicate candidate",
    })
    const racedDb = beforeFirstBatch(db, async () => {
      await db
        .update(intake)
        .set({ status: "duplicate", duplicateOfIntakeId: source.id })
        .where(eq(intake.id, canonical.id))
    })

    await expect(
      markIntakeDuplicate(racedDb, {
        actor: owner.actor,
        duplicateOfIntakeId: canonical.id,
        intakeId: source.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: source.id }),
    ).resolves.toMatchObject({
      status: "open",
      duplicateOfIntakeId: null,
    })
    expect(
      (await eventsForIntake(db, source.id)).map((event) => event.type),
    ).toEqual(["intake.created"])
  })

  test("allows only one concurrent decision and records no event after a stale read", async () => {
    // Mutation captured: dropping the state predicate lets two concurrent decisions both win.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Retry behavior",
    })
    const now = new Date("2026-09-26T10:00:00Z")
    const results = await Promise.allSettled([
      snoozeIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        now,
        snoozedUntil: new Date("2026-09-26T11:00:00Z"),
      }),
      declineIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        now,
        reason: "No longer needed",
      }),
    ])
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1)
    expect(
      (await eventsForIntake(db, created.id)).filter((event) =>
        ["intake.snoozed", "intake.declined"].includes(event.type),
      ),
    ).toHaveLength(1)

    const stale = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Stale decision",
    })
    const racedDb = beforeFirstBatch(db, async () => {
      await db
        .update(intake)
        .set({ declineReason: "Concurrent decision", status: "declined" })
        .where(and(eq(intake.id, stale.id), eq(intake.status, "open")))
    })
    await expect(
      requestIntakeClarification(racedDb, {
        actor: owner.actor,
        intakeId: stale.id,
        question: "What is the expected outcome?",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: stale.id }),
    ).resolves.toMatchObject({ status: "declined", clarifications: [] })
    expect(
      (await eventsForIntake(db, stale.id)).map((event) => event.type),
    ).toEqual(["intake.created"])
    expect(await db.select().from(intakeClarification)).toHaveLength(0)
  })

  test("rolls back the state and activity event when the transition update fails", async () => {
    // Mutation captured: moving the activity insert outside the transaction leaves a false decline event.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Doomed",
    })
    await db.run(sql`
      create trigger fail_intake_declined before update on intake
      when new.status = 'declined'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      declineIntake(db, {
        actor: owner.actor,
        intakeId: created.id,
        reason: "Doomed",
      }),
    ).rejects.toThrow(/injected/)
    await expect(
      getIntake(db, { actor: owner.actor, intakeId: created.id }),
    ).resolves.toMatchObject({
      declineReason: null,
      status: "open",
    })
    expect(
      (await eventsForIntake(db, created.id)).map((event) => event.type),
    ).toEqual(["intake.created"])
    expect(await db.select().from(notification)).toEqual([])
  })

  test("a long intake title becomes a default name cut to the target's 80 characters", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const parent = await createProject(db, {
      actor: owner.actor,
      name: "Parent",
      primaryTeamId: owner.teamId,
    })
    // 70 + space + 129: the last space before character 80 is at index 70.
    const spaced = `${"a".repeat(70)} ${"b".repeat(129)}`
    // No space in the last 20 characters before the limit.
    const solid = `${"c".repeat(40)} ${"d".repeat(159)}`
    const cases = [
      { table: initiative, targetType: "initiative" as const },
      { table: project, targetType: "project" as const },
      { table: milestone, targetType: "milestone" as const },
    ]
    for (const { table, targetType } of cases) {
      for (const [title, expected] of [
        [spaced, `${"a".repeat(70)}…`],
        [solid, `${"c".repeat(40)} ${"d".repeat(38)}…`],
        [`${"e".repeat(80)}`, "e".repeat(80)],
        // The cut at 79 would split the emoji's surrogate pair.
        [`${"f".repeat(78)}😀${"g".repeat(30)}`, `${"f".repeat(78)}…`],
      ] as const) {
        const created = await createIntake(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title,
        })
        const result = await promoteIntake(db, {
          actor: owner.actor,
          intakeId: created.id,
          projectId: targetType === "milestone" ? parent.id : undefined,
          targetType,
        })
        const [row] = await db
          .select({ name: table.name })
          .from(table)
          .where(eq(table.id, result.targetId))
        expect(row?.name).toBe(expected)
        expect(row?.name.length).toBeLessThanOrEqual(80)
      }
    }
    const explicit = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Short title",
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: explicit.id,
        name: "x".repeat(81),
        targetType: "project",
      }),
    ).rejects.toMatchObject({ key: "errors.common.nameTooLong" })
  })

  test("a milestone promotion without a project or with a foreign one names the cause", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db)
    const foreignProject = await createProject(db, {
      actor: other.actor,
      name: "Foreign project",
    })
    const open = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Milestone target",
    })
    await expect(
      promoteIntake(db, {
        actor: owner.actor,
        intakeId: open.id,
        targetType: "milestone",
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.milestone.projectRequired",
    })
    for (const projectId of ["missing-project", foreignProject.id]) {
      await expect(
        promoteIntake(db, {
          actor: owner.actor,
          intakeId: open.id,
          projectId,
          targetType: "milestone",
        }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        key: "errors.project.notFound",
        status: 404,
      })
    }
    expect(await db.select().from(milestone)).toEqual([])
    expect(
      (await getIntake(db, { actor: owner.actor, intakeId: open.id })).status,
    ).toBe("open")
  })

  test("a project removed between the read and the batch still writes nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const parent = await createProject(db, {
      actor: owner.actor,
      name: "Vanishing parent",
      primaryTeamId: owner.teamId,
    })
    const open = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Raced milestone",
    })
    const racedDb = beforeFirstBatch(db, async () => {
      await db.delete(project).where(eq(project.id, parent.id))
    })
    await expect(
      promoteIntake(racedDb, {
        actor: owner.actor,
        intakeId: open.id,
        projectId: parent.id,
        targetType: "milestone",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", key: "errors.common.conflict" })
    expect(await db.select().from(milestone)).toEqual([])
    expect(await db.select().from(intakePromotion)).toEqual([])
    expect(
      (await getIntake(db, { actor: owner.actor, intakeId: open.id })).status,
    ).toBe("open")
  })
})

describe("applyIntakeDraft accountable actor", () => {
  // Same fixture path as agent-draft.test.ts (startAgentRun + proposeDraft),
  // local because those helpers are file-private there; applyIntakeDraft is
  // called directly, not through applyDraft, which claims pending -> applying.
  async function makeIntakeDraft(
    db: ReturnType<typeof createMemoryDb>,
    actor: WorkspaceActor,
    teamId: string,
  ) {
    const run = await startAgentRun(db, actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Draft an intake",
      provider: "fake",
    })
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "Context from the draft",
        expectedOutcome: "Outcome from the draft",
        teamId,
        title: "Drafted intake",
      },
      run,
    })
    return { draft, run }
  }

  function claimApplying(
    db: ReturnType<typeof createMemoryDb>,
    draftId: string,
  ) {
    return db
      .update(agentDraft)
      .set({ status: "applying" })
      .where(and(eq(agentDraft.id, draftId), eq(agentDraft.status, "pending")))
  }

  test("a human applies the draft: the intake is created and the draft decided with decidedBy", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { draft, run } = await makeIntakeDraft(db, owner.actor, owner.teamId)
    await claimApplying(db, draft.id)
    const applied = await applyIntakeDraft(db, {
      actor: owner.actor,
      appliedPayload: JSON.stringify({
        teamId: owner.teamId,
        title: "Drafted intake",
      }),
      draftId: draft.id,
      edited: false,
      payload: {
        context: "Context from the draft",
        expectedOutcome: "Outcome from the draft",
        teamId: owner.teamId,
        title: "Drafted intake",
      },
      runId: run.id,
    })
    expect(applied).toMatchObject({
      appliedRecordId: expect.any(String),
      appliedRecordType: "intake",
      decidedAt: expect.any(Date),
      decidedByUserId: owner.userId,
      status: "applied",
    })
    const [intakeRow] = await db
      .select()
      .from(intake)
      .where(eq(intake.id, applied.appliedRecordId ?? ""))
      .limit(1)
    expect(intakeRow).toMatchObject({
      context: "Context from the draft",
      createdByUserId: owner.userId,
      expectedOutcome: "Outcome from the draft",
      origin: "ai_agent",
      sourceAgentDraftId: draft.id,
      status: "open",
      teamId: owner.teamId,
      title: "Drafted intake",
    })
    const events = await db
      .select({ actorKind: activityEvent.actorKind, type: activityEvent.type })
      .from(activityEvent)
      .where(eq(activityEvent.targetId, intakeRow.id))
      .orderBy(activityEvent.type)
    expect(events).toEqual([
      { actorKind: "human", type: "agent_draft.applied" },
      { actorKind: "human", type: "intake.created" },
    ])
  })

  test("an applied draft keeps origin ai_agent while capturedBy reports the deciding actor", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { draft, run } = await makeIntakeDraft(db, owner.actor, owner.teamId)
    await claimApplying(db, draft.id)
    const applied = await applyIntakeDraft(db, {
      actor: owner.actor,
      appliedPayload: JSON.stringify({
        teamId: owner.teamId,
        title: "Drafted intake",
      }),
      draftId: draft.id,
      edited: false,
      payload: {
        context: "Context from the draft",
        expectedOutcome: "Outcome from the draft",
        teamId: owner.teamId,
        title: "Drafted intake",
      },
      runId: run.id,
    })
    const detail = await getIntake(db, {
      actor: owner.actor,
      intakeId: applied.appliedRecordId ?? "",
    })
    expect(detail).toMatchObject({
      capturedBy: { kind: "human" },
      origin: "ai_agent",
      sourceAgentDraftId: draft.id,
    })
  })

  test("an ai_agent with a credentialId applies it, decides as the key's user, audits ai_agent, and a second apply is refused", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { draft, run } = await makeIntakeDraft(db, owner.actor, owner.teamId)
    await claimApplying(db, draft.id)
    const keyedAgent: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key-1",
      kind: "ai_agent",
    }
    const input = {
      appliedPayload: JSON.stringify({
        teamId: owner.teamId,
        title: "Drafted intake",
      }),
      draftId: draft.id,
      edited: false,
      payload: {
        context: "Context from the draft",
        expectedOutcome: "Outcome from the draft",
        teamId: owner.teamId,
        title: "Drafted intake",
      },
      runId: run.id,
    }
    const applied = await applyIntakeDraft(db, { actor: keyedAgent, ...input })
    expect(applied).toMatchObject({
      appliedRecordType: "intake",
      decidedByUserId: owner.userId,
      status: "applied",
    })
    const [intakeRow] = await db
      .select()
      .from(intake)
      .where(eq(intake.id, applied.appliedRecordId ?? ""))
      .limit(1)
    expect(intakeRow).toMatchObject({
      createdByUserId: owner.userId,
      origin: "ai_agent",
      sourceAgentDraftId: draft.id,
      status: "open",
    })
    const events = await db
      .select({
        actorCredentialId: activityEvent.actorCredentialId,
        actorKind: activityEvent.actorKind,
        type: activityEvent.type,
      })
      .from(activityEvent)
      .where(eq(activityEvent.targetId, intakeRow.id))
      .orderBy(activityEvent.type)
    expect(events).toEqual([
      {
        actorCredentialId: "key-1",
        actorKind: "ai_agent",
        type: "agent_draft.applied",
      },
      {
        actorCredentialId: "key-1",
        actorKind: "ai_agent",
        type: "intake.created",
      },
    ])
    // A second apply of the same draft is a conflict, not a re-decision.
    await expect(
      applyIntakeDraft(db, { actor: keyedAgent, ...input }),
    ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided" })
    expect(await db.select().from(intake)).toHaveLength(1)
    const [draftRow] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
      .limit(1)
    expect(draftRow).toMatchObject({
      decidedByUserId: owner.userId,
      status: "applied",
    })
  })

  test("an ai_agent without a credentialId is refused and the draft stays pending", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { draft, run } = await makeIntakeDraft(db, owner.actor, owner.teamId)
    const bareAgent: WorkspaceActor = { ...owner.actor, kind: "ai_agent" }
    await expect(
      applyIntakeDraft(db, {
        actor: bareAgent,
        appliedPayload: JSON.stringify({
          teamId: owner.teamId,
          title: "Drafted intake",
        }),
        draftId: draft.id,
        edited: false,
        payload: {
          context: "Context from the draft",
          expectedOutcome: "Outcome from the draft",
          teamId: owner.teamId,
          title: "Drafted intake",
        },
        runId: run.id,
      }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    const [draftRow] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
      .limit(1)
    expect(draftRow).toMatchObject({ decidedByUserId: null, status: "pending" })
    expect(await db.select().from(intake)).toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(
          inArray(activityEvent.type, [
            "agent_draft.applied",
            "agent_draft.rejected",
            "intake.created",
          ]),
        ),
    ).toEqual([])
  })

  test("a keyed agent from another workspace is refused not-found and the draft is unchanged", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const foreign = await seedOwner(db)
    const { draft, run } = await makeIntakeDraft(db, owner.actor, owner.teamId)
    const foreignAgent: WorkspaceActor = {
      ...foreign.actor,
      credentialId: "key-1",
      kind: "ai_agent",
    }
    const input = {
      actor: foreignAgent,
      appliedPayload: JSON.stringify({
        teamId: owner.teamId,
        title: "Drafted intake",
      }),
      draftId: draft.id,
      edited: false,
      payload: {
        context: "Context from the draft",
        expectedOutcome: "Outcome from the draft",
        teamId: owner.teamId,
        title: "Drafted intake",
      },
      runId: run.id,
    }
    // The draft's team belongs to the source workspace, so the team check
    // answers not-found before any draft write: a clean refusal, not forbidden.
    await expect(applyIntakeDraft(db, input)).rejects.toMatchObject({
      key: "errors.common.notFound",
    })
    // With the agent's own team the team check passes and the draft lookup is
    // workspace-scoped: still refused (the CAS key) and still no writes.
    await expect(
      applyIntakeDraft(db, {
        ...input,
        payload: { ...input.payload, teamId: foreign.teamId },
      }),
    ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided" })
    const [draftRow] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
      .limit(1)
    expect(draftRow).toMatchObject({ decidedByUserId: null, status: "pending" })
    expect(await db.select().from(intake)).toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(
          inArray(activityEvent.type, [
            "agent_draft.applied",
            "agent_draft.rejected",
            "intake.created",
          ]),
        ),
    ).toEqual([])
  })
})

describe("clarification requests reach the creator (CIN-133)", () => {
  async function clarificationNotices(
    db: ReturnType<typeof createMemoryDb>,
    userId: string,
  ) {
    return db
      .select({ id: notification.id })
      .from(notification)
      .innerJoin(
        activityEvent,
        eq(notification.activityEventId, activityEvent.id),
      )
      .where(
        sql`${notification.userId} = ${userId} and ${activityEvent.type} = 'intake.clarification_requested'`,
      )
  }

  test("the creator hears about a question someone else asked", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const creator = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIntake(db, {
      actor: creator.actor,
      teamId: owner.teamId,
      title: "Question for the creator",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "Which deadline?",
    })

    expect(await clarificationNotices(db, creator.userId)).toHaveLength(1)
    // The asker does not notify themselves.
    expect(await clarificationNotices(db, owner.userId)).toHaveLength(0)
  })

  test("asking on your own intake writes the audit but sends no notice", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Self question",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "What did I mean?",
    })

    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "intake.clarification_requested"))
    expect(events).toHaveLength(1)
    expect(await clarificationNotices(db, owner.userId)).toHaveLength(0)
  })

  test("a silenced preference drops notices; a new question after an answer re-notifies", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const creator = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIntake(db, {
      actor: creator.actor,
      teamId: owner.teamId,
      title: "Round trips",
    })
    const first = await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "First: scope?",
    })
    expect(await clarificationNotices(db, creator.userId)).toHaveLength(1)

    // A new question after the answer is a new wait: it notifies again.
    await respondToIntakeClarification(db, {
      actor: creator.actor,
      clarificationId: first.clarifications[0]?.id ?? "",
      intakeId: created.id,
      response: "Scope agreed.",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "Second: deadline?",
    })
    expect(await clarificationNotices(db, creator.userId)).toHaveLength(2)

    // The creator silenced `intake_clarification`: later questions stay quiet.
    await setNotificationPreference(db, creator.actor, {
      enabled: false,
      event: "intake_clarification",
    })
    const second = await getIntake(db, {
      actor: creator.actor,
      intakeId: created.id,
    })
    await respondToIntakeClarification(db, {
      actor: creator.actor,
      clarificationId: second.clarifications[1]?.id ?? "",
      intakeId: created.id,
      response: "Deadline agreed.",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "Third: budget?",
    })
    expect(await clarificationNotices(db, creator.userId)).toHaveLength(2)
    // The queue and the audit still move — only the notice is silenced.
    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "intake.clarification_requested"))
    expect(events).toHaveLength(3)
  })

  test("a creator who left the workspace is not notified", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const creator = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIntake(db, {
      actor: creator.actor,
      teamId: owner.teamId,
      title: "Gone creator",
    })
    await db
      .delete(workspaceMembership)
      .where(eq(workspaceMembership.userId, creator.userId))
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      question: "Still open?",
    })
    expect(await clarificationNotices(db, creator.userId)).toHaveLength(0)
    // The question itself still stands (the intake waits on live state).
    const after = await getIntake(db, {
      actor: owner.actor,
      intakeId: created.id,
    })
    expect(after.status).toBe("needs_info")
  })
})
