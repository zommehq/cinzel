import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import { activityEvent, intake } from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { createArtifact, restoreArtifact, trashArtifact } from "./artifact"
import { createIntake } from "./intake"
import type { ActivityTargetType } from "./issue"
import { createIssue } from "./issue"
import { createProject } from "./project"
import { createSkill } from "./skill"
import type { AppDatabase } from "./types"
import { createView, updateView } from "./view"
import {
  listActivityEventLinkOptions,
  listWorkspaceActivity,
} from "./workspace-activity"

interface ActivityFixture {
  actorKind?: "human" | "ai_agent" | "root"
  actorUserId?: string | null
  createdAt: Date
  id?: string
  issueId?: string | null
  payload?: string
  targetId: string
  targetType: ActivityTargetType
  type: string
  workspaceId: string
}

async function insertActivity(db: AppDatabase, input: ActivityFixture) {
  await db.insert(activityEvent).values({
    actorCredentialId: null,
    actorKind: input.actorKind ?? "human",
    actorUserId: input.actorUserId ?? null,
    createdAt: input.createdAt,
    id: input.id ?? generateId(),
    issueId: input.issueId ?? null,
    payload: input.payload ?? "{}",
    targetId: input.targetId,
    targetType: input.targetType,
    type: input.type,
    workspaceId: input.workspaceId,
  })
}

const at = (milliseconds: number) => new Date(milliseconds)

