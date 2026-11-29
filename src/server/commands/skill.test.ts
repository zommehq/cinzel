import { and, eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { AppDatabase } from "@/server/commands/types"
import {
  activityEvent,
  agentRun,
  agentRunSkill,
  skill,
  skillVersion,
} from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  createSkill,
  createSkillVersion,
  getSkill,
  listSkills,
  setSkillStatus,
  updateSkillMeta,
} from "./skill"
import { createTeam } from "./workspace"

const now = new Date("2026-09-25T12:00:00Z")

function failAtCommit(db: AppDatabase): AppDatabase {
  let runs = 0
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "run") {
        const value = Reflect.get(target, property, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<AppDatabase["run"]>) => {
        runs += 1
        if (runs === 2) throw new Error("injected commit failure")
        return db.run(...args)
      }
    },
  })
}

describe("skill commands", () => {
  test("creates the skill and immutable version 1 together", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })

    const created = await createSkill(db, owner.actor, {
      bodyMarkdown: "# Review",
      description: "Review guidance",
      name: " Review ",
      scope: "workspace",
      now,
    })

    expect(created).toMatchObject({
      currentVersion: 1,
      description: "Review guidance",
      name: "Review",
      scope: "workspace",
      status: "active",
      workspaceId: owner.workspaceId,
    })
    const versions = await db
      .select()
      .from(skillVersion)
      .where(eq(skillVersion.skillId, created.id))
    expect(versions).toMatchObject([
      {
        authorUserId: owner.userId,
        bodyMarkdown: "# Review",
        changeNote: null,
        version: 1,
        workspaceId: owner.workspaceId,
      },
    ])
  })

  // Mutation captured: omitting shared lifecycle events or including skill content exposes the wrong workspace audit contract.
  test("records shared skill lifecycle with fixed payloads and excludes personal skills", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const team = await createTeam(db, {
      actor: owner.actor,
      key: "OPS",
      name: "Operations",
      now,
    })
    const personal = await createSkill(db, member.actor, {
      bodyMarkdown: "private markdown",
      description: "private description",
      name: "Private skill",
      scope: "personal",
      now,
    })
    await createSkillVersion(db, member.actor, {
      bodyMarkdown: "private revision",
      changeNote: "private change note",
      expectedVersion: 1,
      now,
      skillId: personal.id,
    })
    await setSkillStatus(db, member.actor, {
      skillId: personal.id,
      status: "inactive",
      now,
    })
    await updateSkillMeta(db, member.actor, {
      description: "private updated description",
      name: "Private updated",
      skillId: personal.id,
      now,
    })
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.targetType, "skill")),
    ).toEqual([])

    const shared = await createSkill(db, member.actor, {
      bodyMarkdown: "do not copy this markdown",
      description: "do not copy this description",
      name: "do not copy this name",
      scope: "team",
      teamId: team.id,
      now,
    })
    const workspaceSkill = await createSkill(db, owner.actor, {
      bodyMarkdown: "workspace private markdown",
      description: "workspace private description",
      name: "Workspace skill",
      scope: "workspace",
      now,
    })
    await createSkillVersion(db, member.actor, {
      bodyMarkdown: "another private markdown body",
      changeNote: "another private change note",
      expectedVersion: 1,
      now,
      skillId: shared.id,
    })
    await setSkillStatus(db, member.actor, {
      skillId: shared.id,
      status: "inactive",
      now,
    })
    await updateSkillMeta(db, member.actor, {
      description: "updated private description",
      name: "updated private name",
      skillId: shared.id,
      now,
    })
    await setSkillStatus(db, member.actor, {
      skillId: shared.id,
      status: "inactive",
      now,
    })
    await updateSkillMeta(db, member.actor, {
      description: "updated private description",
      name: "updated private name",
      skillId: shared.id,
      now,
    })

    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, shared.id),
    })
    const workspaceCreated = await db.query.activityEvent.findFirst({
      where: eq(activityEvent.targetId, workspaceSkill.id),
    })
    expect(workspaceCreated).toMatchObject({
      payload: JSON.stringify({ scope: "workspace" }),
      targetId: workspaceSkill.id,
      targetType: "skill",
      type: "skill.created",
    })
    expect(events.map(({ type }) => type)).toEqual([
      "skill.created",
      "skill.version_created",
      "skill.status_changed",
      "skill.updated",
    ])
    expect(events.map(({ payload }) => JSON.parse(payload))).toEqual([
      { scope: "team" },
      { version: 2 },
      { from: "active", to: "inactive" },
      { fields: "name,description" },
    ])
    expect(
      events.every(
        (event) =>
          event.actorCredentialId === (member.actor.credentialId ?? null) &&
          event.actorKind === member.actor.kind &&
          event.actorUserId === member.userId &&
          event.targetType === "skill" &&
          event.workspaceId === owner.workspaceId,
      ),
    ).toBe(true)
    const eventPayloads = events.map(({ payload }) => payload).join(" ")
    expect(eventPayloads).not.toContain("do not copy")
    expect(eventPayloads).not.toContain("private description")
    expect(eventPayloads).not.toContain("markdown")
    expect(eventPayloads).not.toContain("change note")
    expect(eventPayloads).not.toContain("updated private")
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetId, personal.id),
      }),
    ).toEqual([])
  })

  // Mutation captured: dropping any event from the atomic batch must roll back its matching Skill write.
  test("rolls back every shared skill mutation when its event insert fails", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const shared = await createSkill(db, owner.actor, {
      bodyMarkdown: "initial body",
      description: "initial description",
      name: "Initial name",
      scope: "workspace",
      now,
    })
    const originalEventCount = (await db.select().from(activityEvent)).length
    await db.run(sql`
      create trigger fail_skill_events before insert on activity_event
      when new.targetType = 'skill'
      begin select raise(abort, 'injected skill event failure'); end
    `)

    await expect(
      createSkill(db, owner.actor, {
        bodyMarkdown: "new body",
        description: "new description",
        name: "New skill",
        scope: "workspace",
        now,
      }),
    ).rejects.toThrow(/injected skill event failure/)
    await expect(
      createSkillVersion(db, owner.actor, {
        bodyMarkdown: "next body",
        expectedVersion: 1,
        now,
        skillId: shared.id,
      }),
    ).rejects.toThrow(/injected skill event failure/)
    await expect(
      setSkillStatus(db, owner.actor, {
        skillId: shared.id,
        status: "inactive",
        now,
      }),
    ).rejects.toThrow(/injected skill event failure/)
    await expect(
      updateSkillMeta(db, owner.actor, {
        description: "changed description",
        name: "Changed name",
        skillId: shared.id,
        now,
      }),
    ).rejects.toThrow(/injected skill event failure/)

    await expect(getSkill(db, owner.actor, shared.id)).resolves.toMatchObject({
      currentVersion: 1,
      description: "initial description",
      name: "Initial name",
      status: "active",
      versions: [{ bodyMarkdown: "initial body", version: 1 }],
    })
    expect(await db.select().from(skill)).toHaveLength(1)
    expect(await db.select().from(skillVersion)).toHaveLength(1)
    expect(await db.select().from(activityEvent)).toHaveLength(
      originalEventCount,
    )
  })

  test("appends a version without changing the previous body and rejects a stale version", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const created = await createSkill(db, owner.actor, {
      bodyMarkdown: "Version one",
      description: "",
      name: "Versioned",
      scope: "workspace",
      now,
    })
    const [original] = await db
      .select()
      .from(skillVersion)
      .where(
        and(eq(skillVersion.skillId, created.id), eq(skillVersion.version, 1)),
      )
    if (!original) throw new Error("created version 1 was not found")

    await createSkillVersion(db, owner.actor, {
      bodyMarkdown: "Version two",
      changeNote: "Updated",
      expectedVersion: 1,
      now,
      skillId: created.id,
    })

    const detail = await getSkill(db, owner.actor, created.id)
    expect(detail.versions).toMatchObject([
      { bodyMarkdown: "Version two", changeNote: "Updated", version: 2 },
      { bodyMarkdown: "Version one", version: 1 },
    ])
    const [unchanged] = await db
      .select()
      .from(skillVersion)
      .where(eq(skillVersion.id, original.id))
    expect(unchanged?.bodyMarkdown).toBe("Version one")

    await createSkillVersion(db, owner.actor, {
      bodyMarkdown: "Version three",
      expectedVersion: 2,
      now,
      skillId: created.id,
    })

    await expect(
      createSkillVersion(db, owner.actor, {
        bodyMarkdown: "Lost update",
        expectedVersion: 1,
        skillId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.skill.versionConflict",
      status: 409,
    })
    expect(
      await db
        .select()
        .from(skillVersion)
        .where(eq(skillVersion.skillId, created.id)),
    ).toHaveLength(3)
    expect(
      await db.query.skill.findFirst({ where: eq(skill.id, created.id) }),
    ).toMatchObject({ currentVersion: 3 })
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetId, created.id),
      }),
    ).toHaveLength(3)

    // Mutation captured: two writers from one observed version must not both append or audit a winner.
    const concurrent = await Promise.allSettled([
      createSkillVersion(db, owner.actor, {
        bodyMarkdown: "Concurrent A",
        expectedVersion: 3,
        now,
        skillId: created.id,
      }),
      createSkillVersion(db, owner.actor, {
        bodyMarkdown: "Concurrent B",
        expectedVersion: 3,
        now,
        skillId: created.id,
      }),
    ])
    expect(
      concurrent.filter(({ status }) => status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      concurrent.filter(({ status }) => status === "rejected"),
    ).toHaveLength(1)
    expect(
      await db
        .select()
        .from(skillVersion)
        .where(eq(skillVersion.skillId, created.id)),
    ).toHaveLength(4)
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetId, created.id),
      }),
    ).toHaveLength(4)
  })

  test("rejects a duplicate name without regard to case", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const original = await createSkill(db, owner.actor, {
      bodyMarkdown: "body",
      description: "",
      name: "Release Checklist",
      scope: "workspace",
      now,
    })

    await expect(
      createSkill(db, owner.actor, {
        bodyMarkdown: "other body",
        description: "",
        name: "release checklist",
        scope: "workspace",
        now,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.skill.nameTaken",
      status: 409,
    })
    expect(await db.select().from(skill)).toHaveLength(1)
    expect(await db.select().from(skillVersion)).toHaveLength(1)

    const other = await createSkill(db, owner.actor, {
      bodyMarkdown: "other body",
      description: "",
      name: "Other skill",
      scope: "workspace",
      now,
    })
    const eventsBeforeDuplicateUpdate = (await db.select().from(activityEvent))
      .length
    await expect(
      updateSkillMeta(db, owner.actor, {
        name: original.name.toLowerCase(),
        skillId: other.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.skill.nameTaken",
      status: 409,
    })
    await expect(getSkill(db, owner.actor, other.id)).resolves.toMatchObject({
      name: "Other skill",
    })
    expect(await db.select().from(activityEvent)).toHaveLength(
      eventsBeforeDuplicateUpdate,
    )
  })

  test("rolls back both rows if the version 1 transaction cannot commit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })

    await expect(
      createSkill(failAtCommit(db), owner.actor, {
        bodyMarkdown: "body",
        description: "",
        name: "Atomic",
        scope: "workspace",
        now,
      }),
    ).rejects.toThrow("injected commit failure")

    expect(await db.select().from(skill)).toHaveLength(0)
    expect(await db.select().from(skillVersion)).toHaveLength(0)
  })

  test("a keyed AI agent mutates skills like its human user and the audit records ai_agent", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const agent: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_agent",
      kind: "ai_agent",
    }

    const created = await createSkill(db, agent, {
      bodyMarkdown: "agent body",
      description: "Agent guidance",
      name: "Agent skill",
      scope: "workspace",
      now,
    })
    expect(created).toMatchObject({
      currentVersion: 1,
      name: "Agent skill",
      status: "active",
    })

    const appended = await createSkillVersion(db, agent, {
      bodyMarkdown: "agent revision",
      changeNote: "By the agent",
      expectedVersion: 1,
      now,
      skillId: created.id,
    })
    expect(appended).toMatchObject({ version: 2 })

    const toggled = await setSkillStatus(db, agent, {
      now,
      skillId: created.id,
      status: "inactive",
    })
    expect(toggled).toMatchObject({ status: "inactive" })

    const meta = await updateSkillMeta(db, agent, {
      description: "Agent revised description",
      skillId: created.id,
    })
    expect(meta).toMatchObject({ description: "Agent revised description" })

    // The human-equivalent writes are audited as the accountable agent.
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, created.id),
    })
    expect(events.map(({ type }) => type)).toEqual([
      "skill.created",
      "skill.version_created",
      "skill.status_changed",
      "skill.updated",
    ])
    expect(
      events.every(
        (event) =>
          event.actorKind === "ai_agent" &&
          event.actorCredentialId === "key_agent" &&
          event.actorUserId === owner.userId &&
          event.workspaceId === owner.workspaceId,
      ),
    ).toBe(true)

    // A keyed agent keeps the same role gate: a member-role agent may not
    // write a workspace-scope skill.
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const memberAgent: WorkspaceActor = {
      ...member.actor,
      credentialId: "key_member",
      kind: "ai_agent",
    }
    await expect(
      createSkill(db, memberAgent, {
        bodyMarkdown: "body",
        description: "",
        name: "Workspace attempt",
        scope: "workspace",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.skill.forbidden" })
  })

  test("enforces workspace, team, and personal permissions and hides another user's personal skill", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const teammate = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const team = await createTeam(db, {
      actor: owner.actor,
      key: "OPS",
      name: "Operations",
      now,
    })

    await expect(
      createSkill(db, member.actor, {
        bodyMarkdown: "body",
        description: "",
        name: "Workspace",
        scope: "workspace",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.skill.forbidden" })

    const teamSkill = await createSkill(db, member.actor, {
      bodyMarkdown: "team body",
      description: "",
      name: "Team",
      scope: "team",
      teamId: team.id,
      now,
    })
    expect(teamSkill.scope).toBe("team")
    const outsider = await seedOwner(db, { now })
    const eventsBeforeForeignWrite = (await db.select().from(activityEvent))
      .length
    await expect(
      updateSkillMeta(db, outsider.actor, {
        name: "Foreign update",
        skillId: teamSkill.id,
      }),
    ).rejects.toMatchObject({ key: "errors.skill.notFound" })
    expect(await db.select().from(activityEvent)).toHaveLength(
      eventsBeforeForeignWrite,
    )

    const personal = await createSkill(db, member.actor, {
      bodyMarkdown: "private body",
      description: "",
      name: "Private",
      scope: "personal",
      now,
    })
    await updateSkillMeta(db, member.actor, {
      description: "Personal note",
      skillId: personal.id,
    })
    await expect(
      getSkill(db, teammate.actor, personal.id),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await listSkills(db, teammate.actor)).not.toContainEqual(
      expect.objectContaining({ id: personal.id }),
    )
    expect(await listSkills(db, member.actor)).toContainEqual(
      expect.objectContaining({ id: personal.id }),
    )

    const aiActor: WorkspaceActor = { ...owner.actor, kind: "ai_agent" }
    const eventCountBeforeAiWrites = (await db.select().from(activityEvent))
      .length
    // An agent actor without a credentialId is not accountable to an API key:
    // every skill write is refused before it touches the database.
    await expect(
      createSkill(db, aiActor, {
        bodyMarkdown: "body",
        description: "",
        name: "Read only",
        scope: "team",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    await expect(
      createSkillVersion(db, aiActor, {
        bodyMarkdown: "",
        expectedVersion: 0,
        skillId: "missing",
      }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    await expect(
      setSkillStatus(db, aiActor, {
        skillId: "missing",
        status: "inactive",
      }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    await expect(
      updateSkillMeta(db, aiActor, { skillId: "missing" }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    expect(await db.select().from(activityEvent)).toHaveLength(
      eventCountBeforeAiWrites,
    )

    await expect(
      createSkill(db, member.actor, {
        bodyMarkdown: "body",
        description: "",
        name: "Foreign team",
        scope: "team",
        teamId: "missing-team",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.skill.invalid" })
  })

  test("lists by scope and reports per-version run feedback counts", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const created = await createSkill(db, owner.actor, {
      bodyMarkdown: "body",
      description: "",
      name: "Metrics",
      scope: "workspace",
      now,
    })
    const version = await db.query.skillVersion.findFirst({
      where: and(
        eq(skillVersion.skillId, created.id),
        eq(skillVersion.version, 1),
      ),
    })
    if (!version) throw new Error("created version 1 was not found")

    const feedbackValues = ["up", "down", null]
    for (const [index, feedback] of feedbackValues.entries()) {
      const runId = `run-${index}`
      await db.insert(agentRun).values({
        actorCredentialId: null,
        actorUserId: owner.userId,
        contextId: null,
        contextType: "none",
        errorKey: null,
        feedback,
        feedbackByUserId: null,
        feedbackNote: null,
        finishedAt: now,
        id: runId,
        inputTokens: null,
        model: "test",
        outputTokens: null,
        prompt: "prompt",
        provider: "fake",
        resultText: null,
        reviewStatus: "reviewed",
        startedAt: now,
        status: "completed",
        workspaceId: owner.workspaceId,
      })
      await db.insert(agentRunSkill).values({
        position: index,
        runId,
        skillVersionId: version.id,
        workspaceId: owner.workspaceId,
      })
    }

    const detail = await getSkill(db, owner.actor, created.id)
    expect(detail.versions[0]).toMatchObject({
      feedbackDownCount: 1,
      feedbackUpCount: 1,
      runCount: 3,
      version: 1,
    })
    await setSkillStatus(db, owner.actor, {
      skillId: created.id,
      status: "inactive",
      now,
    })
    expect(await getSkill(db, owner.actor, created.id)).toMatchObject({
      status: "inactive",
    })
    expect(
      await listSkills(db, owner.actor, { scope: "workspace" }),
    ).toMatchObject([{ id: created.id, status: "inactive" }])
  })

  test("validates skill field lengths", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const input = { description: "", name: "Valid" }
    await expect(
      createSkill(db, owner.actor, {
        ...input,
        bodyMarkdown: "",
        scope: "workspace",
      }),
    ).rejects.toMatchObject({ key: "errors.skill.invalid" })
    await expect(
      createSkill(db, owner.actor, {
        ...input,
        bodyMarkdown: "x".repeat(12001),
        scope: "workspace",
      }),
    ).rejects.toMatchObject({ key: "errors.skill.invalid" })
    await expect(
      createSkill(db, owner.actor, {
        ...input,
        bodyMarkdown: "body",
        name: "x".repeat(81),
        scope: "workspace",
      }),
    ).rejects.toMatchObject({ key: "errors.skill.invalid" })
    await expect(
      createSkill(db, owner.actor, {
        ...input,
        bodyMarkdown: "body",
        description: "x".repeat(281),
        scope: "workspace",
      }),
    ).rejects.toMatchObject({ key: "errors.skill.invalid" })
    expect(await db.select().from(skill)).toHaveLength(0)
    expect(await db.select().from(skillVersion)).toHaveLength(0)
  })
})
