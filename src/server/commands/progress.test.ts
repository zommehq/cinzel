import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import {
  cycleSuccessRate,
  progressSeriesMaxDays,
  projectProgressSeriesBatchMax,
} from "@/lib/progress-fields"
import { generateId } from "@/server/db/id"
import {
  cycle as cycleTable,
  project as projectTable,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { createCycle, getCycle, setIssueCycle } from "./cycle"
import { createIssue, updateIssueStatus } from "./issue"
import {
  cycleBurnup,
  projectProgressSeries,
  projectProgressSeriesBatch,
} from "./progress"
import { createProject, setIssueProject } from "./project"
import type { AppDatabase } from "./types"

const today = "2026-09-04"
const day = (iso: string, hour = 12) =>
  new Date(`${iso}T${String(hour).padStart(2, "0")}:00:00Z`)

function civilShift(iso: string, days: number): string {
  const [year, month, dayOfMonth] = iso.split("-").map(Number)
  return new Date(
    Date.UTC(year ?? 1970, (month ?? 1) - 1, dayOfMonth ?? 1) +
      days * 86_400_000,
  )
    .toISOString()
    .slice(0, 10)
}

async function seriesPlan(db: AppDatabase, query: string) {
  // The logger stores `?` without bound values. Literals keep the same plan
  // and let EXPLAIN prepare under better-sqlite3.
  const literal = query.replaceAll("?", "'x'")
  const rows = await db.all<{ detail: string }>(
    sql.raw(`EXPLAIN QUERY PLAN ${literal}`),
  )
  return rows.map((row) => row.detail).join("\n")
}

function placeholderCount(query: string) {
  return query.split("?").length - 1
}

function totals(
  points: Array<{
    completed: number | null
    date: string
    scope: number | null
    started: number | null
  }>,
) {
  return points.map((point) => [
    point.date,
    point.scope,
    point.started,
    point.completed,
  ])
}

describe("progress series", () => {
  test("cycleSuccessRate weights in_progress at a quarter (BR-PAR-026)", () => {
    expect(cycleSuccessRate(5, 4, 10)).toBeCloseTo(0.6)
    expect(cycleSuccessRate(0, 0, 0)).toBeNull()
  })

  test("an issue created and completed, then reopened, moves the three lines", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-07",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: owner.teamId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Ship",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: created.id,
      now: day("2026-09-01", 10),
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02"),
      status: "done",
    })
    const done = await cycleBurnup(db, owner.actor, {
      cycleId: cycle.id,
      today,
    })
    expect(totals(done.points)).toEqual([
      ["2026-09-01", 1, 0, 0],
      ["2026-09-02", 1, 1, 1],
      ["2026-09-03", 1, 1, 1],
      ["2026-09-04", 1, 1, 1],
      ["2026-09-05", null, null, null],
      ["2026-09-06", null, null, null],
      ["2026-09-07", null, null, null],
    ])
    expect(done.truncated).toBe(false)
    expect(done.successRate).toBe(1)

    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-03"),
      status: "todo",
    })
    const reopened = await cycleBurnup(db, owner.actor, {
      cycleId: cycle.id,
      today,
    })
    expect(totals(reopened.points)).toEqual([
      ["2026-09-01", 1, 0, 0],
      ["2026-09-02", 1, 1, 1],
      ["2026-09-03", 1, 1, 0],
      ["2026-09-04", 1, 1, 0],
      ["2026-09-05", null, null, null],
      ["2026-09-06", null, null, null],
      ["2026-09-07", null, null, null],
    ])
    // Sticky started line is not the success-rate numerator.
    expect(reopened.successRate).toBe(0)
    await expect(
      getCycle(db, { actor: owner.actor, cycleId: cycle.id }),
    ).resolves.toMatchObject({ done: 0, scope: 1, successRate: 0 })
  })

  test("moving cycles on the same day leaves the issue in only the destination", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-07",
      name: "A",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: owner.teamId,
    })
    const secondId = generateId()
    await db.insert(cycleTable).values({
      createdAt: day("2026-09-01", 8),
      endDate: "2026-09-07",
      id: secondId,
      number: 2,
      startDate: "2026-09-01",
      teamId: owner.teamId,
      updatedAt: day("2026-09-01", 8),
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Moved",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: first.id,
      issueId: created.id,
      now: day("2026-09-01", 10),
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02"),
      status: "done",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: secondId,
      issueId: created.id,
      now: day("2026-09-03"),
    })

    const from = await cycleBurnup(db, owner.actor, {
      cycleId: first.id,
      today,
    })
    const to = await cycleBurnup(db, owner.actor, {
      cycleId: secondId,
      today,
    })
    expect(totals(from.points).slice(0, 4)).toEqual([
      ["2026-09-01", 1, 0, 0],
      ["2026-09-02", 1, 1, 1],
      ["2026-09-03", 0, 0, 0],
      ["2026-09-04", 0, 0, 0],
    ])
    expect(totals(to.points).slice(0, 4)).toEqual([
      ["2026-09-01", 0, 0, 0],
      ["2026-09-02", 0, 0, 0],
      ["2026-09-03", 1, 1, 1],
      ["2026-09-04", 1, 1, 1],
    ])
    const bothCompleted = from.points.filter(
      (point, index) =>
        (point.completed ?? 0) > 0 && (to.points[index]?.completed ?? 0) > 0,
    )
    expect(bothCompleted).toEqual([])
  })

  test("cancel drops scope the same day; a later add raises it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-07",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: owner.teamId,
    })
    const early = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Early",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: early.id,
      now: day("2026-09-01", 10),
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: early.id,
      now: day("2026-09-02"),
      status: "canceled",
    })
    const late = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-03", 9),
      teamId: owner.teamId,
      title: "Late",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: late.id,
      now: day("2026-09-03", 10),
    })
    const series = await cycleBurnup(db, owner.actor, {
      cycleId: cycle.id,
      today,
    })
    expect(totals(series.points).slice(0, 4)).toEqual([
      ["2026-09-01", 1, 0, 0],
      ["2026-09-02", 0, 0, 0],
      ["2026-09-03", 1, 0, 0],
      ["2026-09-04", 1, 0, 0],
    ])
  })

  test("project series follows the same rules and costs two statements", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const first = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now: day("2026-09-01", 8),
    })
    const second = await createProject(db, {
      actor: owner.actor,
      name: "Next",
      now: day("2026-09-01", 8),
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "In project",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-01", 10),
      projectId: first.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02"),
      status: "in_progress",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02", 18),
      status: "done",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-03"),
      status: "in_progress",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-04"),
      projectId: second.id,
    })
    queries.length = 0
    const series = await projectProgressSeries(db, owner.actor, {
      projectId: first.id,
      today,
    })
    expect(queries).toHaveLength(2)
    expect(totals(series.points)).toEqual([
      ["2026-09-01", 1, 0, 0],
      ["2026-09-02", 1, 1, 1],
      ["2026-09-03", 1, 1, 0],
      ["2026-09-04", 0, 0, 0],
    ])
    expect(series.successRate).toBeNull()
    const next = await projectProgressSeries(db, owner.actor, {
      projectId: second.id,
      today,
    })
    expect(totals(next.points)).toEqual([
      ["2026-09-01", 0, 0, 0],
      ["2026-09-02", 0, 0, 0],
      ["2026-09-03", 0, 0, 0],
      ["2026-09-04", 1, 1, 0],
    ])
    expect(next.successRate).toBeCloseTo(0.25)

    const outsider = await seedOwner(db, {
      email: "progress-other@cinzel.local",
    })
    await expect(
      projectProgressSeries(db, outsider.actor, { projectId: first.id, today }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      cycleBurnup(db, outsider.actor, { cycleId: "missing", today }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("series lookups use activity_event_workspace_type_idx and stay two statements", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now: day("2026-09-01", 8),
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-07",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: owner.teamId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Indexed",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-01", 10),
      projectId: project.id,
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: created.id,
      now: day("2026-09-01", 11),
    })

    queries.length = 0
    await projectProgressSeries(db, owner.actor, {
      projectId: project.id,
      today,
    })
    expect(queries).toHaveLength(2)
    const projectPlan = await seriesPlan(db, queries[0] ?? "")
    expect(projectPlan).toContain("activity_event_workspace_type_idx")
    expect(projectPlan).toMatch(/workspaceId=.+ AND type=/)

    queries.length = 0
    await cycleBurnup(db, owner.actor, { cycleId: cycle.id, today })
    expect(queries).toHaveLength(2)
    const cyclePlan = await seriesPlan(db, queries[0] ?? "")
    expect(cyclePlan).toContain("activity_event_workspace_type_idx")
    expect(cyclePlan).toMatch(/workspaceId=.+ AND type=/)
  })

  test("getCycle success rate counts done fully and in_progress at a quarter", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-07",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: owner.teamId,
    })
    await expect(
      getCycle(db, { actor: owner.actor, cycleId: cycle.id }),
    ).resolves.toMatchObject({ scope: 0, successRate: null })
    const statuses = ["done", "in_progress", "todo", "canceled"] as const
    for (const [index, status] of statuses.entries()) {
      const created = await createIssue(db, {
        actor: owner.actor,
        now: day("2026-09-01", 9),
        teamId: owner.teamId,
        title: status,
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: cycle.id,
        issueId: created.id,
        now: day("2026-09-01", 10 + index),
      })
      if (status !== "todo") {
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          now: day("2026-09-02"),
          status,
        })
      }
    }
    const view = await getCycle(db, { actor: owner.actor, cycleId: cycle.id })
    expect(view.scope).toBe(3)
    expect(view.successRate).toBeCloseTo((1 + 0.25) / 3)
  })

  test("a project series starts at startDate when one is set", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Window",
      now: day("2026-09-01", 8),
      startDate: "2026-09-03",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Joined early",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02", 10),
      projectId: project.id,
    })
    const series = await projectProgressSeries(db, owner.actor, {
      projectId: project.id,
      today,
    })
    expect(series.points.map((point) => [point.date, point.scope])).toEqual([
      ["2026-09-03", 1],
      ["2026-09-04", 1],
    ])
  })

  test("batch matches each project series in two statements", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const first = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now: day("2026-09-01", 8),
    })
    const second = await createProject(db, {
      actor: owner.actor,
      name: "Next",
      now: day("2026-09-01", 8),
    })
    const empty = await createProject(db, {
      actor: owner.actor,
      name: "Empty",
      now: day("2026-09-01", 8),
    })
    const windowed = await createProject(db, {
      actor: owner.actor,
      name: "Window",
      now: day("2026-09-01", 8),
      startDate: "2026-09-03",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "In project",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-01", 10),
      projectId: first.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02"),
      status: "in_progress",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02", 18),
      status: "done",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-03"),
      status: "in_progress",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-04"),
      projectId: second.id,
    })
    const joinedEarly = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Joined early",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: joinedEarly.id,
      now: day("2026-09-02", 10),
      projectId: windowed.id,
    })
    const outsider = await seedOwner(db, {
      email: "progress-batch-other@cinzel.local",
    })
    const hidden = await createProject(db, {
      actor: outsider.actor,
      name: "Hidden",
      now: day("2026-09-01", 8),
    })

    queries.length = 0
    const batch = await projectProgressSeriesBatch(
      db,
      owner.actor,
      [
        first.id,
        "missing-project",
        second.id,
        empty.id,
        windowed.id,
        hidden.id,
        first.id,
      ],
      { today },
    )
    expect(queries).toHaveLength(2)
    expect(queries[0]).toContain("activity_event")
    expect(queries[0]).toContain("issue.created")
    expect(queries[0]).toContain("issue.status_changed")
    expect(queries[0]).toContain("issue.project_changed")
    const plan = await seriesPlan(db, queries[0] ?? "")
    expect(plan).toContain("activity_event_workspace_type_idx")
    expect([...batch.keys()]).toEqual([
      first.id,
      second.id,
      empty.id,
      windowed.id,
    ])
    const single = (projectId: string) =>
      projectProgressSeries(db, owner.actor, { projectId, today })
    const firstSeries = batch.get(first.id)
    const secondSeries = batch.get(second.id)
    expect(firstSeries).toEqual(await single(first.id))
    expect(secondSeries).toEqual(await single(second.id))
    expect(batch.get(empty.id)).toEqual(await single(empty.id))
    expect(batch.get(windowed.id)).toEqual(await single(windowed.id))
    expect(totals(firstSeries?.points ?? [])).toEqual([
      ["2026-09-01", 1, 0, 0],
      ["2026-09-02", 1, 1, 1],
      ["2026-09-03", 1, 1, 0],
      ["2026-09-04", 0, 0, 0],
    ])
    expect(firstSeries?.successRate).toBeNull()
    expect(totals(secondSeries?.points ?? [])).toEqual([
      ["2026-09-01", 0, 0, 0],
      ["2026-09-02", 0, 0, 0],
      ["2026-09-03", 0, 0, 0],
      ["2026-09-04", 1, 1, 0],
    ])
    expect(secondSeries?.successRate).toBeCloseTo(0.25)
    expect(batch.get(windowed.id)?.points.map((point) => point.date)).toEqual([
      "2026-09-03",
      "2026-09-04",
    ])
    expect(batch.has(hidden.id)).toBe(false)
  })

  test("batch reads at most 100 ids and skips an empty list", async () => {
    expect(projectProgressSeriesBatchMax).toBe(100)
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    queries.length = 0
    await expect(
      projectProgressSeriesBatch(db, owner.actor, [], { today }),
    ).resolves.toEqual(new Map())
    expect(queries).toHaveLength(0)

    const page = Array.from(
      { length: projectProgressSeriesBatchMax },
      (_, index) => `missing-${index}`,
    )
    const within = await projectProgressSeriesBatch(db, owner.actor, page, {
      today,
    })
    expect(queries).toHaveLength(2)
    expect(within.size).toBe(0)
    // 100 ids used to bind 4N+2 on the scan and N+1 on the project read.
    // Both statements stay a handful of placeholders (D1 stops at 100).
    expect(placeholderCount(queries[0] ?? "")).toBeLessThanOrEqual(8)
    expect(placeholderCount(queries[1] ?? "")).toBeLessThanOrEqual(8)
    expect(queries[0]).toContain("json_each")
    expect(queries[1]).toContain("json_each")

    queries.length = 0
    await expect(
      projectProgressSeriesBatch(db, owner.actor, [...page, "one-more"], {
        today,
      }),
    ).rejects.toMatchObject({ key: "errors.progress.batchTooLarge" })
    expect(queries).toHaveLength(0)
    await expect(
      projectProgressSeriesBatch(db, owner.actor, [...page, "one-more"], {
        today,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test("a start decades ago clamps to maxDays + 1 and keeps the baseline", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const start = "1996-09-04"
    // Writes floor project dates at 2000-01-01. The series still has to clamp
    // a row that stores an older civil date (`isProjectTargetDate` accepts it).
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Old",
      now: day(today, 8),
      startDate: "2000-01-01",
    })
    await db
      .update(projectTable)
      .set({ startDate: start })
      .where(eq(projectTable.id, project.id))
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day(start, 9),
      teamId: owner.teamId,
      title: "Ancient",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day(start, 10),
      projectId: project.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day(start, 11),
      status: "done",
    })
    const floor = civilShift(today, -progressSeriesMaxDays)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day(civilShift(floor, 1), 12),
      status: "canceled",
    })
    const series = await projectProgressSeries(db, owner.actor, {
      projectId: project.id,
      today,
    })
    expect(series.truncated).toBe(true)
    expect(series.points).toHaveLength(progressSeriesMaxDays + 1)
    expect(series.points[0]).toMatchObject({
      completed: 1,
      date: floor,
      scope: 1,
      started: 1,
    })
    expect(series.points[1]).toMatchObject({
      completed: 0,
      date: civilShift(floor, 1),
      scope: 0,
    })
    expect(series.points.at(-1)?.date).toBe(today)

    const recent = await createProject(db, {
      actor: owner.actor,
      name: "Recent",
      now: day("2026-09-01", 8),
      startDate: "2026-09-03",
    })
    const short = await projectProgressSeries(db, owner.actor, {
      projectId: recent.id,
      today,
    })
    expect(short.truncated).toBe(false)
    expect(short.points.map((point) => point.date)).toEqual([
      "2026-09-03",
      "2026-09-04",
    ])
  })

  test("a batch of 100 old projects stays inside the point cap", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const ids: string[] = []
    for (let index = 0; index < projectProgressSeriesBatchMax; index += 1) {
      const project = await createProject(db, {
        actor: owner.actor,
        name: `Old ${index}`,
        now: day(today, 8),
        startDate: "2000-01-01",
      })
      ids.push(project.id)
    }
    const batch = await projectProgressSeriesBatch(db, owner.actor, ids, {
      today,
    })
    expect(batch.size).toBe(projectProgressSeriesBatchMax)
    for (const series of batch.values()) {
      expect(series.truncated).toBe(true)
      expect(series.points).toHaveLength(progressSeriesMaxDays + 1)
    }
  })

  test("cycle burn-up clamps the same way; a cycle span is not capped at 520 weeks", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: today,
      now: day("1996-09-04", 8),
      startDate: "1996-09-04",
      teamId: owner.teamId,
    })
    const series = await cycleBurnup(db, owner.actor, {
      cycleId: cycle.id,
      today,
    })
    expect(series.truncated).toBe(true)
    expect(series.points).toHaveLength(progressSeriesMaxDays + 1)
    expect(series.points[0]?.date).toBe(
      civilShift(today, -progressSeriesMaxDays),
    )
    expect(series.points.at(-1)?.date).toBe(today)
  })

  test("a six-year cycle keeps today in the window", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const cycleToday = "2026-09-22"
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2029-12-31",
      now: day("2024-01-01", 8),
      startDate: "2024-01-01",
      teamId: owner.teamId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "In flight",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: created.id,
      now: day("2026-09-01", 10),
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02"),
      status: "done",
    })
    const series = await cycleBurnup(db, owner.actor, {
      cycleId: cycle.id,
      today: cycleToday,
    })
    expect(series.truncated).toBe(true)
    expect(series.points.length).toBeLessThanOrEqual(progressSeriesMaxDays + 1)
    expect(series.points.length).toBeGreaterThan(0)
    const lastDate = series.points.at(-1)?.date
    expect(lastDate !== undefined && lastDate < "2029-12-31").toBe(true)
    const onToday = series.points.find((point) => point.date === cycleToday)
    expect(onToday).toMatchObject({
      completed: 1,
      scope: 1,
      started: 1,
    })
    expect(series.successRate).toBe(1)
    const after = series.points.find(
      (point) => point.date === civilShift(cycleToday, 1),
    )
    expect(after).toMatchObject({
      completed: null,
      scope: null,
      started: null,
    })
  })

  test("a cycle burn-up stays inside the workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "progress-cycle@cinzel.local" })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-07",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: owner.teamId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: day("2026-09-01", 9),
      teamId: owner.teamId,
      title: "Owned",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: created.id,
      now: day("2026-09-01", 10),
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: day("2026-09-02"),
      status: "done",
    })
    const hidden = await createCycle(db, {
      actor: other.actor,
      endDate: "2026-09-07",
      now: day("2026-09-01", 8),
      startDate: "2026-09-01",
      teamId: other.teamId,
    })
    const foreign = await createIssue(db, {
      actor: other.actor,
      now: day("2026-09-01", 9),
      teamId: other.teamId,
      title: "Hidden",
    })
    await setIssueCycle(db, {
      actor: other.actor,
      cycleId: hidden.id,
      issueId: foreign.id,
      now: day("2026-09-01", 10),
    })

    const series = await cycleBurnup(db, owner.actor, {
      cycleId: cycle.id,
      today,
    })
    expect(series.points[0]).toMatchObject({
      completed: 0,
      date: "2026-09-01",
      scope: 1,
      started: 0,
    })
    expect(series.points[1]).toMatchObject({
      completed: 1,
      date: "2026-09-02",
      scope: 1,
      started: 1,
    })
    expect(series.successRate).toBe(1)
    await expect(
      cycleBurnup(db, owner.actor, { cycleId: hidden.id, today }),
    ).rejects.toMatchObject({ key: "errors.cycle.notFound" })
  })
})
