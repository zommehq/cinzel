import { and, eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { cyclesPerTeamMax } from "@/lib/cycle-fields"
import {
  activityEvent,
  cycle as cycleTable,
  issue,
  team,
} from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  loadMigrationSql,
  loadMigrationSqlSince,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  completeCycle,
  createCycle,
  deleteCycle,
  getCycle,
  listCycles,
  setIssueCycle,
} from "./cycle"
import {
  createIssue,
  getIssue,
  listActivity,
  listIssues,
  updateIssueEstimate,
  updateIssueStatus,
} from "./issue"
import type { AppDatabase } from "./types"
import { createTeam } from "./workspace"
import { listWorkspaceActivity } from "./workspace-activity"

// 2026-09-16 is a Wednesday: the current week is 09-14 (Mon) to 09-20 (Sun).
// Fixed in the past so events stamped by the wall clock sort after these.
const now = new Date("2026-09-16T12:00:00Z")
const today = "2026-09-16"
const thisWeek = { endDate: "2026-09-20", startDate: "2026-09-14" }
const nextWeek = { endDate: "2026-09-27", startDate: "2026-09-21" }

async function eventsOfType(
  db: AppDatabase,
  workspaceId: string,
  type: string,
) {
  return db.query.activityEvent.findMany({
    where: and(
      eq(activityEvent.workspaceId, workspaceId),
      eq(activityEvent.type, type),
    ),
  })
}

