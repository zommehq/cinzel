import { and, desc, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { projectUpdateBodyMax } from "@/lib/project-fields"
import {
  WEEKLY_UPDATE_DRAFT_KIND,
  weeklyUpdatePromptItemsMax,
  weeklyUpdateSourcesMax,
} from "@/lib/weekly-update-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  activityEvent,
  agentDraft,
  agentRun,
  project as projectTable,
  projectUpdate,
} from "@/server/db/schema"
import {
  createMemoryDb,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import { applyDraft, proposeDraft, rejectDraft } from "./agent-draft"
import { startAgentRun } from "./agent-run"
import { createIssue } from "./issue"
import { createMilestone } from "./milestone"
import { createProject, updateProject } from "./project"
import { postProjectUpdate } from "./project-update"
import {
  collectWeeklyProjectUpdateContext,
  getPendingWeeklyProjectUpdate,
} from "./weekly-project-update"

const NOW = new Date("2026-11-30T12:00:00.000Z")
const DAY_MS = 24 * 60 * 60 * 1000

async function fixture(projectNow: Date = NOW) {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now: NOW })
  const project = await createProject(db, {
    actor: owner.actor,
    name: "Weekly Project",
    now: projectNow,
    status: "in_progress",
  })
  return { db, owner, project }
}

async function weeklyRun(
  db: ReturnType<typeof createMemoryDb>,
  actor: WorkspaceActor,
  projectId: string,
) {
  return startAgentRun(db, actor, {
    contextId: projectId,
    contextType: "project",
    model: "test-model",
    now: NOW,
    prompt: "weekly: generate the weekly update draft",
    provider: "fake",
  })
}

function weeklyPayload(projectId: string, body = "Weekly body") {
  return {
    body,
    health: "on_track",
    missing: [],
    projectId,
    sources: [
      {
        id: projectId,
        ref: "project",
        title: "Weekly Project",
        type: "project" as const,
      },
    ],
    windowEndMs: NOW.getTime(),
    windowStartMs: NOW.getTime() - 7 * DAY_MS,
  }
}

async function updateRows(db: ReturnType<typeof createMemoryDb>) {
  return db.select().from(projectUpdate)
}

async function eventCount(db: ReturnType<typeof createMemoryDb>, type: string) {
  return db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.type, type))
}

