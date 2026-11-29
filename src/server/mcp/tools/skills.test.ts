import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { SKILL_SCOPES, SKILL_STATUSES } from "@/lib/agent-fields"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createTeam } from "@/server/commands/workspace"
import { activityEvent, skill, skillVersion } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "../../mcp-tools"

function byId(id: string) {
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

const baseActor: WorkspaceActor = {
  email: "agent@cinzel.local",
  kind: "ai_agent",
  role: "owner",
  userId: "u_1",
  workspaceId: "w_1",
}

function agentOf(actor: WorkspaceActor, scopes: ApiScope[]): McpActor {
  return { ...actor, credentialId: "key_1", kind: "ai_agent", scopes }
}

const now = new Date("2026-10-02T12:00:00Z")

describe("skills catalog gates", () => {
  test("skills:read exposes the two reads, skills:write the four writes; scopes pin per tool", () => {
    expect(toolNamesForActor(agentOf(baseActor, ["skills:read"]))).toEqual([
      "get_skill",
      "list_skills",
    ])
    expect(toolNamesForActor(agentOf(baseActor, ["skills:write"]))).toEqual([
      "create_skill",
      "create_skill_version",
      "set_skill_status",
      "update_skill_meta",
    ])
    // A read-only workspace key sees none of them.
    expect(
      toolNamesForActor(agentOf(baseActor, ["workspace:read"])).filter((name) =>
        [
          "create_skill",
          "create_skill_version",
          "get_skill",
          "list_skills",
          "set_skill_status",
          "update_skill_meta",
        ].includes(name),
      ),
    ).toEqual([])
    expect(byId("list_skills").scope).toBe("skills:read")
    expect(byId("get_skill").scope).toBe("skills:read")
    expect(byId("create_skill").scope).toBe("skills:write")
    expect(byId("create_skill_version").scope).toBe("skills:write")
    expect(byId("set_skill_status").scope).toBe("skills:write")
    expect(byId("update_skill_meta").scope).toBe("skills:write")
  })

  test("list_skills and get_skill schemas mirror the transport", () => {
    const list = byId("list_skills").input
    for (const scope of SKILL_SCOPES) {
      expect(list.safeParse({ scope }).success, scope).toBe(true)
    }
    expect(list.safeParse({ scope: "squad" }).success).toBe(false)
    expect(list.safeParse({ surprise: true }).success).toBe(false)

    const get = byId("get_skill").input
    expect(get.safeParse({ skillId: "" }).success).toBe(false)
    expect(get.safeParse({ skillId: "x".repeat(64) }).success).toBe(true)
    expect(get.safeParse({ skillId: "x".repeat(65) }).success).toBe(false)
    expect(get.safeParse({ skillId: "s", surprise: true }).success).toBe(false)
  })

  test("the write schemas mirror the transport limits and stay strict", () => {
    const create = byId("create_skill").input
    expect(
      create.safeParse({
        bodyMarkdown: "body",
        description: "",
        name: "x".repeat(80),
        scope: "workspace",
      }).success,
    ).toBe(true)
    expect(
      create.safeParse({
        bodyMarkdown: "body",
        description: "",
        name: "x".repeat(81),
        scope: "workspace",
      }).success,
    ).toBe(false)
    expect(
      create.safeParse({
        bodyMarkdown: "",
        description: "",
        name: "Valid",
        scope: "workspace",
      }).success,
    ).toBe(false)
    expect(
      create.safeParse({
        bodyMarkdown: "x".repeat(12001),
        description: "",
        name: "Valid",
        scope: "workspace",
      }).success,
    ).toBe(false)
    expect(
      create.safeParse({
        bodyMarkdown: "body",
        description: "x".repeat(281),
        name: "Valid",
        scope: "workspace",
      }).success,
    ).toBe(false)
    expect(
      create.safeParse({
        bodyMarkdown: "body",
        description: "",
        name: "Valid",
        scope: "squad",
      }).success,
    ).toBe(false)
    expect(
      create.safeParse({
        bodyMarkdown: "body",
        description: "",
        name: "Valid",
        scope: "team",
        teamId: "t",
      }).success,
    ).toBe(true)
    expect(
      create.safeParse({ bodyMarkdown: "body", surprise: true }).success,
    ).toBe(false)

    const version = byId("create_skill_version").input
    expect(
      version.safeParse({
        bodyMarkdown: "body",
        expectedVersion: 1,
        skillId: "s",
      }).success,
    ).toBe(true)
    expect(
      version.safeParse({
        bodyMarkdown: "body",
        expectedVersion: 0,
        skillId: "s",
      }).success,
    ).toBe(false)
    expect(
      version.safeParse({
        bodyMarkdown: "body",
        expectedVersion: 1.5,
        skillId: "s",
      }).success,
    ).toBe(false)
    expect(
      version.safeParse({
        bodyMarkdown: "body",
        changeNote: "x".repeat(281),
        expectedVersion: 1,
        skillId: "s",
      }).success,
    ).toBe(false)

    const status = byId("set_skill_status").input
    for (const value of SKILL_STATUSES) {
      expect(
        status.safeParse({ skillId: "s", status: value }).success,
        value,
      ).toBe(true)
    }
    expect(
      status.safeParse({ skillId: "s", status: "deprecated" }).success,
    ).toBe(false)

    const meta = byId("update_skill_meta").input
    expect(meta.safeParse({ skillId: "s" }).success).toBe(false)
    expect(meta.safeParse({ name: "New", skillId: "s" }).success).toBe(true)
    expect(meta.safeParse({ description: "New", skillId: "s" }).success).toBe(
      true,
    )
    expect(meta.safeParse({ name: "x".repeat(81), skillId: "s" }).success).toBe(
      false,
    )
    expect(
      meta.safeParse({ description: "x".repeat(281), skillId: "s" }).success,
    ).toBe(false)
  })
})

describe("skills run through the commands", () => {
  test("list_skills sees workspace, team and own personal skills, never another member's personal skills", async () => {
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
    const workspaceSkill = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "workspace body",
        description: "Workspace guidance",
        name: "Workspace skill",
        scope: "workspace",
      },
    )
    expect(workspaceSkill.isError).toBeUndefined()
    const teamSkill = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(member.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "team body",
        description: "Team guidance",
        name: "Team skill",
        scope: "team",
        teamId: team.id,
      },
    )
    expect(teamSkill.isError).toBeUndefined()
    const ownPersonal = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(member.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "private body",
        description: "",
        name: "Member private",
        scope: "personal",
      },
    )
    expect(ownPersonal.isError).toBeUndefined()
    await runTool(
      byId("create_skill"),
      {
        actor: agentOf(teammate.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "teammate private body",
        description: "",
        name: "Teammate private",
        scope: "personal",
      },
    )

    const memberList = await runTool(
      byId("list_skills"),
      {
        actor: agentOf(member.actor, ["skills:read"]),
        db,
      },
      {},
    )
    expect(memberList.isError).toBeUndefined()
    const listed = parseText(memberList)
    expect(listed.map((row: { name: string }) => row.name)).toEqual([
      "Member private",
      "Team skill",
      "Workspace skill",
    ])
    // Personal scope: only the caller's own rows.
    const personalOnly = await runTool(
      byId("list_skills"),
      {
        actor: agentOf(member.actor, ["skills:read"]),
        db,
      },
      { scope: "personal" },
    )
    expect(parseText(personalOnly)).toHaveLength(1)
    expect(parseText(personalOnly)[0].name).toBe("Member private")
  })

  test("get_skill returns the detail with the immutable versions; foreign and foreign-personal skills are not found", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "# First",
        description: "Guidance",
        name: "Guided",
        scope: "workspace",
      },
    )
    expect(created.isError).toBeUndefined()
    const skillId = parseText(created).id
    await runTool(
      byId("create_skill_version"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "# Second",
        changeNote: "Revised",
        expectedVersion: 1,
        skillId,
      },
    )

    const found = await runTool(
      byId("get_skill"),
      {
        actor: agentOf(member.actor, ["skills:read"]),
        db,
      },
      { skillId },
    )
    expect(found.isError).toBeUndefined()
    const detail = parseText(found)
    expect(detail).toMatchObject({
      currentVersion: 2,
      description: "Guidance",
      name: "Guided",
      scope: "workspace",
      status: "active",
    })
    expect(detail.versions.map((v: { version: number }) => v.version)).toEqual([
      2, 1,
    ])
    expect(detail.versions[0]).toMatchObject({
      bodyMarkdown: "# Second",
      changeNote: "Revised",
      runCount: 0,
    })

    // A personal skill owned by another member is not found.
    const personal = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(member.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "private body",
        description: "",
        name: "Member only",
        scope: "personal",
      },
    )
    const personalId = parseText(personal).id
    const foreignPersonal = await runTool(
      byId("get_skill"),
      {
        actor: agentOf(owner.actor, ["skills:read"]),
        db,
      },
      { skillId: personalId },
    )
    expect(foreignPersonal.isError).toBe(true)
    expect(parseText(foreignPersonal)).toMatchObject({
      code: "NOT_FOUND",
      key: "errors.skill.notFound",
    })

    // A skill from another workspace is not found.
    const other = await seedOwner(db, { now })
    const foreign = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(other.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "abroad",
        description: "",
        name: "Foreign skill",
        scope: "workspace",
      },
    )
    const foreignRefused = await runTool(
      byId("get_skill"),
      {
        actor: agentOf(owner.actor, ["skills:read"]),
        db,
      },
      { skillId: parseText(foreign).id },
    )
    expect(parseText(foreignRefused)).toMatchObject({
      code: "NOT_FOUND",
      key: "errors.skill.notFound",
    })
  })

  test("create_skill returns the skill with its immutable version 1; a duplicate name is a conflict", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const created = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "body one",
        description: "",
        name: " Release ",
        scope: "workspace",
      },
    )
    expect(created.isError).toBeUndefined()
    expect(parseText(created)).toMatchObject({
      currentVersion: 1,
      name: "Release",
      scope: "workspace",
      status: "active",
    })
    const versions = await db
      .select()
      .from(skillVersion)
      .where(eq(skillVersion.skillId, parseText(created).id))
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({
      authorUserId: owner.userId,
      bodyMarkdown: "body one",
      version: 1,
    })

    const duplicate = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "body two",
        description: "",
        name: "release",
        scope: "workspace",
      },
    )
    expect(duplicate.isError).toBe(true)
    expect(parseText(duplicate)).toMatchObject({
      code: "CONFLICT",
      key: "errors.skill.nameTaken",
    })

    // A team skill without teamId, and a non-team skill with one, are invalid.
    const noTeam = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "body",
        description: "",
        name: "No team",
        scope: "team",
      },
    )
    expect(parseText(noTeam)).toMatchObject({ key: "errors.skill.invalid" })
    const withTeam = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "body",
        description: "",
        name: "With team",
        scope: "workspace",
        teamId: owner.teamId,
      },
    )
    expect(parseText(withTeam)).toMatchObject({ key: "errors.skill.invalid" })
  })

  test("writes by a keyed AI agent work like the human's and the audit records ai_agent", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const agent: McpActor = {
      ...owner.actor,
      credentialId: "key_agent",
      kind: "ai_agent",
      scopes: ["skills:write"],
    }
    const created = await runTool(
      byId("create_skill"),
      { actor: agent, db },
      {
        bodyMarkdown: "agent body",
        description: "Agent guidance",
        name: "Agent skill",
        scope: "workspace",
      },
    )
    expect(created.isError).toBeUndefined()
    const skillId = parseText(created).id

    const versioned = await runTool(
      byId("create_skill_version"),
      {
        actor: agent,
        db,
      },
      {
        bodyMarkdown: "agent revision",
        changeNote: "By the agent",
        expectedVersion: 1,
        skillId,
      },
    )
    expect(versioned.isError).toBeUndefined()
    const toggled = await runTool(
      byId("set_skill_status"),
      {
        actor: agent,
        db,
      },
      { skillId, status: "inactive" },
    )
    expect(toggled.isError).toBeUndefined()
    const meta = await runTool(
      byId("update_skill_meta"),
      {
        actor: agent,
        db,
      },
      { description: "Agent revised description", skillId },
    )
    expect(meta.isError).toBeUndefined()

    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, skillId),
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
          event.actorUserId === owner.userId,
      ),
    ).toBe(true)
  })

  test("the role checks stay: a member-role keyed agent cannot write a workspace-scope skill, but may own a personal one", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const agent: McpActor = {
      ...member.actor,
      credentialId: "key_member",
      kind: "ai_agent",
      scopes: ["skills:write"],
    }
    const refused = await runTool(
      byId("create_skill"),
      {
        actor: agent,
        db,
      },
      {
        bodyMarkdown: "body",
        description: "",
        name: "Workspace attempt",
        scope: "workspace",
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      code: "FORBIDDEN",
      key: "errors.skill.forbidden",
    })

    const allowed = await runTool(
      byId("create_skill"),
      {
        actor: agent,
        db,
      },
      {
        bodyMarkdown: "own body",
        description: "",
        name: "Member personal",
        scope: "personal",
      },
    )
    expect(allowed.isError).toBeUndefined()
    // The personal row carries no shared audit event.
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetId, parseText(allowed).id),
      }),
    ).toEqual([])
  })

  test("create_skill_version appends with the optimistic lock and keeps the previous bodies", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const created = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "one",
        description: "",
        name: "Locked",
        scope: "workspace",
      },
    )
    const skillId = parseText(created).id
    const appended = await runTool(
      byId("create_skill_version"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "two",
        expectedVersion: 1,
        skillId,
      },
    )
    expect(appended.isError).toBeUndefined()
    expect(parseText(appended)).toMatchObject({ version: 2 })

    const stale = await runTool(
      byId("create_skill_version"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "lost update",
        expectedVersion: 1,
        skillId,
      },
    )
    expect(parseText(stale)).toMatchObject({
      code: "CONFLICT",
      key: "errors.skill.versionConflict",
    })
    const rows = await db
      .select()
      .from(skillVersion)
      .where(eq(skillVersion.skillId, skillId))
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.version === 1)?.bodyMarkdown).toBe("one")
  })

  test("set_skill_status is a no-op on the current status; update_skill_meta without changes writes nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const created = await runTool(
      byId("create_skill"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      {
        bodyMarkdown: "body",
        description: "Stable",
        name: "Steady",
        scope: "workspace",
      },
    )
    const skillId = parseText(created).id

    const noopStatus = await runTool(
      byId("set_skill_status"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      { skillId, status: "active" },
    )
    expect(noopStatus.isError).toBeUndefined()
    expect(parseText(noopStatus)).toMatchObject({
      id: skillId,
      status: "active",
    })

    const updated = await runTool(
      byId("update_skill_meta"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      { description: "Steadier", skillId },
    )
    expect(parseText(updated)).toMatchObject({ description: "Steadier" })
    const noopMeta = await runTool(
      byId("update_skill_meta"),
      {
        actor: agentOf(owner.actor, ["skills:write"]),
        db,
      },
      { description: "Steadier", skillId },
    )
    expect(noopMeta.isError).toBeUndefined()

    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, skillId),
    })
    expect(events.map(({ type }) => type)).toEqual([
      "skill.created",
      "skill.updated",
    ])
    expect(
      await db.query.skill.findFirst({ where: eq(skill.id, skillId) }),
    ).toMatchObject({ currentVersion: 1, description: "Steadier" })
    expect(
      await db
        .select()
        .from(skillVersion)
        .where(and(eq(skillVersion.skillId, skillId))),
    ).toHaveLength(1)
  })
})