describe("createCycle", () => {
  test("numbers cycles per team and suggests the week after the last one", async () => {
    // Mutation captured: a global sequence would number the second team's
    // first cycle 2; a suggestion from `today` alone would overlap cycle 1.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const first = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    expect(first).toMatchObject({ ...thisWeek, name: null, number: 1 })
    const second = await createCycle(db, {
      actor: owner.actor,
      name: "  Sprint focada  ",
      now,
      teamId: owner.teamId,
    })
    expect(second).toMatchObject({
      ...nextWeek,
      name: "Sprint focada",
      number: 2,
    })
    const third = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: other.id,
    })
    expect(third).toMatchObject({ ...thisWeek, number: 1, teamId: other.id })
    const created = await eventsOfType(db, owner.workspaceId, "cycle.created")
    expect(created.map((row) => row.targetId).sort()).toEqual(
      [first.id, second.id, third.id].sort(),
    )
    expect(created[0]?.targetType).toBe("cycle")
  })

  test("validates name, dates and team", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const base = { actor: owner.actor, now, teamId: owner.teamId }
    await expect(
      createCycle(db, { ...base, name: "x".repeat(81) }),
    ).rejects.toMatchObject({ key: "errors.cycle.nameTooLong" })
    await expect(
      createCycle(db, { ...base, startDate: "2026-09-14" }),
    ).rejects.toMatchObject({ key: "errors.cycle.datesInvalid" })
    await expect(
      createCycle(db, {
        ...base,
        endDate: "2026-09-13",
        startDate: "2026-09-14",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.datesInvalid" })
    await expect(
      createCycle(db, {
        ...base,
        endDate: "2026-02-31",
        startDate: "2026-02-01",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.datesInvalid" })
    await expect(
      createCycle(db, { ...base, teamId: "" }),
    ).rejects.toMatchObject({ key: "errors.cycle.teamRequired" })
    const stranger = await seedOwner(db)
    await expect(
      createCycle(db, { ...base, teamId: stranger.teamId }),
    ).rejects.toBeInstanceOf(NotFoundError)
    // Nothing above consumed a number.
    const created = await createCycle(db, base)
    expect(created.number).toBe(1)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      createCycle(db, { ...base, actor: member.actor }),
    ).resolves.toMatchObject({ number: 2 })
  })

  test("refuses overlapping dates, including a concurrent create", async () => {
    // Mutation captured: guarding only the read lets two interleaved creates
    // both land; guarding only the insert still burns a sequence number.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const base = { actor: owner.actor, now, teamId: owner.teamId }
    await createCycle(db, { ...base, ...thisWeek })
    await expect(
      createCycle(db, {
        ...base,
        endDate: "2026-09-23",
        startDate: "2026-09-20",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.overlap" })
    await expect(
      createCycle(db, {
        ...base,
        endDate: "2026-09-15",
        startDate: "2026-09-08",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.overlap" })
    // Adjacent weeks are fine.
    const raced = beforeFirstBatch(db, async () => {
      await createCycle(db, { ...base, ...nextWeek })
    })
    await expect(
      createCycle(raced, {
        ...base,
        endDate: "2026-09-24",
        startDate: "2026-09-23",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.overlap" })
    const listed = await listCycles(db, {
      actor: owner.actor,
      teamId: owner.teamId,
    })
    expect(listed.map((row) => row.number)).toEqual([2, 1])
    const teamRow = await db.query.team.findFirst({
      where: eq(team.id, owner.teamId),
    })
    expect(teamRow?.cycleSequence).toBe(2)
  })
})

describe("setIssueCycle", () => {
  test("refuses a cycle of another team or another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Plataforma",
    })
    const foreign = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: other.id,
    })
    await expect(
      setIssueCycle(db, {
        actor: owner.actor,
        cycleId: foreign.id,
        issueId: issue.id,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.teamMismatch" })
    const stranger = await seedOwner(db)
    const elsewhere = await createCycle(db, {
      actor: stranger.actor,
      now,
      teamId: stranger.teamId,
    })
    await expect(
      setIssueCycle(db, {
        actor: owner.actor,
        cycleId: elsewhere.id,
        issueId: issue.id,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.notFound" })
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.cycle).toBeNull()
    expect(
      await listActivity(db, { actor: owner.actor, issueId: issue.id }),
    ).toHaveLength(1)
  })

  test("entering a cycle promotes backlog to todo with two events; leaving keeps the status", async () => {
    // Mutation captured: promoting on every move would flip `in_progress`
    // to `todo`; skipping the status event leaves the trail without the
    // promotion.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Do backlog",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      status: "backlog",
    })
    await expect(
      setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: issue.id,
      }),
    ).resolves.toEqual({ cycleId: active.id, id: issue.id, status: "todo" })
    const trail = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(trail.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.status_changed",
      "issue.cycle_changed",
      "issue.status_changed",
    ])
    expect(JSON.parse(trail[2]?.payload ?? "{}")).toEqual({
      from: "",
      to: active.id,
    })
    expect(JSON.parse(trail[3]?.payload ?? "{}")).toEqual({
      from: "backlog",
      to: "todo",
    })
    // Same cycle again: nothing written.
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      issueId: issue.id,
    })
    // Leaving: one event, status untouched.
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      status: "in_progress",
    })
    await expect(
      setIssueCycle(db, {
        actor: owner.actor,
        cycleId: null,
        issueId: issue.id,
      }),
    ).resolves.toEqual({ cycleId: null, id: issue.id, status: "in_progress" })
    const after = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(after.slice(4).map((row) => row.type)).toEqual([
      "issue.status_changed",
      "issue.cycle_changed",
    ])
    // An `in_progress` issue entering a cycle keeps its status: one event.
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      issueId: issue.id,
    })
    const last = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(last.slice(6).map((row) => row.type)).toEqual([
      "issue.cycle_changed",
    ])
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.status).toBe("in_progress")
    expect(detail.cycle).toEqual({ id: active.id, name: null, number: 1 })
  })

  test("refuses a completed cycle and retries from the fresh state after a concurrent move", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const b = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Disputada",
    })
    const raced = beforeFirstBatch(db, async () => {
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: a.id,
        issueId: issue.id,
      })
    })
    // The claim on "no cycle" misses; the retry records `from: a`.
    await expect(
      setIssueCycle(raced, {
        actor: owner.actor,
        cycleId: b.id,
        issueId: issue.id,
      }),
    ).resolves.toMatchObject({ cycleId: b.id })
    const trail = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    const moves = trail.filter((row) => row.type === "issue.cycle_changed")
    expect(moves.map((row) => JSON.parse(row.payload))).toEqual([
      { from: "", to: a.id },
      { from: a.id, to: b.id },
    ])
    await completeCycle(db, {
      actor: owner.actor,
      cycleId: a.id,
      now,
      rollover: "backlog",
    })
    await expect(
      setIssueCycle(db, {
        actor: owner.actor,
        cycleId: a.id,
        issueId: issue.id,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.alreadyCompleted" })
  })
})

