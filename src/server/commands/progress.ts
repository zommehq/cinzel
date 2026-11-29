import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm"
import { todayIsoDate } from "@/lib/cycle-fields"
import {
  cycleSuccessRate,
  type ProgressPoint,
  type ProgressSeries,
  progressSeriesBatchMaxPoints,
  progressSeriesMaxDays,
  projectProgressSeriesBatchMax,
} from "@/lib/progress-fields"
import { activityEvent, cycle, issue, project } from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"

const dayMs = 86_400_000

type ScopeKind = "cycle" | "project"

type RawEvent = {
  createdAt: Date | number | null
  issueId: string | null
  payload: string | null
  type: string | null
}

type Seed = {
  createdAt: Date | number
  id: string
  status: string
}

type IssueState = {
  member: boolean
  started: boolean
  status: string
}

function parseCivil(value: string): number {
  const [year, month, day] = value.split("-").map(Number)
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1)
}

function formatCivil(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function civilOf(value: Date | number): string {
  const date = value instanceof Date ? value : new Date(value)
  return date.toISOString().slice(0, 10)
}

/**
 * Window actually rendered, at most `progressSeriesMaxDays` wide. The lookback
 * is anchored on the last day that can show a baseline (`today` when it falls
 * inside `[start, end]`), not on a planned `end` that may be years ahead:
 * walking back from that end would land the whole window in the future and
 * drop the days already elapsed. `points` is the inclusive length (no array).
 * `truncated` when either side of the requested range was cut.
 */
function seriesWindow(
  start: string,
  end: string,
  today: string,
): { end: string; points: number; start: string; truncated: boolean } {
  if (start > end) return { end, points: 0, start, truncated: false }
  const anchor = today < start ? start : today > end ? end : today
  const floor = formatCivil(parseCivil(anchor) - progressSeriesMaxDays * dayMs)
  const windowStart = start < floor ? floor : start
  const windowEndMs = Math.min(
    parseCivil(end),
    parseCivil(windowStart) + progressSeriesMaxDays * dayMs,
  )
  const windowEnd = formatCivil(windowEndMs)
  const points = (windowEndMs - parseCivil(windowStart)) / dayMs + 1
  return {
    end: windowEnd,
    points,
    start: windowStart,
    truncated: windowStart !== start || windowEnd !== end,
  }
}

/** Inclusive civil range. Empty when `start` is after `end`. */
function eachCivilDate(start: string, end: string): string[] {
  const dates: string[] = []
  for (
    let cursor = parseCivil(start);
    cursor <= parseCivil(end);
    cursor += dayMs
  ) {
    dates.push(formatCivil(cursor))
  }
  return dates
}

function readEnds(payload: string | null): { from: string; to: string } {
  if (!payload) return { from: "", to: "" }
  try {
    const parsed = JSON.parse(payload) as { from?: unknown; to?: unknown }
    return {
      from: typeof parsed.from === "string" ? parsed.from : "",
      to: typeof parsed.to === "string" ? parsed.to : "",
    }
  } catch {
    return { from: "", to: "" }
  }
}

function linkType(kind: ScopeKind): string {
  return kind === "cycle" ? "issue.cycle_changed" : "issue.project_changed"
}

/**
 * An event belongs to a live issue: the event has no issue (scope-level
 * events) or its issue still exists in the workspace out of the trash.
 * Trashed issues drop out of the series — they are absent from the read,
 * and the trash is not part of the scope. Evaluated on the current
 * `deletedAt`, so restoring the issue brings its trail back.
 */
function liveIssueEvent(workspaceId: string): SQL {
  return sql`(
    ${activityEvent.issueId} is null
    or exists (
      select 1 from ${issue} as live
      where live.id = ${activityEvent.issueId}
        and live.workspaceId = ${workspaceId}
        and live.deletedAt is null
    )
  )`
}

/**
 * Events that put an issue in this scope or take it out, plus creation and
 * status changes of those same issues. One statement: the anchor row (cycle
 * or project) left-joined to the events, so a scope with no history still
 * returns its dates.
 */
function scopeEventMatch(
  scopeId: string,
  workspaceId: string,
  kind: ScopeKind,
) {
  const type = linkType(kind)
  return sql`(
    (${activityEvent.type} = ${type} and (
      json_extract(${activityEvent.payload}, '$.to') = ${scopeId}
      or json_extract(${activityEvent.payload}, '$.from') = ${scopeId}
    ))
    or (
      ${activityEvent.type} in ('issue.created', 'issue.status_changed')
      and ${activityEvent.issueId} in (
        select e2.issueId from activity_event as e2
        where e2.workspaceId = ${workspaceId}
        and e2.type = ${type}
        and (
          json_extract(e2.payload, '$.to') = ${scopeId}
          or json_extract(e2.payload, '$.from') = ${scopeId}
        )
      )
    )
  )`
}

function ensure(states: Map<string, IssueState>, issueId: string): IssueState {
  const existing = states.get(issueId)
  if (existing) return existing
  const created: IssueState = { member: false, started: false, status: "todo" }
  states.set(issueId, created)
  return created
}

function noteStarted(state: IssueState, status: string) {
  if (status === "in_progress" || status === "done") state.started = true
}

function applyEvent(
  states: Map<string, IssueState>,
  event: RawEvent,
  scopeId: string,
  kind: ScopeKind,
) {
  if (!event.issueId || !event.type) return
  const state = ensure(states, event.issueId)
  if (event.type === "issue.created") return
  if (event.type === "issue.status_changed") {
    const ends = readEnds(event.payload)
    noteStarted(state, ends.from)
    noteStarted(state, ends.to)
    if (ends.to) state.status = ends.to
    return
  }
  if (event.type !== linkType(kind)) return
  state.member = readEnds(event.payload).to === scopeId
}

function inScope(state: IssueState): boolean {
  return state.member && state.status !== "canceled"
}

/**
 * Daily scope / started / completed (BR-PAR-027…031).
 * Scope counts an issue at the end of day D when it still belongs to the
 * scope and is not canceled. Started sticks once a status event names
 * `in_progress` or `done`, and still requires the issue to be in scope.
 * Completed is "still done at the end of D".
 */
function replay(input: {
  end: string
  events: RawEvent[]
  kind: ScopeKind
  scopeId: string
  seeds: Seed[]
  start: string
  today: string
}): ProgressSeries {
  const window = seriesWindow(input.start, input.end, input.today)
  const states = new Map<string, IssueState>()
  const seen = new Set(
    input.events.flatMap((event) => (event.issueId ? [event.issueId] : [])),
  )
  const seeds = input.seeds.filter((seed) => !seen.has(seed.id))
  const byDay = new Map<string, RawEvent[]>()
  for (const event of input.events) {
    if (!event.createdAt || !event.type || !event.issueId) continue
    const day = civilOf(event.createdAt)
    // Days before the rendered window, including a clamped-away start,
    // fold into the first point the same way a cycle replays events that
    // predate its start.
    if (day < window.start) {
      applyEvent(states, event, input.scopeId, input.kind)
      continue
    }
    const list = byDay.get(day) ?? []
    list.push(event)
    byDay.set(day, list)
  }

  const points: ProgressPoint[] = []
  let successRate: number | null = null
  for (const date of eachCivilDate(window.start, window.end)) {
    if (date > input.today) {
      points.push({ completed: null, date, scope: null, started: null })
      continue
    }
    for (const event of byDay.get(date) ?? []) {
      applyEvent(states, event, input.scopeId, input.kind)
    }
    let scope = 0
    let started = 0
    let completed = 0
    let inProgress = 0
    for (const state of states.values()) {
      if (!inScope(state)) continue
      scope += 1
      if (state.started) started += 1
      if (state.status === "done") completed += 1
      if (state.status === "in_progress") inProgress += 1
    }
    for (const seed of seeds) {
      if (civilOf(seed.createdAt) > date) continue
      if (seed.status === "canceled") continue
      scope += 1
      if (seed.status === "in_progress" || seed.status === "done") started += 1
      if (seed.status === "done") completed += 1
      if (seed.status === "in_progress") inProgress += 1
    }
    points.push({ completed, date, scope, started })
    successRate = cycleSuccessRate(completed, inProgress, scope)
  }
  return { points, successRate, truncated: window.truncated }
}

/**
 * Project progress from `startDate`, or `createdAt` when the project has
 * no start date, through `today` (UTC civil dates). Two statements: anchor
 * left-joined to scope events, then the issues currently on the project
 * (rows with no audit trail).
 */
export async function projectProgressSeries(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { projectId: string; today?: string },
): Promise<ProgressSeries> {
  const today = input.today ?? todayIsoDate()
  const rows = await db
    .select({
      anchor: project.createdAt,
      anchorStart: project.startDate,
      createdAt: activityEvent.createdAt,
      issueId: activityEvent.issueId,
      payload: activityEvent.payload,
      type: activityEvent.type,
    })
    .from(project)
    .leftJoin(
      activityEvent,
      and(
        eq(activityEvent.workspaceId, project.workspaceId),
        scopeEventMatch(input.projectId, actor.workspaceId, "project"),
        liveIssueEvent(actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(project.id, input.projectId),
        and(
          eq(project.workspaceId, actor.workspaceId),
          isNull(project.deletedAt),
        ),
      ),
    )
    .orderBy(asc(activityEvent.createdAt), sql`${activityEvent}.rowid`)
  const anchor = rows[0]
  if (!anchor) throw new NotFoundError("errors.project.notFound")
  const seeds = await db
    .select({
      createdAt: issue.createdAt,
      id: issue.id,
      status: issue.status,
    })
    .from(issue)
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        eq(issue.projectId, input.projectId),
        // Trashed issues leave the scope (archived ones keep counting).
        isNull(issue.deletedAt),
      ),
    )
  return replay({
    end: today,
    events: rows,
    kind: "project",
    scopeId: input.projectId,
    seeds,
    start: anchor.anchorStart ?? civilOf(anchor.anchor),
    today,
  })
}

