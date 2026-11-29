import { describe, expect, test } from "vitest"
import { createIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import { createSkill, setSkillStatus } from "@/server/commands/skill"
import { createTeam } from "@/server/commands/workspace"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { resolveSkillsForRun, type SkillRunContext } from "./skill-resolution"

const now = new Date("2026-09-25T12:00:00Z")

describe("resolveSkillsForRun", () => {
  test("orders workspace skills by name, then the context team, then the actor's personal skills", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const contextIssue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Context issue",
    })
    const teamSkill = await createSkill(db, owner.actor, {
      bodyMarkdown: "team",
      description: "",
      name: "Team guidance",
      scope: "team",
      teamId: owner.teamId,
      now,
    })
    await createSkill(db, owner.actor, {
      bodyMarkdown: "workspace-z",
      description: "",
      name: "Zebra",
      scope: "workspace",
      now,
    })
    await createSkill(db, owner.actor, {
      bodyMarkdown: "workspace-a",
      description: "",
      name: "Alpha",
      scope: "workspace",
      now,
    })
    const personal = await createSkill(db, owner.actor, {
      bodyMarkdown: "personal",
      description: "",
      name: "My guidance",
      scope: "personal",
      now,
    })

    const resolved = await resolveSkillsForRun(db, owner.actor, {
      contextId: contextIssue.id,
      contextType: "issue",
    })
    expect(resolved.map(({ name, scope }) => [name, scope])).toEqual([
      ["Alpha", "workspace"],
      ["Zebra", "workspace"],
      ["Team guidance", "team"],
      ["My guidance", "personal"],
    ])
    expect(resolved[2]).toMatchObject({
      body: "team",
      name: "Team guidance",
      scope: "team",
      skillId: teamSkill.id,
      version: 1,
      versionId: expect.any(String),
    })

    await setSkillStatus(db, owner.actor, {
      skillId: teamSkill.id,
      status: "inactive",
      now,
    })
    const afterDeactivation = await resolveSkillsForRun(db, owner.actor, {
      contextId: contextIssue.id,
      contextType: "issue",
    })
    expect(afterDeactivation.map(({ skillId }) => skillId)).not.toContain(
      teamSkill.id,
    )
    expect(afterDeactivation.map(({ skillId }) => skillId)).toContain(
      personal.id,
    )
  })

  test("uses the issue team and project's primary team", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const otherTeam = await createTeam(db, {
      actor: owner.actor,
      key: "DOC",
      name: "Docs",
      now,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: otherTeam.id,
      title: "Document behavior",
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Docs project",
      now,
      primaryTeamId: otherTeam.id,
    })
    await createSkill(db, owner.actor, {
      bodyMarkdown: "platform",
      description: "",
      name: "Platform rules",
      scope: "team",
      teamId: owner.teamId,
      now,
    })
    const docsSkill = await createSkill(db, owner.actor, {
      bodyMarkdown: "docs",
      description: "",
      name: "Docs rules",
      scope: "team",
      teamId: otherTeam.id,
      now,
    })

    const contexts: SkillRunContext[] = [
      { contextId: issue.id, contextType: "issue" },
      { contextId: project.id, contextType: "project" },
    ]
    for (const context of contexts) {
      const resolved = await resolveSkillsForRun(db, owner.actor, context)
      expect(resolved.map(({ skillId }) => skillId)).toEqual([docsSkill.id])
    }
  })

  test("stops before the first skill that would exceed 12000 characters", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const contextIssue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Context issue",
    })
    const workspace = await createSkill(db, owner.actor, {
      bodyMarkdown: "w".repeat(9000),
      description: "",
      name: "Workspace",
      scope: "workspace",
      now,
    })
    const team = await createSkill(db, owner.actor, {
      bodyMarkdown: "t".repeat(3001),
      description: "",
      name: "Team",
      scope: "team",
      teamId: owner.teamId,
      now,
    })
    const personal = await createSkill(db, owner.actor, {
      bodyMarkdown: "p",
      description: "",
      name: "Personal",
      scope: "personal",
      now,
    })

    const resolved = await resolveSkillsForRun(db, owner.actor, {
      contextId: contextIssue.id,
      contextType: "issue",
    })
    expect(resolved.map(({ skillId }) => skillId)).toEqual([workspace.id])
    expect(
      resolved.some(
        ({ skillId }) => skillId === team.id || skillId === personal.id,
      ),
    ).toBe(false)
  })

  test("includes a body that reaches exactly 12000 characters", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const skill = await createSkill(db, owner.actor, {
      bodyMarkdown: "x".repeat(12000),
      description: "",
      name: "Exactly full",
      scope: "workspace",
      now,
    })
    const resolved = await resolveSkillsForRun(db, owner.actor, {
      contextId: null,
      contextType: "none",
    })
    expect(resolved).toMatchObject([
      { skillId: skill.id, body: "x".repeat(12000) },
    ])
  })
})