describe("listIssues with cycles", () => {
  test("filters by id, current and none, and returns the cycle number", async () => {
    // Mutation captured: `current` resolved from one team would hide the
    // other team's active cycle; a plain `cycleId` column would not.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const platformNow = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const platformNext = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const aiNow = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: other.id,
    })
    const make = async (
      teamId: string,
      title: string,
      cycleId: string | null,
    ) => {
      const created = await createIssue(db, {
        actor: owner.actor,
        now,
        teamId,
        title,
      })
      if (cycleId) {
        await setIssueCycle(db, {
          actor: owner.actor,
          cycleId,
          issueId: created.id,
        })
      }
      return created
    }
    const inNow = await make(owner.teamId, "Agora", platformNow.id)
    const inNext = await make(owner.teamId, "Depois", platformNext.id)
    const loose = await make(owner.teamId, "Solta", null)
    const aiIssue = await make(other.id, "IA agora", aiNow.id)

    const keys = (rows: { key: string }[]) => rows.map((row) => row.key).sort()
    expect(
      keys(
        await listIssues(db, owner.actor, { cycle: ["current"] }, { today }),
      ),
    ).toEqual([inNow.key, aiIssue.key].sort())
    expect(
      keys(
        await listIssues(
          db,
          owner.actor,
          { cycle: ["current"], team: owner.teamId },
          { today },
        ),
      ),
    ).toEqual([inNow.key])
    expect(
      keys(await listIssues(db, owner.actor, { cycle: ["none"] })),
    ).toEqual([loose.key])
    expect(
      keys(await listIssues(db, owner.actor, { cycle: [platformNext.id] })),
    ).toEqual([inNext.key])
    expect(
      keys(
        await listIssues(
          db,
          owner.actor,
          { cycle: ["none", platformNext.id] },
          { today },
        ),
      ),
    ).toEqual([inNext.key, loose.key].sort())
    // A day outside the active week: nothing is current.
    expect(
      await listIssues(
        db,
        owner.actor,
        { cycle: ["current"] },
        { today: "2026-10-10" },
      ),
    ).toEqual([])
    const rows = await listIssues(db, owner.actor, { team: owner.teamId })
    const byKey = new Map(rows.map((row) => [row.key, row]))
    expect(byKey.get(inNow.key)).toMatchObject({
      cycleId: platformNow.id,
      cycleNumber: 1,
    })
    expect(byKey.get(inNext.key)).toMatchObject({
      cycleId: platformNext.id,
      cycleNumber: 2,
    })
    expect(byKey.get(loose.key)).toMatchObject({
      cycleId: null,
      cycleNumber: null,
    })
    // A completed cycle is never current.
    await completeCycle(db, {
      actor: owner.actor,
      cycleId: platformNow.id,
      now,
      rollover: "backlog",
    })
    expect(
      keys(
        await listIssues(db, owner.actor, { cycle: ["current"] }, { today }),
      ),
    ).toEqual([aiIssue.key])
  })

  test("stays inside the bind budget with the cycle filter", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      listIssues(db, owner.actor, {
        cycle: ["current", ...Array.from({ length: 19 }, (_, i) => `c${i}`)],
        label: Array.from({ length: 10 }, (_, i) => `l${i}`),
        priority: ["urgent", "high", "medium", "low", "none"],
        status: ["backlog", "todo", "in_progress", "done", "canceled"],
      }),
    ).resolves.toEqual([])
  })
})

describe("listCycles and getCycle", () => {
  test("aggregates scope and done in issues and estimate, per team", async () => {
    // Mutation captured: counting canceled issues in the scope makes
    // `remaining` never reach zero.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    await createCycle(db, { actor: owner.actor, now, teamId: other.id })
    const statuses = [
      "todo",
      "in_progress",
      "done",
      "done",
      "canceled",
    ] as const
    const estimates = [3, 5, 8, 2, 13]
    for (const [index, status] of statuses.entries()) {
      const created = await createIssue(db, {
        actor: owner.actor,
        now,
        teamId: owner.teamId,
        title: `Issue ${index}`,
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: created.id,
      })
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: created.id,
        status,
      })
      await updateIssueEstimate(db, {
        actor: owner.actor,
        estimate: estimates[index] ?? null,
        issueId: created.id,
      })
    }
    const listed = await listCycles(db, {
      actor: owner.actor,
      teamId: owner.teamId,
    })
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      done: 2,
      estimateDone: 10,
      estimateScope: 18,
      id: active.id,
      scope: 4,
    })
    const detail = await getCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
    })
    expect(detail).toMatchObject({
      scope: 4,
      teamKey: "PLA",
      teamName: "Platform",
    })
    const stranger = await seedOwner(db)
    await expect(
      getCycle(db, { actor: stranger.actor, cycleId: active.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      listCycles(db, { actor: stranger.actor, teamId: owner.teamId }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })
})