/**
 * Cycle burn-up from `startDate` through `endDate`. Days after `today` are
 * null. Two statements, same split as the project series.
 */
export async function cycleBurnup(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { cycleId: string; today?: string },
): Promise<ProgressSeries> {
  const today = input.today ?? todayIsoDate()
  const rows = await db
    .select({
      anchorEnd: cycle.endDate,
      anchorStart: cycle.startDate,
      createdAt: activityEvent.createdAt,
      issueId: activityEvent.issueId,
      payload: activityEvent.payload,
      type: activityEvent.type,
    })
    .from(cycle)
    .leftJoin(
      activityEvent,
      and(
        eq(activityEvent.workspaceId, cycle.workspaceId),
        scopeEventMatch(input.cycleId, actor.workspaceId, "cycle"),
        liveIssueEvent(actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(cycle.id, input.cycleId),
        eq(cycle.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(asc(activityEvent.createdAt), sql`${activityEvent}.rowid`)
  const anchor = rows[0]
  if (!anchor) throw new NotFoundError("errors.cycle.notFound")
  const seeds = await db
    .select({
      createdAt: issue.createdAt,
      id: issue.id,
      status: issue.status,
    })
    .from(issue)
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        eq(issue.cycleId, input.cycleId),
        // Trashed issues leave the cycle's open work (archived keep counting).
        isNull(issue.deletedAt),
      ),
    )
  return replay({
    end: anchor.anchorEnd,
    events: rows,
    kind: "cycle",
    scopeId: input.cycleId,
    seeds,
    start: anchor.anchorStart,
    today,
  })
}

/**
 * Events that move an issue into or out of one of `projectIds`, plus creation
 * and status changes of those same issues. One scan: workspace, type, project.
 * The id list is one JSON array, bound again at each `json_each` (four times
 * here). A per-id `IN` list is 4N parameters and D1 rejects the statement
 * above 100; this stays a handful whatever the batch size. `workspaceId` and
 * `type` stay in the predicate so `activity_event_workspace_type_idx` applies.
 */
function projectBatchEventMatch(
  projectIds: readonly string[],
  workspaceId: string,
) {
  const list = JSON.stringify(projectIds)
  return sql`(
    (${activityEvent.type} = 'issue.project_changed' and (
      json_extract(${activityEvent.payload}, '$.to') in (select value from json_each(${list}))
      or json_extract(${activityEvent.payload}, '$.from') in (select value from json_each(${list}))
    ))
    or (
      ${activityEvent.type} in ('issue.created', 'issue.status_changed')
      and ${activityEvent.issueId} in (
        select e2.issueId from activity_event as e2
        where e2.workspaceId = ${workspaceId}
        and e2.type = 'issue.project_changed'
        and (
          json_extract(e2.payload, '$.to') in (select value from json_each(${list}))
          or json_extract(e2.payload, '$.from') in (select value from json_each(${list}))
        )
      )
    )
  )`
}

function projectsNamed(
  payload: string | null,
  allowed: ReadonlySet<string>,
): string[] {
  const ends = readEnds(payload)
  const named: string[] = []
  if (allowed.has(ends.to)) named.push(ends.to)
  if (ends.from !== ends.to && allowed.has(ends.from)) named.push(ends.from)
  return named
}

function eventsByProject(
  events: RawEvent[],
  allowed: ReadonlySet<string>,
): Map<string, RawEvent[]> {
  const touched = new Map<string, Set<string>>()
  for (const event of events) {
    if (event.type !== "issue.project_changed" || !event.issueId) continue
    const named = projectsNamed(event.payload, allowed)
    if (named.length === 0) continue
    const set = touched.get(event.issueId) ?? new Set<string>()
    for (const id of named) set.add(id)
    touched.set(event.issueId, set)
  }
  const grouped = new Map<string, RawEvent[]>()
  for (const id of allowed) grouped.set(id, [])
  for (const event of events) {
    if (!event.type) continue
    if (event.type === "issue.project_changed") {
      for (const id of projectsNamed(event.payload, allowed)) {
        grouped.get(id)?.push(event)
      }
      continue
    }
    if (
      (event.type !== "issue.created" &&
        event.type !== "issue.status_changed") ||
      !event.issueId
    ) {
      continue
    }
    for (const id of touched.get(event.issueId) ?? []) {
      grouped.get(id)?.push(event)
    }
  }
  return grouped
}

/**
 * Progress for many projects. Two statements for the whole page: the event
 * scan above, then the projects' current issues. That second statement also
 * carries `startDate` and `createdAt`; the window is `startDate`, or
 * `createdAt` when the project has no start date (same as
 * `projectProgressSeries`). Each project reuses `replay`. Unknown ids and
 * ids from another workspace are omitted.
 */
export async function projectProgressSeriesBatch(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectIds: readonly string[],
  input: { today?: string } = {},
): Promise<Map<string, ProgressSeries>> {
  if (projectIds.length > projectProgressSeriesBatchMax) {
    // The server fn refuses at the same ceiling in zod. This is the
    // direct-caller path.
    throw new ValidationError("errors.progress.batchTooLarge")
  }
  const ids = [...new Set(projectIds)]
  if (ids.length === 0) return new Map()
  const today = input.today ?? todayIsoDate()
  const events = await db
    .select({
      createdAt: activityEvent.createdAt,
      issueId: activityEvent.issueId,
      payload: activityEvent.payload,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.workspaceId, actor.workspaceId),
        projectBatchEventMatch(ids, actor.workspaceId),
        liveIssueEvent(actor.workspaceId),
      ),
    )
    .orderBy(asc(activityEvent.createdAt), sql`${activityEvent}.rowid`)
  const issueRows = await db
    .select({
      anchor: project.createdAt,
      createdAt: issue.createdAt,
      id: issue.id,
      projectId: project.id,
      startDate: project.startDate,
      status: issue.status,
    })
    .from(project)
    .leftJoin(
      issue,
      and(
        eq(issue.workspaceId, project.workspaceId),
        eq(issue.projectId, project.id),
        isNull(issue.deletedAt),
      ),
    )
    .where(
      and(
        and(
          eq(project.workspaceId, actor.workspaceId),
          isNull(project.deletedAt),
        ),
        sql`${project.id} in (select value from json_each(${JSON.stringify(ids)}))`,
      ),
    )
  const anchors = new Map<string, { seeds: Seed[]; start: string }>()
  for (const row of issueRows) {
    let entry = anchors.get(row.projectId)
    if (!entry) {
      entry = {
        seeds: [],
        start: row.startDate ?? civilOf(row.anchor),
      }
      anchors.set(row.projectId, entry)
    }
    if (row.id !== null && row.createdAt !== null && row.status !== null) {
      entry.seeds.push({
        createdAt: row.createdAt,
        id: row.id,
        status: row.status,
      })
    }
  }
  let points = 0
  for (const anchor of anchors.values()) {
    points += seriesWindow(anchor.start, today, today).points
  }
  if (points > progressSeriesBatchMaxPoints) {
    throw new ValidationError("errors.progress.batchTooLarge")
  }
  const grouped = eventsByProject(events, new Set(anchors.keys()))
  const series = new Map<string, ProgressSeries>()
  for (const id of ids) {
    const anchor = anchors.get(id)
    if (!anchor) continue
    series.set(
      id,
      replay({
        end: today,
        events: grouped.get(id) ?? [],
        kind: "project",
        scopeId: id,
        seeds: anchor.seeds,
        start: anchor.start,
        today,
      }),
    )
  }
  return series
}