describe("weekly project update collection", () => {
  test("collects only this project's window records as sources and flags missing classes", async () => {
    const { db, owner, project } = await fixture()
    // A second project whose records must never join the sources.
    const other = await createProject(db, {
      actor: owner.actor,
      name: "Other Project",
      now: NOW,
    })
    const freshIssue = await createIssue(db, {
      actor: owner.actor,
      now: new Date(NOW.getTime() - 2 * DAY_MS),
      projectId: project.id,
      teamId: owner.teamId,
      title: "Shipped this week",
    })
    const staleIssue = await createIssue(db, {
      actor: owner.actor,
      now: new Date(NOW.getTime() - 30 * DAY_MS),
      projectId: project.id,
      teamId: owner.teamId,
      title: "Old untouched card",
    })
    const otherIssue = await createIssue(db, {
      actor: owner.actor,
      now: new Date(NOW.getTime() - 1 * DAY_MS),
      projectId: other.id,
      teamId: owner.teamId,
      title: "Other project card",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Beta",
      now: NOW,
      projectId: project.id,
    })
    const freshUpdate = await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Last week update",
      health: "on_track",
      now: new Date(NOW.getTime() - 3 * DAY_MS),
      projectId: project.id,
    })

    const context = await collectWeeklyProjectUpdateContext(db, owner.actor, {
      now: NOW,
      projectId: project.id,
    })

    const ids = context.sources.map((source) => source.id)
    expect(ids).toContain(freshIssue.id)
    expect(ids).toContain(milestone.id)
    expect(ids).toContain(freshUpdate.id)
    expect(ids).toContain(project.id)
    // Out-of-window and foreign-project records stay out of the authorized set.
    expect(ids).not.toContain(other.id)
    expect(ids).not.toContain(otherIssue.id)
    expect(ids).not.toContain(staleIssue.id)
    // The prompt names the collected cards and never the foreign ones.
    expect(context.prompt).toContain("Shipped this week")
    expect(context.prompt).not.toContain("Other project card")
    expect(context.prompt).not.toContain("Old untouched card")
    expect(context.missing).toEqual([])
  })

  test("flags missing data classes when the window has nothing to summarize", async () => {
    // The project was created before the window, so even its creation event
    // is out of scope: the window truly has nothing to summarize.
    const { db, owner, project } = await fixture(
      new Date(NOW.getTime() - 30 * DAY_MS),
    )
    const context = await collectWeeklyProjectUpdateContext(db, owner.actor, {
      now: NOW,
      projectId: project.id,
    })
    expect(context.missing.sort()).toEqual(
      ["activity", "issues", "milestones", "updates"].sort(),
    )
    expect(context.sources.map((source) => source.type)).toEqual(["project"])
  })

  test("a long milestone list cannot push later sections out of the prompt", async () => {
    const { db, owner, project } = await fixture()
    // A card outside the window: the issue class stays missing, so the
    // prompt must still carry the missing-data line.
    await createIssue(db, {
      actor: owner.actor,
      now: new Date(NOW.getTime() - 30 * DAY_MS),
      projectId: project.id,
      teamId: owner.teamId,
      title: "Stale card",
    })
    const milestones: { id: string; name: string }[] = []
    for (let index = 1; index <= 60; index += 1) {
      milestones.push(
        await createMilestone(db, {
          actor: owner.actor,
          name: `GATE-${String(index).padStart(2, "0")}-${"m".repeat(72)}`,
          now: new Date(NOW.getTime() - 2 * DAY_MS),
          projectId: project.id,
        }),
      )
    }
    const freshUpdate = await postProjectUpdate(db, {
      actor: owner.actor,
      body: `UPDATE-132-PRESENT ${"u".repeat(120)}`,
      health: "on_track",
      now: new Date(NOW.getTime() - 1 * DAY_MS),
      projectId: project.id,
    })

    const context = await collectWeeklyProjectUpdateContext(db, owner.actor, {
      now: NOW,
      projectId: project.id,
    })

    expect(context.missing).toContain("issues")
    // The published prompt cap is preserved.
    expect(context.prompt.length).toBeLessThanOrEqual(6_000)
    // The sections that ride behind the milestone list survive: the F5 route
    // cut both the update line and the missing-data line.
    expect(context.prompt).toContain("Posted updates in the last 7 days:")
    expect(context.prompt).toContain("UPDATE-132-PRESENT")
    expect(context.prompt).toContain(
      `Missing data: ${context.missing.join(", ")}`,
    )

    // Trail equals prompt, record by record: a milestone is in the
    // reviewer-visible source list exactly when its line entered the prompt.
    const milestoneSources = context.sources.filter(
      (source) => source.type === "milestone",
    )
    for (const milestone of milestones) {
      const marker = milestone.name.slice(0, "GATE-01-".length)
      expect(context.sources.some((source) => source.id === milestone.id)).toBe(
        context.prompt.includes(marker),
      )
    }
    expect(context.prompt.includes(freshUpdate.id)).toBe(false)
    expect(context.sources.some((source) => source.id === freshUpdate.id)).toBe(
      context.prompt.includes("UPDATE-132-PRESENT"),
    )
    // At least one milestone entered and at least one was left out — the
    // assertion distinguishes an included record from a cut one.
    expect(milestoneSources.length).toBeGreaterThan(0)
    expect(milestoneSources.length).toBeLessThan(milestones.length)
    // The trail stays inside its published cap.
    expect(context.sources.length).toBeLessThanOrEqual(weeklyUpdateSourcesMax)
  })

  test("the milestone section keeps the same per-section item limit", async () => {
    const { db, owner, project } = await fixture()
    const milestones: { id: string; name: string }[] = []
    for (let index = 1; index <= 25; index += 1) {
      milestones.push(
        await createMilestone(db, {
          actor: owner.actor,
          name: `MILE-${String(index).padStart(2, "0")}`,
          now: new Date(NOW.getTime() - 2 * DAY_MS),
          projectId: project.id,
        }),
      )
    }

    const context = await collectWeeklyProjectUpdateContext(db, owner.actor, {
      now: NOW,
      projectId: project.id,
    })

    const milestoneSources = context.sources.filter(
      (source) => source.type === "milestone",
    )
    // Same quantity rule the other sections already honor.
    expect(milestoneSources).toHaveLength(weeklyUpdatePromptItemsMax)
    for (const milestone of milestones) {
      const marker = milestone.name.slice(0, "MILE-01".length)
      expect(context.sources.some((source) => source.id === milestone.id)).toBe(
        context.prompt.includes(marker),
      )
    }
  })

  test("a foreign-workspace actor gets the same refusal as a missing project", async () => {
    const { db, project } = await fixture()
    const stranger = await seedOwner(db, { now: NOW })
    await expect(
      collectWeeklyProjectUpdateContext(db, stranger.actor, {
        now: NOW,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
    // A user that belongs to no workspace membership here: same answer,
    // without revealing anything about the project.
    const outsider = await seedOutsider(db, { now: NOW })
    const outsiderActor: WorkspaceActor = {
      email: outsider.email,
      kind: "human",
      role: "member",
      userId: outsider.userId,
      workspaceId: stranger.workspaceId,
    }
    await expect(
      collectWeeklyProjectUpdateContext(db, outsiderActor, {
        now: NOW,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
  })

  test("collecting leaves no record behind", async () => {
    const { db, owner, project } = await fixture()
    await collectWeeklyProjectUpdateContext(db, owner.actor, {
      now: NOW,
      projectId: project.id,
    })
    expect(await updateRows(db)).toEqual([])
    expect(await db.select().from(agentDraft)).toEqual([])
    expect(await db.select().from(agentRun)).toEqual([])
  })

  test("a closed project is refused with the normal update rule", async () => {
    const { db, owner, project } = await fixture()
    await updateProject(db, {
      actor: owner.actor,
      now: NOW,
      projectId: project.id,
      status: "completed",
    })
    await expect(
      collectWeeklyProjectUpdateContext(db, owner.actor, {
        now: NOW,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.projectClosed" })
  })
})

describe("weekly project update drafts", () => {
  test("proposes a pending weekly draft targeted at the run's project", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    expect(draft.kind).toBe(WEEKLY_UPDATE_DRAFT_KIND)
    expect(draft.status).toBe("pending")
    expect(draft.targetId).toBe(project.id)
    expect(draft.targetType).toBe("project")
    expect(JSON.parse(draft.payload).projectId).toBe(project.id)
  })

  test("a run without the project context cannot propose the weekly draft", async () => {
    const { db, owner, project } = await fixture()
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      now: NOW,
      prompt: "weekly: no context",
      provider: "fake",
    })
    await expect(
      proposeDraft(db, {
        kind: WEEKLY_UPDATE_DRAFT_KIND,
        payload: weeklyPayload(project.id),
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidTarget" })
  })

  test("a payload naming another project than the run context is refused", async () => {
    const { db, owner, project } = await fixture()
    const other = await createProject(db, {
      actor: owner.actor,
      name: "Other",
      now: NOW,
    })
    const run = await weeklyRun(db, owner.actor, project.id)
    await expect(
      proposeDraft(db, {
        kind: WEEKLY_UPDATE_DRAFT_KIND,
        payload: weeklyPayload(other.id),
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidTarget" })
    expect(
      await db
        .select({ id: agentDraft.id })
        .from(agentDraft)
        .where(eq(agentDraft.runId, run.id)),
    ).toEqual([])
  })

  test("keeps at most one pending weekly draft per project", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    const second = await weeklyRun(db, owner.actor, project.id)
    await expect(
      proposeDraft(db, {
        kind: WEEKLY_UPDATE_DRAFT_KIND,
        payload: weeklyPayload(project.id, "Second body"),
        run: second,
      }),
    ).rejects.toMatchObject({ key: "errors.weeklyProjectUpdate.pendingExists" })

    const pending = await getPendingWeeklyProjectUpdate(db, owner.actor, {
      projectId: project.id,
    })
    expect(pending?.id).toBe(draft.id)

    // Control: after the decision the slot is free again.
    await rejectDraft(db, owner.actor, { draftId: draft.id, now: NOW })
    const third = await weeklyRun(db, owner.actor, project.id)
    await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id, "Third body"),
      run: third,
    })
    expect(
      await getPendingWeeklyProjectUpdate(db, owner.actor, {
        projectId: project.id,
      }),
    ).toBeTruthy()
  })

  test("a weekly payload outside the schema is refused before anything is stored", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const base = weeklyPayload(project.id)
    const malformed: Record<string, unknown>[] = [
      { ...base, health: "bogus" },
      { ...base, body: "x".repeat(projectUpdateBodyMax + 1) },
      { ...base, body: "   " },
      { ...base, extraField: true },
      {
        ...base,
        sources: [
          {
            id: "x",
            ref: "",
            title: "y".repeat(301),
            type: "project",
            unknown: 1,
          },
        ],
      },
    ]
    for (const payload of malformed) {
      await expect(
        proposeDraft(db, {
          kind: WEEKLY_UPDATE_DRAFT_KIND,
          payload,
          run,
        }),
      ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    }
    expect(
      await db
        .select({ id: agentDraft.id })
        .from(agentDraft)
        .where(eq(agentDraft.runId, run.id)),
    ).toEqual([])
  })

  test("a server-side edit that empties the body or changes a fixed field is refused", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    await expect(
      applyDraft(db, owner.actor, {
        draftId: draft.id,
        edits: { body: "   ", health: "on_track" },
        now: NOW,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    await expect(
      applyDraft(db, owner.actor, {
        draftId: draft.id,
        edits: { body: "ok", health: "bogus" },
        now: NOW,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    const [row] = await db
      .select({ status: agentDraft.status })
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    expect(row?.status).toBe("pending")
    expect(await updateRows(db)).toEqual([])
  })

  test("publishes only on approval, through the normal update path with audit", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id, "Approved weekly body"),
      run,
    })
    // Proposing and reviewing publish nothing.
    expect(await updateRows(db)).toEqual([])

    const applied = await applyDraft(db, owner.actor, {
      draftId: draft.id,
      now: NOW,
    })
    expect(applied.status).toBe("applied")
    expect(applied.appliedRecordId).toBe(project.id)
    expect(applied.appliedRecordType).toBe("project")

    const rows = await updateRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      authorUserId: owner.userId,
      body: "Approved weekly body",
      health: "on_track",
      projectId: project.id,
      workspaceId: owner.workspaceId,
    })
    const [updated] = await db
      .select({
        health: projectTable.health,
        lastUpdateAt: projectTable.lastUpdateAt,
      })
      .from(projectTable)
      .where(eq(projectTable.id, project.id))
    expect(updated?.health).toBe("on_track")
    expect(Number(updated?.lastUpdateAt)).toBe(NOW.getTime())

    // The decision trail: who approved is recorded on the draft and in its
    // event, and the posted update carries the same author.
    expect(applied.decidedByUserId).toBe(owner.userId)
    expect(await eventCount(db, "project.update_posted")).toHaveLength(1)
    expect(await eventCount(db, "agent_draft.applied")).toHaveLength(1)
  })

  test("editing a draft changes body and health but never the sources", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    const applied = await applyDraft(db, owner.actor, {
      draftId: draft.id,
      edits: { body: "Human edited body", health: "at_risk" },
      now: NOW,
    })
    expect(applied.edited).toBe(true)
    const rows = await updateRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      body: "Human edited body",
      health: "at_risk",
    })
    // The applied payload keeps the server-fixed sources.
    const appliedPayload = JSON.parse(applied.appliedPayload ?? "{}")
    expect(appliedPayload.sources).toHaveLength(1)
    expect(appliedPayload.projectId).toBe(project.id)

    // Sources, project and window are not editable.
    const second = await weeklyRun(db, owner.actor, project.id)
    const another = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run: second,
    })
    await expect(
      applyDraft(db, owner.actor, {
        draftId: another.id,
        edits: { sources: [] },
        now: NOW,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    await expect(
      applyDraft(db, owner.actor, {
        draftId: another.id,
        edits: { projectId: "elsewhere" },
        now: NOW,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    expect(await updateRows(db)).toHaveLength(1)
    const [row] = await db
      .select({ status: agentDraft.status })
      .from(agentDraft)
      .where(eq(agentDraft.id, another.id))
    expect(row?.status).toBe("pending")
  })

  test("concurrent applications publish exactly one update and one decision", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    const outcomes = await Promise.allSettled([
      applyDraft(db, owner.actor, { draftId: draft.id, now: NOW }),
      applyDraft(db, owner.actor, { draftId: draft.id, now: NOW }),
    ])
    const fulfilled = outcomes.filter((item) => item.status === "fulfilled")
    expect(fulfilled).toHaveLength(1)
    expect(await updateRows(db)).toHaveLength(1)
    expect(await eventCount(db, "agent_draft.applied")).toHaveLength(1)
    expect(await eventCount(db, "project.update_posted")).toHaveLength(1)
  })

  test("a stored payload pointing at another project than the draft target cannot apply", async () => {
    const { db, owner, project } = await fixture()
    const other = await createProject(db, {
      actor: owner.actor,
      name: "Victim Project",
      now: NOW,
    })
    const run = await weeklyRun(db, owner.actor, project.id)
    // Bypass `proposeDraft` to plant the mismatch directly: the invariant is
    // enforced at apply time, not only by the proposal command.
    const planted = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    await db
      .update(agentDraft)
      .set({ payload: JSON.stringify(weeklyPayload(other.id)) })
      .where(eq(agentDraft.id, planted.id))
    await expect(
      applyDraft(db, owner.actor, { draftId: planted.id, now: NOW }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidTarget" })
    expect(await updateRows(db)).toEqual([])
    // Control: the same project's other cards are intact for a normal apply.
    const victimUpdates = await db
      .select({ id: projectUpdate.id })
      .from(projectUpdate)
      .where(eq(projectUpdate.projectId, other.id))
    expect(victimUpdates).toEqual([])
  })

  test("a weekly draft of a project completed meanwhile stays pending and says so", async () => {
    const { db, owner, project } = await fixture()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    await updateProject(db, {
      actor: owner.actor,
      now: NOW,
      projectId: project.id,
      status: "completed",
    })
    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id, now: NOW }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.projectClosed" })
    const [row] = await db
      .select({ status: agentDraft.status })
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    expect(row?.status).toBe("pending")
    expect(await updateRows(db)).toEqual([])
  })

  test("a foreign-workspace actor cannot read or apply the weekly draft", async () => {
    const { db, owner, project } = await fixture()
    const stranger = await seedOwner(db, { now: NOW })
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    expect(
      await getPendingWeeklyProjectUpdate(db, stranger.actor, {
        projectId: project.id,
      }),
    ).toBeNull()
    await expect(
      applyDraft(db, stranger.actor, { draftId: draft.id, now: NOW }),
    ).rejects.toMatchObject({ key: "errors.draft.notFound" })
    expect(await updateRows(db)).toEqual([])
  })

  test("getPendingWeeklyProjectUpdate follows the draft through its decision", async () => {
    const { db, owner, project } = await fixture()
    expect(
      await getPendingWeeklyProjectUpdate(db, owner.actor, {
        projectId: project.id,
      }),
    ).toBeNull()
    const run = await weeklyRun(db, owner.actor, project.id)
    const draft = await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    expect(
      await getPendingWeeklyProjectUpdate(db, owner.actor, {
        projectId: project.id,
      }),
    ).toMatchObject({ id: draft.id, kind: WEEKLY_UPDATE_DRAFT_KIND })
    await applyDraft(db, owner.actor, { draftId: draft.id, now: NOW })
    expect(
      await getPendingWeeklyProjectUpdate(db, owner.actor, {
        projectId: project.id,
      }),
    ).toBeNull()
  })

  test("the pending read keeps drafts of other projects out", async () => {
    const { db, owner, project } = await fixture()
    const other = await createProject(db, {
      actor: owner.actor,
      name: "Quiet Project",
      now: NOW,
    })
    const run = await weeklyRun(db, owner.actor, project.id)
    await proposeDraft(db, {
      kind: WEEKLY_UPDATE_DRAFT_KIND,
      payload: weeklyPayload(project.id),
      run,
    })
    expect(
      await getPendingWeeklyProjectUpdate(db, owner.actor, {
        projectId: other.id,
      }),
    ).toBeNull()
    const [pending] = await db
      .select({ id: agentDraft.id })
      .from(agentDraft)
      .where(
        and(
          eq(agentDraft.kind, WEEKLY_UPDATE_DRAFT_KIND),
          eq(agentDraft.targetId, project.id),
        ),
      )
      .orderBy(desc(agentDraft.createdAt))
    expect(pending).toBeTruthy()
  })
})