describe("completeCycle", () => {
  async function seedCycleWithIssues(db: AppDatabase, count: number) {
    const owner = await seedOwner(db)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const issues: { id: string; status: string }[] = []
    for (let index = 0; index < count; index += 1) {
      const created = await createIssue(db, {
        actor: owner.actor,
        now,
        teamId: owner.teamId,
        title: `Issue ${index + 1}`,
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: created.id,
      })
      // Every fifth issue is closed and must stay behind.
      const status =
        index % 5 === 4 ? (index % 10 === 9 ? "canceled" : "done") : "todo"
      if (status !== "todo") {
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          status,
        })
      }
      issues.push({ id: created.id, status })
    }
    return { active, issues, owner }
  }

  test("rolls 30 open issues to a created next cycle in one batch with one event each", async () => {
    const db = createMemoryDb()
    const { active, issues, owner } = await seedCycleWithIssues(db, 37)
    const open = issues.filter((row) => row.status === "todo")
    expect(open).toHaveLength(30)
    let statements = 0
    const counting = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "run") {
          return async (...args: Parameters<typeof db.run>) => {
            statements += 1
            return target.run(...args)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as AppDatabase
    const result = await completeCycle(counting, {
      actor: owner.actor,
      cycleId: active.id,
      now,
      rollover: "next",
    })
    // One `begin` and one `commit`: everything ran inside a single transaction.
    expect(statements).toBe(2)
    expect(result).toMatchObject({ completedAt: now, rolledOver: 30 })
    const next = await getCycle(db, {
      actor: owner.actor,
      cycleId: result.targetId ?? "",
    })
    expect(next).toMatchObject({ ...nextWeek, number: 2, scope: 30, done: 0 })
    const closed = await getCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
    })
    expect(closed.completedAt).toEqual(now)
    // 4 done and 3 canceled stayed behind; canceled ones are out of the scope.
    expect(closed).toMatchObject({ done: 4, scope: 4 })
    const moved = await listIssues(db, owner.actor, { cycle: [next.id] })
    expect(moved.map((row) => row.id).sort()).toEqual(
      open.map((row) => row.id).sort(),
    )
    const stayed = await listIssues(db, owner.actor, { cycle: [active.id] })
    expect(stayed.map((row) => row.status).sort()).toEqual([
      "canceled",
      "canceled",
      "canceled",
      "done",
      "done",
      "done",
      "done",
    ])
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "issue.cycle_changed"),
        sql`${activityEvent.payload} like ${`%"from":"${active.id}"%`}`,
      ),
    })
    expect(events).toHaveLength(30)
    expect(new Set(events.map((row) => row.issueId))).toEqual(
      new Set(open.map((row) => row.id)),
    )
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      claim: expect.any(String),
      from: active.id,
      to: next.id,
    })
    const completed = await eventsOfType(
      db,
      owner.workspaceId,
      "cycle.completed",
    )
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({
      targetId: active.id,
      targetType: "cycle",
    })
    await expect(
      completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "next",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.alreadyCompleted" })
    // Completing the next one reuses an existing upcoming cycle instead of
    // creating another.
    const upcoming = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const again = await completeCycle(db, {
      actor: owner.actor,
      cycleId: next.id,
      now,
      rollover: "next",
    })
    expect(again.targetId).toBe(upcoming.id)
    expect(
      await listCycles(db, { actor: owner.actor, teamId: owner.teamId }),
    ).toHaveLength(3)
  })

  test("an injected failure mid-batch leaves the cycle open and every issue in place", async () => {
    // Mutation captured: writing the events or the moves outside the batch
    // would leave half the issues moved with a still-open cycle.
    const db = createMemoryDb()
    const { active, owner } = await seedCycleWithIssues(db, 30)
    const before = await db.query.team.findFirst({
      where: eq(team.id, owner.teamId),
    })
    // The 16th rollover event of this cycle fails: half the moves are
    // already inside the transaction when it aborts.
    await db.run(sql`
      create trigger inject_failure before insert on activity_event
      when new.type = 'issue.cycle_changed'
        and (select count(*) from activity_event where type = 'issue.cycle_changed' and json_extract(payload, '$.from') = ${sql.raw(`'${active.id}'`)}) >= 15
      begin select raise(abort, 'injected failure'); end
    `)
    await expect(
      completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "next",
      }),
    ).rejects.toThrow(/injected failure/)
    await db.run(sql`drop trigger inject_failure`)
    const fresh = await getCycle(db, { actor: owner.actor, cycleId: active.id })
    expect(fresh.completedAt).toBeNull()
    // 30 issues, 3 canceled ones out of the scope, all still in the cycle.
    expect(fresh.scope).toBe(27)
    expect(
      await listIssues(db, owner.actor, { cycle: [active.id] }),
    ).toHaveLength(30)
    expect(
      await listCycles(db, { actor: owner.actor, teamId: owner.teamId }),
    ).toHaveLength(1)
    const after = await db.query.team.findFirst({
      where: eq(team.id, owner.teamId),
    })
    expect(after?.cycleSequence).toBe(before?.cycleSequence)
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.completed"),
    ).toEqual([])
    const moves = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "issue.cycle_changed"),
        sql`json_extract(${activityEvent.payload}, '$.from') = ${active.id}`,
      ),
    })
    expect(moves).toEqual([])
    // With the trigger gone the same call succeeds whole.
    const result = await completeCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      now,
      rollover: "next",
    })
    expect(result.rolledOver).toBe(24)
  })

  test("rollover to backlog or to a given cycle; concurrent completes race cleanly", async () => {
    const db = createMemoryDb()
    const { active, issues, owner } = await seedCycleWithIssues(db, 5)
    const target = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const other = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const foreign = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: other.id,
    })
    await expect(
      completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: foreign.id,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.teamMismatch" })
    await expect(
      completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: active.id,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.alreadyCompleted" })
    // Two completes of the same cycle: the loser writes nothing.
    const raced = beforeFirstBatch(db, async () => {
      await completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: target.id,
      })
    })
    // Same `now` on both: the loser is told apart by its missing claim row,
    // never by the timestamp it shares with the winner.
    await expect(
      completeCycle(raced, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "backlog",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.alreadyCompleted" })
    const inTarget = await listIssues(db, owner.actor, { cycle: [target.id] })
    expect(inTarget).toHaveLength(4)
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.completed"),
    ).toHaveLength(1)
    // Backlog rollover: issues leave the cycle, statuses untouched.
    const doneOne = issues.find((row) => row.status === "done")
    const result = await completeCycle(db, {
      actor: owner.actor,
      cycleId: target.id,
      now,
      rollover: "backlog",
    })
    expect(result).toMatchObject({ rolledOver: 4, targetId: null })
    const loose = await listIssues(db, owner.actor, { cycle: ["none"] })
    expect(loose.map((row) => row.status)).toEqual([
      "todo",
      "todo",
      "todo",
      "todo",
    ])
    const kept = await getIssue(db, {
      actor: owner.actor,
      issueId: doneOne?.id ?? "",
    })
    expect(kept.cycle?.id).toBe(active.id)
    const cycles = await db.query.cycle.findMany({
      where: eq(cycleTable.workspaceId, owner.workspaceId),
    })
    expect(cycles.filter((row) => row.completedAt !== null)).toHaveLength(2)
  })

  test("a lost race with rollover next creates no cycle and consumes no number", async () => {
    // Mutation captured: creating the next cycle before (and independently
    // of) the claim would persist a cycle and its event for a call that
    // returns `alreadyCompleted`.
    const db = createMemoryDb()
    const { active, owner } = await seedCycleWithIssues(db, 3)
    const raced = beforeFirstBatch(db, async () => {
      await completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "backlog",
      })
    })
    await expect(
      completeCycle(raced, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "next",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.alreadyCompleted" })
    expect(
      await listCycles(db, { actor: owner.actor, teamId: owner.teamId }),
    ).toHaveLength(1)
    const teamRow = await db.query.team.findFirst({
      where: eq(team.id, owner.teamId),
    })
    expect(teamRow?.cycleSequence).toBe(1)
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.created"),
    ).toHaveLength(1)
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.completed"),
    ).toHaveLength(1)
    expect(await listIssues(db, owner.actor, { cycle: ["none"] })).toHaveLength(
      3,
    )
  })

  test("audits and moves exactly the issues open in the cycle when the batch runs", async () => {
    // Mutation captured: events built from a snapshot read before the batch
    // miss an issue that entered or reopened meanwhile, and count one that
    // left or closed.
    const db = createMemoryDb()
    const { active, issues, owner } = await seedCycleWithIssues(db, 10)
    const open = issues.filter((row) => row.status === "todo")
    const done = issues.find((row) => row.status === "done")
    const [leaving, closing, ...staying] = open
    const newcomer = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Chegou tarde",
    })
    const raced = beforeFirstBatch(db, async () => {
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: newcomer.id,
      })
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: done?.id ?? "",
        status: "todo",
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: null,
        issueId: leaving?.id ?? "",
      })
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: closing?.id ?? "",
        status: "done",
      })
    })
    const result = await completeCycle(raced, {
      actor: owner.actor,
      cycleId: active.id,
      now,
      rollover: "next",
    })
    const expected = [...staying.map((row) => row.id), newcomer.id, done?.id]
      .filter((id): id is string => id !== undefined)
      .sort()
    expect(result.rolledOver).toBe(expected.length)
    const moved = await listIssues(db, owner.actor, {
      cycle: [result.targetId ?? ""],
    })
    expect(moved.map((row) => row.id).sort()).toEqual(expected)
    // Rollover events carry the claim; the concurrent move out has its own
    // `from: active` event without one.
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "issue.cycle_changed"),
        sql`json_extract(${activityEvent.payload}, '$.claim') is not null`,
      ),
    })
    expect(events.map((row) => row.issueId).sort()).toEqual(expected)
    // The issue that left has no rollover event; the one that closed stayed
    // behind untouched.
    const left = await getIssue(db, {
      actor: owner.actor,
      issueId: leaving?.id ?? "",
    })
    expect(left.cycle).toBeNull()
    const closed = await getIssue(db, {
      actor: owner.actor,
      issueId: closing?.id ?? "",
    })
    expect(closed).toMatchObject({ cycle: { id: active.id }, status: "done" })
  })

  test("counts the moved rows from the update itself, not from the audit trail", async () => {
    // Mutation captured: counting rollover events with a scan of
    // `activity_event` grows with the whole history of the workspace.
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const { active, owner } = await seedCycleWithIssues(db, 12)
    // A large unrelated history, the shape an active workspace accumulates.
    for (let chunk = 0; chunk < 20; chunk += 1) {
      await db.insert(activityEvent).values(
        Array.from({ length: 500 }, (_, index) => ({
          actorKind: "human",
          actorUserId: owner.userId,
          createdAt: now,
          id: `history-${chunk}-${index}`,
          issueId: null,
          payload: JSON.stringify({ claim: `not-${index}` }),
          targetId: owner.workspaceId,
          targetType: "workspace",
          type: index % 2 ? "issue.cycle_changed" : "member.role_changed",
          workspaceId: owner.workspaceId,
        })),
      )
    }
    queries.length = 0
    const result = await completeCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      now,
      rollover: "backlog",
    })
    expect(result.rolledOver).toBe(10)
    const trailReads = queries.filter(
      (query) =>
        /^select/i.test(query) &&
        query.includes('"activity_event"') &&
        // The claim lookup is a primary-key read, never a scan.
        !query.includes('."id" = ?'),
    )
    expect(trailReads).toEqual([])
  })

  // Heavy (500 issues): its own budget, so a loaded machine does not turn it
  // into a false failure.
  test("rolls 500 issues with the same constant-size batch", {
    timeout: 30_000,
  }, async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    for (let index = 0; index < 500; index += 1) {
      const created = await createIssue(db, {
        actor: owner.actor,
        now,
        teamId: owner.teamId,
        title: `Issue ${index + 1}`,
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: created.id,
      })
    }
    let statements = 0
    const counting = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "run") {
          return async (...args: Parameters<typeof db.run>) => {
            statements += 1
            return target.run(...args)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as AppDatabase
    const result = await completeCycle(counting, {
      actor: owner.actor,
      cycleId: active.id,
      now,
      rollover: "next",
    })
    expect(statements).toBe(2)
    expect(result.rolledOver).toBe(500)
    const next = await getCycle(db, {
      actor: owner.actor,
      cycleId: result.targetId ?? "",
    })
    expect(next.scope).toBe(500)
  })
})