describe("workspace activity", () => {
  // Mutation captured: removing workspace scoping exposes foreign events and losing the cursor drops older choices.
  test("paginates safe event link options and resolves an older event by id", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    for (let index = 0; index < 51; index += 1) {
      await insertActivity(db, {
        createdAt: at(1_900_000_000_000 + index),
        id: `link-option-${String(index).padStart(2, "0")}`,
        payload: `{"secret":"private-${index}"}`,
        targetId: "record",
        targetType: "project",
        type: "project.updated",
        workspaceId: owner.workspaceId,
      })
    }
    await insertActivity(db, {
      createdAt: at(1_900_000_000_100),
      id: "foreign-link-option",
      payload: '{"secret":"foreign"}',
      targetId: "record",
      targetType: "project",
      type: "project.updated",
      workspaceId: outside.workspaceId,
    })

    const first = await listActivityEventLinkOptions(db, owner.actor, {
      limit: 50,
    })
    expect(first.items).toHaveLength(50)
    expect(first.items[0]?.id).toBe("link-option-50")
    expect(first.items.some((item) => item.id === "foreign-link-option")).toBe(
      false,
    )
    expect(first.items[0]).not.toHaveProperty("payload")
    expect(first.nextCursor).not.toBeNull()
    const second = await listActivityEventLinkOptions(db, owner.actor, {
      cursor: first.nextCursor,
      limit: 50,
    })
    expect(second.items.map((item) => item.id)).toContain("link-option-00")
    expect(second.nextCursor).toBeNull()

    const oldEvent = await listWorkspaceActivity(db, owner.actor, {
      eventId: "link-option-00",
      targetType: "project",
    })
    expect(oldEvent.items).toMatchObject([
      {
        id: "link-option-00",
        targetType: "project",
        type: "project.updated",
      },
    ])
    const hidden = await listWorkspaceActivity(db, owner.actor, {
      eventId: "foreign-link-option",
    })
    expect(hidden.items).toEqual([])
  })

  test("validates cursors and clamps activity event link option limits", async () => {
    // Mutation captured: bypassing decodeCursor accepts malformed input; removing the 1..100 clamp breaks both page-size bounds.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (let index = 0; index < 101; index += 1) {
      await insertActivity(db, {
        createdAt: at(1_900_000_001_000 + index),
        id: `link-option-limit-${String(index).padStart(3, "0")}`,
        targetId: owner.workspaceId,
        targetType: "workspace",
        type: "workspace.updated",
        workspaceId: owner.workspaceId,
      })
    }

    await expect(
      listActivityEventLinkOptions(db, owner.actor, {
        cursor: "invalid-cursor",
      }),
    ).rejects.toMatchObject({
      key: "errors.common.unknown",
      constructor: ValidationError,
    })

    const minimum = await listActivityEventLinkOptions(db, owner.actor, {
      limit: 0,
    })
    const maximum = await listActivityEventLinkOptions(db, owner.actor, {
      limit: 101,
    })
    expect(minimum.items).toHaveLength(1)
    expect(maximum.items).toHaveLength(100)
    expect(maximum.nextCursor).not.toBeNull()
  })

  test("lists issue, project, and member events newest first with joined titles", async () => {
    // Mutation captured: dropping a target join makes its title unresolved.
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Workspace feed",
      now: at(1_800_000_000_100),
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now: at(1_800_000_000_200),
      teamId: owner.teamId,
      title: "Show workspace activity",
    })
    await insertActivity(db, {
      actorUserId: owner.userId,
      createdAt: at(1_800_000_000_300),
      id: "member-event",
      payload: '{"action":"added"}',
      targetId: owner.userId,
      targetType: "member",
      type: "member.joined",
      workspaceId: owner.workspaceId,
    })

    queries.length = 0
    const page = await listWorkspaceActivity(db, owner.actor, {})
    expect(queries).toHaveLength(1)
    expect(page.items.map((item) => item.type)).toEqual([
      "member.joined",
      "issue.created",
      "project.created",
      "workspace.created",
    ])
    expect(page.items[0]).toMatchObject({
      actor: {
        id: owner.userId,
        image: null,
        kind: "human",
        name: "Owner",
      },
      runId: null,
      payload: {},
      targetTitle: null,
    })
    expect(page.items[1]?.targetTitle).toBe(
      `${issue.key} · Show workspace activity`,
    )
    expect(page.items[2]).toMatchObject({
      targetId: project.id,
      targetTitle: "Workspace feed",
    })
  })

  test("preserves root actors and recovered member payloads in the workspace feed", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await insertActivity(db, {
      actorKind: "root",
      actorUserId: owner.userId,
      createdAt: at(1_800_000_000_400),
      id: "member-recovered-event",
      payload: '{"previousRole":null,"role":"owner"}',
      targetId: owner.userId,
      targetType: "member",
      type: "member.recovered",
      workspaceId: owner.workspaceId,
    })

    const page = await listWorkspaceActivity(db, owner.actor, {
      actorKind: "root",
    })
    expect(page.items).toMatchObject([
      {
        actor: { id: owner.userId, kind: "root", name: "Owner" },
        payload: { previousRole: null, role: "owner" },
        targetId: owner.userId,
        targetType: "member",
        type: "member.recovered",
      },
    ])
  })

  test("keeps artifact event titles and scopes link availability across trash and restore", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db)
    const ownArtifact = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: at(1_800_000_001_000),
      title: "Owner document",
    })
    const foreignArtifact = await createArtifact(db, other.actor, {
      kind: "spec",
      now: at(1_800_000_001_100),
      title: "Foreign document",
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_001_200),
      id: "cross-workspace-artifact-target",
      targetId: foreignArtifact.id,
      targetType: "artifact",
      type: "artifact.deleted",
      workspaceId: owner.workspaceId,
    })

    const activePage = await listWorkspaceActivity(db, owner.actor, {})
    expect(
      activePage.items.find(
        (item) =>
          item.targetId === ownArtifact.id && item.type === "artifact.created",
      ),
    ).toMatchObject({
      artifactAvailable: true,
      targetTitle: "Owner document",
    })

    await trashArtifact(db, owner.actor, {
      artifactId: ownArtifact.id,
      now: at(1_800_000_001_300),
    })
    const trashedPage = await listWorkspaceActivity(db, owner.actor, {})
    const deletedEvent = trashedPage.items.find(
      (item) =>
        item.targetId === ownArtifact.id && item.type === "artifact.deleted",
    )
    expect(deletedEvent).toMatchObject({
      artifactAvailable: false,
      targetTitle: "Owner document",
      targetType: "artifact",
    })
    expect(
      trashedPage.items.find(
        (item) => item.id === "cross-workspace-artifact-target",
      ),
    ).toMatchObject({
      artifactAvailable: false,
      targetTitle: null,
    })

    await restoreArtifact(db, owner.actor, {
      artifactId: ownArtifact.id,
      now: at(1_800_000_001_400),
    })
    const restoredPage = await listWorkspaceActivity(db, owner.actor, {})
    expect(
      restoredPage.items.find((item) => item.id === deletedEvent?.id),
    ).toMatchObject({
      artifactAvailable: true,
      targetTitle: "Owner document",
      targetType: "artifact",
    })
    const otherPage = await listWorkspaceActivity(db, other.actor, {})
    expect(
      otherPage.items.find(
        (item) =>
          item.targetId === foreignArtifact.id &&
          item.type === "artifact.created",
      ),
    ).toMatchObject({
      artifactAvailable: true,
      targetTitle: "Foreign document",
    })
  })

  // Mutation captured: returning draft payload fields exposes more than the run id.
  test("returns only the run id from AI draft activity payloads", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await insertActivity(db, {
      actorUserId: owner.userId,
      createdAt: at(1_800_000_000_400),
      payload: JSON.stringify({
        draftId: "draft-private",
        kind: "artifact.create",
        runId: "550e8400-e29b-41d4-a716-446655440000",
      }),
      targetId: "artifact",
      targetType: "artifact",
      type: "agent_draft.rejected",
      workspaceId: owner.workspaceId,
    })

    const page = await listWorkspaceActivity(db, owner.actor, {})
    expect(page.items).toMatchObject([
      { runId: "550e8400-e29b-41d4-a716-446655440000" },
      { payload: {}, runId: null, type: "workspace.created" },
    ])
    expect(page.items[0]?.payload).toBeNull()
  })

  test("projects legacy payloads before returning workspace activity", async () => {
    // Mutation captured: returning a legacy row's parsed JSON leaks unknown scalar, URL, and nested data.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await insertActivity(db, {
      createdAt: at(1_800_000_000_500),
      id: "legacy-status-event",
      payload: JSON.stringify({
        From: "secret-case-variant",
        from: "todo",
        nested: { marker: "secret-nested" },
        to: "in_progress",
        url: "https://example.invalid/path?token=secret-query",
      }),
      targetId: "issue-id",
      targetType: "issue",
      type: "issue.status_changed",
      workspaceId: owner.workspaceId,
    })

    const result = await listWorkspaceActivity(db, owner.actor, {
      eventId: "legacy-status-event",
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(
      /secret-case-variant|secret-nested|secret-query/,
    )
    expect(result.items[0]?.payload).toEqual({
      from: "todo",
      to: "in_progress",
    })
  })

  test("combines actor kind, target type, and actor user filters", async () => {
    // Mutation captured: omitting a filter predicate includes a nonmatching row.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const common = {
      createdAt: at(1_800_000_001_000),
      targetId: "target",
      workspaceId: owner.workspaceId,
    }
    await insertActivity(db, {
      ...common,
      actorUserId: owner.userId,
      id: "human-workspace",
      targetType: "workspace",
      type: "workspace.updated",
    })
    await insertActivity(db, {
      ...common,
      actorKind: "ai_agent",
      actorUserId: owner.userId,
      id: "agent-workspace",
      targetType: "workspace",
      type: "workspace.updated",
    })
    await insertActivity(db, {
      ...common,
      actorUserId: null,
      id: "anonymous-project",
      targetType: "project",
      type: "project.updated",
    })

    const agentEvents = await listWorkspaceActivity(db, owner.actor, {
      actorKind: "ai_agent",
    })
    const projectEvents = await listWorkspaceActivity(db, owner.actor, {
      targetType: "project",
    })
    const ownerEvents = await listWorkspaceActivity(db, owner.actor, {
      actorUserId: owner.userId,
    })
    const combinedFilter = await listWorkspaceActivity(db, owner.actor, {
      actorKind: "ai_agent",
      actorUserId: owner.userId,
      targetType: "workspace",
    })
    expect(agentEvents.items.map((item) => item.id)).toEqual([
      "agent-workspace",
    ])
    expect(agentEvents.items[0]?.actor.kind).toBe("ai_agent")
    expect(projectEvents.items.map((item) => item.id)).toEqual([
      "anonymous-project",
    ])
    expect(ownerEvents.items.map((item) => item.id)).toEqual([
      "human-workspace",
      "agent-workspace",
      expect.any(String),
    ])
    expect(ownerEvents.items.at(-1)).toMatchObject({
      actor: { id: owner.userId, kind: "human" },
      payload: {},
      targetType: "workspace",
      type: "workspace.created",
    })
    expect(combinedFilter.items.map((item) => item.id)).toEqual([
      "agent-workspace",
    ])
  })

  test("paginates same-time events without repeating rows", async () => {
    // Mutation captured: dropping the cursor id tie-break repeats same-time rows.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (let index = 0; index < 5; index += 1) {
      await insertActivity(db, {
        createdAt: at(1_800_000_002_000),
        id: `event-${index}`,
        targetId: owner.workspaceId,
        targetType: "workspace",
        type: "workspace.updated",
        workspaceId: owner.workspaceId,
      })
    }

    const first = await listWorkspaceActivity(db, owner.actor, { limit: 2 })
    const second = await listWorkspaceActivity(db, owner.actor, {
      cursor: first.nextCursor,
      limit: 2,
    })
    const third = await listWorkspaceActivity(db, owner.actor, {
      cursor: second.nextCursor,
      limit: 2,
    })
    const ids = [first, second, third].flatMap((page) =>
      page.items.map((item) => item.id),
    )

    expect(first.items.map((item) => item.id)).toEqual(["event-4", "event-3"])
    expect(second.items.map((item) => item.id)).toEqual(["event-2", "event-1"])
    expect(third.items.map((item) => item.id)).toEqual([
      "event-0",
      expect.any(String),
    ])
    expect(third.items.at(-1)).toMatchObject({
      payload: {},
      type: "workspace.created",
    })
    expect(third.nextCursor).toBeNull()
    expect(new Set(ids).size).toBe(6)
  })

  test("isolates workspace events and target joins, and falls back for bad payloads", async () => {
    // Mutation captured: removing workspace predicates exposes another tenant's title.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other-feed@cinzel.local" })
    const foreignProject = await createProject(db, {
      actor: other.actor,
      name: "Foreign project title",
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_003_000),
      id: "foreign-target",
      payload: "not-json",
      targetId: foreignProject.id,
      targetType: "project",
      type: "project.updated",
      workspaceId: owner.workspaceId,
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_003_100),
      id: "missing-target",
      targetId: "missing-issue",
      targetType: "issue",
      type: "issue.updated",
      workspaceId: owner.workspaceId,
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_003_200),
      id: "other-workspace-event",
      targetId: foreignProject.id,
      targetType: "project",
      type: "project.updated",
      workspaceId: other.workspaceId,
    })

    const page = await listWorkspaceActivity(db, owner.actor, {})
    expect(page.items.map((item) => item.id)).toEqual([
      "missing-target",
      "foreign-target",
      expect.any(String),
    ])
    expect(page.items[0]?.targetTitle).toBeNull()
    expect(page.items[1]).toMatchObject({
      payload: {},
      runId: null,
      targetTitle: null,
    })
    expect(page.items[2]).toMatchObject({
      payload: {},
      targetType: "workspace",
      type: "workspace.created",
    })
  })

  test("rejects an invalid cursor with a validation error", async () => {
    // Mutation captured: treating a malformed cursor as absent returns page one.
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    await expect(
      listWorkspaceActivity(db, owner.actor, { cursor: "invalid-cursor" }),
    ).rejects.toMatchObject({
      key: "errors.common.unknown",
      constructor: ValidationError,
    })
  })

  test("clamps requested page sizes to the supported range", async () => {
    // Mutation captured: skipping limit clamping returns zero or over 100 rows.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (let index = 0; index < 101; index += 1) {
      await insertActivity(db, {
        createdAt: at(1_800_000_004_000 + index),
        id: `limit-${index}`,
        targetId: owner.workspaceId,
        targetType: "workspace",
        type: "workspace.updated",
        workspaceId: owner.workspaceId,
      })
    }

    const minimum = await listWorkspaceActivity(db, owner.actor, { limit: 0 })
    const maximum = await listWorkspaceActivity(db, owner.actor, { limit: 101 })
    expect(minimum.items).toHaveLength(1)
    expect(maximum.items).toHaveLength(100)
    expect(maximum.nextCursor).not.toBeNull()
  })

  test("resolves intake events inside the workspace and falls back when the intake is gone", async () => {
    // Mutation captured: dropping the workspace predicate on the intake join exposes another tenant's title.
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const other = await seedOwner(db, {
      email: "other-intake-feed@cinzel.local",
    })
    const visible = await createIntake(db, {
      actor: owner.actor,
      context: "secret context",
      expectedOutcome: "secret outcome",
      now: at(1_800_000_005_000),
      teamId: owner.teamId,
      title: "Queue this request",
    })
    const removed = await createIntake(db, {
      actor: owner.actor,
      now: at(1_800_000_005_100),
      teamId: owner.teamId,
      title: "Gone request",
    })
    const foreign = await createIntake(db, {
      actor: other.actor,
      now: at(1_800_000_005_200),
      teamId: other.teamId,
      title: "Foreign intake title",
    })
    await db.delete(intake).where(eq(intake.id, removed.id))
    await insertActivity(db, {
      createdAt: at(1_800_000_005_050),
      id: "legacy-visible-intake",
      payload: JSON.stringify({
        context: "secret context",
        declineReason: "leaked reason",
        status: "open",
        teamId: owner.teamId,
      }),
      targetId: visible.id,
      targetType: "intake",
      type: "intake.created",
      workspaceId: owner.workspaceId,
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_005_300),
      id: "foreign-intake-target",
      payload: JSON.stringify({
        declineReason: "leaked reason",
        status: "open",
        teamId: other.teamId,
      }),
      targetId: foreign.id,
      targetType: "intake",
      type: "intake.created",
      workspaceId: owner.workspaceId,
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_005_400),
      id: "intake-decision",
      payload: JSON.stringify({
        declineReason: "leaked reason",
        from: "open",
        note: "private note",
        to: "declined",
      }),
      targetId: visible.id,
      targetType: "intake",
      type: "intake.declined",
      workspaceId: owner.workspaceId,
    })
    await insertActivity(db, {
      createdAt: at(1_800_000_005_500),
      id: "not-an-intake",
      targetId: "project-target",
      targetType: "project",
      type: "project.updated",
      workspaceId: owner.workspaceId,
    })

    queries.length = 0
    const page = await listWorkspaceActivity(db, owner.actor, {
      targetType: "intake",
    })
    const serialized = JSON.stringify(page.items)

    expect(queries).toHaveLength(1)
    expect(page.items.map((item) => item.id)).not.toContain("not-an-intake")
    expect(
      page.items.find(
        (item) =>
          item.targetId === foreign.id && item.id !== "foreign-intake-target",
      ),
    ).toBeUndefined()
    expect(
      page.items.find((item) => item.id === "foreign-intake-target"),
    ).toMatchObject({
      payload: { status: "open", teamId: other.teamId },
      targetRoute: null,
      targetTitle: null,
      targetType: "intake",
    })
    expect(
      page.items.find((item) => item.targetId === removed.id),
    ).toMatchObject({
      targetRoute: null,
      targetTitle: null,
      type: "intake.created",
    })
    expect(
      page.items.find((item) => item.id === "legacy-visible-intake"),
    ).toMatchObject({
      payload: { status: "open", teamId: owner.teamId },
      targetRoute: "/intakes/$intakeId",
      targetTitle: "Queue this request",
      targetType: "intake",
    })
    expect(
      page.items.find((item) => item.id === "intake-decision"),
    ).toMatchObject({
      payload: { from: "open", to: "declined" },
      targetRoute: "/intakes/$intakeId",
      targetTitle: "Queue this request",
      type: "intake.declined",
    })
    expect(serialized).not.toContain("Foreign intake title")
    expect(serialized).not.toContain("secret context")
    expect(serialized).not.toContain("leaked reason")
    expect(serialized).not.toContain("private note")
    expect(serialized).not.toContain("Gone request")

    const otherPage = await listWorkspaceActivity(db, other.actor, {
      targetType: "intake",
    })
    expect(
      otherPage.items.find((item) => item.targetId === foreign.id),
    ).toMatchObject({
      targetRoute: "/intakes/$intakeId",
      targetTitle: "Foreign intake title",
      type: "intake.created",
    })
  })

  test("lists shared view events without titles and excludes personal views", async () => {
    // Mutation captured: publishing a personal view or joining its fields into this workspace feed exposes private filters and metadata.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const outsider = await seedOwner(db)
    await createView(db, {
      actor: owner.actor,
      description: "private description",
      name: "Private view title",
      query: { status: ["todo"] },
      visibility: "personal",
    })
    const shared = await createView(db, {
      actor: member.actor,
      description: "shared description",
      name: "Shared view title",
      query: { status: ["done"] },
      visibility: "team",
      teamId: owner.teamId,
    })
    await updateView(db, {
      actor: member.actor,
      visibility: "personal",
      viewId: shared.id,
    })

    const ownerPage = await listWorkspaceActivity(db, owner.actor, {
      targetType: "view",
    })
    expect(ownerPage.items.map((item) => item.type).sort()).toEqual([
      "view.created",
      "view.updated",
    ])
    expect(ownerPage.items).toContainEqual(
      expect.objectContaining({
        actor: expect.objectContaining({ id: member.userId, kind: "human" }),
        payload: { visibility: "team" },
        targetId: shared.id,
        targetRoute: null,
        targetTitle: null,
        targetType: "view",
        type: "view.created",
      }),
    )
    expect(ownerPage.items).toContainEqual(
      expect.objectContaining({
        payload: {
          fields: "teamId,visibility",
          visibility: "personal",
        },
        targetId: shared.id,
        targetRoute: null,
        targetTitle: null,
        targetType: "view",
        type: "view.updated",
      }),
    )
    const serialized = JSON.stringify(ownerPage.items)
    expect(serialized).not.toMatch(
      /Private view title|Shared view title|private description|shared description|todo|done|query/,
    )
    const memberPage = await listWorkspaceActivity(db, member.actor, {
      targetType: "view",
    })
    expect(memberPage.items.map((item) => item.id)).toEqual(
      ownerPage.items.map((item) => item.id),
    )
    const outsiderPage = await listWorkspaceActivity(db, outsider.actor, {
      targetType: "view",
    })
    expect(outsiderPage.items).toEqual([])
  })

  // Mutation captured: omitting the skill target filter or workspace predicate exposes personal or foreign Skill activity.
  test("lists shared skill events by real skill id without skill content", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const shared = await createSkill(db, owner.actor, {
      bodyMarkdown: "private shared markdown",
      description: "private shared description",
      name: "Private shared name",
      scope: "workspace",
    })
    const personal = await createSkill(db, owner.actor, {
      bodyMarkdown: "private personal markdown",
      description: "private personal description",
      name: "Private personal name",
      scope: "personal",
    })
    const foreign = await createSkill(db, outside.actor, {
      bodyMarkdown: "foreign markdown",
      description: "foreign description",
      name: "Foreign name",
      scope: "workspace",
    })

    const ownerPage = await listWorkspaceActivity(db, owner.actor, {
      targetType: "skill",
    })
    expect(ownerPage.items).toMatchObject([
      {
        payload: { scope: "workspace" },
        targetId: shared.id,
        targetRoute: null,
        targetTitle: null,
        targetType: "skill",
        type: "skill.created",
      },
    ])
    expect(ownerPage.items.map((item) => item.targetId)).not.toContain(
      personal.id,
    )
    expect(ownerPage.items.map((item) => item.targetId)).not.toContain(
      foreign.id,
    )
    expect(JSON.stringify(ownerPage.items)).not.toMatch(
      /private shared|private personal|foreign (markdown|description|name)/i,
    )
    const outsiderPage = await listWorkspaceActivity(db, outside.actor, {
      targetType: "skill",
    })
    expect(outsiderPage.items.map((item) => item.targetId)).toEqual([
      foreign.id,
    ])
  })

  test("keeps a moved team's departure readable when the team no longer joins", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const movedTeamId = generateId()
    const staleTeamId = generateId()
    const badKeyTeamId = generateId()
    await insertActivity(db, {
      createdAt: at(1_900_000_000_000),
      payload: JSON.stringify({
        fromWorkspaceId: owner.workspaceId,
        teamId: movedTeamId,
        teamKey: "PLA",
        toWorkspaceId: generateId(),
      }),
      targetId: movedTeamId,
      targetType: "team",
      type: "team.workspace_moved",
      workspaceId: owner.workspaceId,
    })
    // The team that still exists in the workspace keeps its name: the
    // projected key never overrides a found join.
    await insertActivity(db, {
      createdAt: at(1_900_000_000_100),
      payload: JSON.stringify({
        fromWorkspaceId: owner.workspaceId,
        teamId: owner.teamId,
        teamKey: "PLA",
        toWorkspaceId: generateId(),
      }),
      targetId: owner.teamId,
      targetType: "team",
      type: "team.workspace_moved",
      workspaceId: owner.workspaceId,
    })
    // A payload that fails validation leaves a neutral title.
    await insertActivity(db, {
      createdAt: at(1_900_000_000_200),
      payload: JSON.stringify({ teamKey: "not-a-key" }),
      targetId: badKeyTeamId,
      targetType: "team",
      type: "team.workspace_moved",
      workspaceId: owner.workspaceId,
    })
    await insertActivity(db, {
      createdAt: at(1_900_000_000_300),
      payload: "{}",
      targetId: staleTeamId,
      targetType: "team",
      type: "team.updated",
      workspaceId: owner.workspaceId,
    })
    const page = await listWorkspaceActivity(db, owner.actor, {})
    const moved = page.items.find((item) => item.targetId === movedTeamId)
    expect(moved?.payload).toEqual({ teamKey: "PLA" })
    expect(moved?.targetTitle).toBe("PLA")
    const joined = page.items.find((item) => item.targetId === owner.teamId)
    expect(joined?.targetTitle).toBe("Platform")
    const badKey = page.items.find((item) => item.targetId === badKeyTeamId)
    expect(badKey?.payload).toEqual({})
    expect(badKey?.targetTitle).toBeNull()
    // The projection of any other team event carries no key, so a team
    // that is missing for them stays as it was: no title.
    const updated = page.items.find((item) => item.targetId === staleTeamId)
    expect(updated?.payload).toEqual({})
    expect(updated?.targetTitle).toBeNull()
  })
})