describe("cycle quota", () => {
  async function fillQuota(
    db: AppDatabase,
    owner: { teamId: string; workspaceId: string },
    count: number,
  ) {
    // Past weeks, far from the suggestion window.
    await db.insert(cycleTable).values(
      Array.from({ length: count }, (_, index) => ({
        createdAt: now,
        endDate: "2000-01-01",
        id: `quota-${index}`,
        number: index + 1,
        startDate: "2000-01-01",
        teamId: owner.teamId,
        updatedAt: now,
        workspaceId: owner.workspaceId,
      })),
    )
    await db
      .update(team)
      .set({ cycleSequence: count })
      .where(eq(team.id, owner.teamId))
  }

  test("a concurrent create of the next cycle on the last slot is used, not reported as tooMany", async () => {
    // Mutation captured: judging the lost creation by the count alone
    // reports a permanent `tooMany` although a retry would succeed.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await fillQuota(db, owner, cyclesPerTeamMax - 2)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      ...thisWeek,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Pendente",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      issueId: issue.id,
    })
    let made = ""
    const raced = beforeFirstBatch(db, async () => {
      made = (
        await createCycle(db, {
          actor: owner.actor,
          now,
          teamId: owner.teamId,
          ...nextWeek,
        })
      ).id
    })
    const result = await completeCycle(raced, {
      actor: owner.actor,
      cycleId: active.id,
      now,
      rollover: "next",
    })
    expect(result).toMatchObject({ rolledOver: 1, targetId: made })
    const cycles = await listCycles(db, {
      actor: owner.actor,
      teamId: owner.teamId,
    })
    expect(cycles).toHaveLength(cyclesPerTeamMax)
    expect(cycles.find((row) => row.id === made)).toMatchObject({ scope: 1 })
    expect(cycles.find((row) => row.id === active.id)?.completedAt).toEqual(now)
    // One completion claim, one rollover event, no orphan `cycle.created`.
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.completed"),
    ).toHaveLength(1)
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.created"),
    ).toHaveLength(2)
    const trail = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(
      trail.filter((row) => row.type === "issue.cycle_changed"),
    ).toHaveLength(2)
  })

  test("rollover next at the quota says tooMany, before and after the batch", async () => {
    // Mutation captured: a creation refused by the batch guard alone would
    // surface as a retryable `conflict` for a permanent cause.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await fillQuota(db, owner, cyclesPerTeamMax - 2)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      ...thisWeek,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Pendente",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      issueId: issue.id,
    })
    // One slot left: a concurrent create (a past week, so it is never the
    // "next" cycle) takes it between the pre-check and the batch, so the
    // planned creation misses its guard.
    const raced = beforeFirstBatch(db, async () => {
      await createCycle(db, {
        actor: owner.actor,
        endDate: "2026-09-06",
        now,
        startDate: "2026-08-31",
        teamId: owner.teamId,
      })
    })
    await expect(
      completeCycle(raced, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "next",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.tooMany" })
    // Quota full and no open next cycle: refused before any batch.
    await expect(
      completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "next",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.tooMany" })
    const fresh = await getCycle(db, { actor: owner.actor, cycleId: active.id })
    expect(fresh).toMatchObject({ completedAt: null, scope: 1 })
    expect(
      await eventsOfType(db, owner.workspaceId, "cycle.completed"),
    ).toEqual([])
    // Backlog and an explicit open target still work at the quota.
    await expect(
      completeCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "backlog",
      }),
    ).resolves.toMatchObject({ rolledOver: 1, targetId: null })
  })

  // Mutation captured: treating a stale completion as validation keeps the
  // retryable 409 at HTTP 400 after the row is reopened.
  test("a cycle completed and reopened around the batch reports a conflict", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      ...thisWeek,
    })
    let runs = 0
    const raced = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "run") {
          const value = Reflect.get(target, prop, receiver)
          return typeof value === "function" ? value.bind(target) : value
        }
        return async (...args: Parameters<typeof db.run>) => {
          runs += 1
          if (runs === 1) {
            await completeCycle(db, {
              actor: owner.actor,
              cycleId: active.id,
              now,
              rollover: "backlog",
            })
          }
          const result = await db.run(...args)
          if (runs === 2) {
            await db
              .update(cycleTable)
              .set({ completedAt: null, updatedAt: now })
              .where(eq(cycleTable.id, active.id))
          }
          return result
        }
      },
    }) as AppDatabase

    await expect(
      completeCycle(raced, {
        actor: owner.actor,
        cycleId: active.id,
        now,
        rollover: "backlog",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getCycle(db, { actor: owner.actor, cycleId: active.id }),
    ).resolves.toMatchObject({ completedAt: null })
    await expect(
      eventsOfType(db, owner.workspaceId, "cycle.completed"),
    ).resolves.toHaveLength(1)
  })

  test("refuses the cycle past the per-team quota, in the batch too", async () => {
    // Mutation captured: a quota checked only before the batch lets a
    // concurrent create overshoot it.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const base = { actor: owner.actor, now, teamId: owner.teamId }
    await fillQuota(db, owner, cyclesPerTeamMax - 2)
    await expect(
      createCycle(db, { ...base, ...thisWeek }),
    ).resolves.toMatchObject({ number: cyclesPerTeamMax - 1 })
    const raced = beforeFirstBatch(db, async () => {
      await createCycle(db, { ...base, ...nextWeek })
    })
    await expect(
      createCycle(raced, {
        ...base,
        endDate: "2026-10-04",
        startDate: "2026-09-28",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.tooMany" })
    await expect(
      createCycle(db, {
        ...base,
        endDate: "2026-10-04",
        startDate: "2026-09-28",
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.tooMany" })
    expect(
      await listCycles(db, { actor: owner.actor, teamId: owner.teamId }),
    ).toHaveLength(cyclesPerTeamMax)
  })
})

describe("deleteCycle", () => {
  test("deletes an active cycle and clears issues with per-issue events", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      email: "owner@example.com",
      kind: "human" as const,
      role: "member" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    const created = await createCycle(db, {
      actor,
      now,
      startDate: thisWeek.startDate,
      teamId: owner.teamId,
      endDate: thisWeek.endDate,
    })
    // Add two issues to the cycle.
    const issue1 = await createIssue(db, {
      actor,
      teamId: owner.teamId,
      title: "Issue one",
    })
    const issue2 = await createIssue(db, {
      actor,
      teamId: owner.teamId,
      title: "Issue two",
    })
    await setIssueCycle(db, { actor, cycleId: created.id, issueId: issue1.id })
    await setIssueCycle(db, { actor, cycleId: created.id, issueId: issue2.id })

    const result = await deleteCycle(db, {
      actor,
      cycleId: created.id,
      now,
    })
    expect(result).toEqual({
      deleted: true,
      id: created.id,
      issuesAffected: 2,
    })

    // Cycle is gone.
    const [row] = await db
      .select()
      .from(cycleTable)
      .where(eq(cycleTable.id, created.id))
    expect(row).toBeUndefined()

    // Issues lost their cycle.
    const issue1Row = await db.query.issue.findFirst({
      where: eq(issue.id, issue1.id),
    })
    expect(issue1Row!.cycleId).toBeNull()
    const issue2Row = await db.query.issue.findFirst({
      where: eq(issue.id, issue2.id),
    })
    expect(issue2Row!.cycleId).toBeNull()

    // Cycle deletion event.
    const deletedEvents = await eventsOfType(
      db,
      owner.workspaceId,
      "cycle.deleted",
    )
    expect(deletedEvents.length).toBe(1)
    expect(deletedEvents[0].actorKind).toBe("human")
    // The stored and the public payloads keep the count and the team.
    expect(JSON.parse(String(deletedEvents[0].payload))).toMatchObject({
      issuesAffected: 2,
      teamId: owner.teamId,
    })
    const { items } = await listWorkspaceActivity(db, actor, { limit: 50 })
    const listed = items.find((item) => item.type === "cycle.deleted")
    expect(listed?.payload).toMatchObject({
      issuesAffected: 2,
      teamId: owner.teamId,
    })
  })

  test("refuses a completed cycle with no change", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      email: "owner@example.com",
      kind: "human" as const,
      role: "member" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    const created = await createCycle(db, {
      actor,
      now,
      startDate: thisWeek.startDate,
      teamId: owner.teamId,
      endDate: thisWeek.endDate,
    })
    // Complete it.
    await completeCycle(db, {
      actor,
      cycleId: created.id,
      now,
      rollover: "backlog",
    })
    // Try to delete.
    await expect(
      deleteCycle(db, { actor, cycleId: created.id }),
    ).rejects.toMatchObject({ key: "errors.cycle.cannotDeleteCompleted" })
    // Cycle still exists.
    const [row] = await db
      .select()
      .from(cycleTable)
      .where(eq(cycleTable.id, created.id))
    expect(row).toBeDefined()
    expect(row!.completedAt).not.toBeNull()
  })

  test("member can delete (same permission as createCycle)", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const actor = {
      email: member.email,
      kind: "human" as const,
      role: "member" as const,
      userId: member.userId,
      workspaceId: owner.workspaceId,
    }
    const created = await createCycle(db, {
      actor,
      now,
      startDate: thisWeek.startDate,
      teamId: owner.teamId,
      endDate: thisWeek.endDate,
    })
    const result = await deleteCycle(db, { actor, cycleId: created.id, now })
    expect(result.deleted).toBe(true)
  })

  test("another workspace's cycle answers NOT_FOUND", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      email: "owner@example.com",
      kind: "human" as const,
      role: "member" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    const created = await createCycle(db, {
      actor,
      now,
      startDate: thisWeek.startDate,
      teamId: owner.teamId,
      endDate: thisWeek.endDate,
    })
    // Create a second workspace and try to delete the first's cycle.
    const owner2 = await seedOwner(db)
    const actor2 = {
      email: "owner2@example.com",
      kind: "human" as const,
      role: "owner" as const,
      userId: owner2.userId,
      workspaceId: owner2.workspaceId,
    }
    await expect(
      deleteCycle(db, { actor: actor2, cycleId: created.id }),
    ).rejects.toMatchObject({ key: "errors.cycle.notFound" })
  })

  test("the composite FK refuses a cycle whose team is in another workspace", async () => {
    // A plain FK on `teamId` would accept the row and let workspace B's
    // queries by team pick up a cycle declared in A.
    const db = createMemoryDb()
    const a = await seedOwner(db)
    const b = await seedOwner(db)
    const now = Date.now()
    let refused = false
    try {
      await db.run(sql`
        insert into cycle (id, workspaceId, teamId, number, startDate, endDate, createdAt, updatedAt)
        values (${crypto.randomUUID()}, ${b.workspaceId}, ${a.teamId}, 1, '2026-09-14', '2026-09-20', ${now}, ${now})
      `)
    } catch (error) {
      refused = true
      const messages: string[] = []
      let current: unknown = error
      while (typeof current === "object" && current !== null) {
        if (
          "message" in current &&
          typeof (current as { message: unknown }).message === "string"
        ) {
          messages.push((current as { message: string }).message)
        }
        current =
          "cause" in current ? (current as { cause: unknown }).cause : undefined
      }
      expect(messages.join("\n")).toMatch(/FOREIGN KEY constraint failed/)
    }
    expect(refused).toBe(true)
  })

  test("0007 backfills cycleSequence on existing teams", () => {
    // A team written before `0007` must come back with the column at 0.
    const Database =
      require("better-sqlite3") as typeof import("better-sqlite3")
    const sqlite = new Database(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(loadMigrationSql("0001"))
    try {
      const suffix = crypto.randomUUID()
      const now = Date.now()
      sqlite
        .prepare(
          "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        )
        .run(`ws-${suffix}`, "Pre-cycle workspace", now, now)
      sqlite
        .prepare(
          "INSERT INTO team (id, workspaceId, key, name, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(`team-${suffix}`, `ws-${suffix}`, "PRE", "Pre-cycle", now, now)
      sqlite.exec(loadMigrationSqlSince("0002"))
      expect(
        sqlite
          .prepare("SELECT cycleSequence FROM team WHERE id = ?")
          .get(`team-${suffix}`),
      ).toEqual({ cycleSequence: 0 })
    } finally {
      sqlite.close()
    }
  })
})
