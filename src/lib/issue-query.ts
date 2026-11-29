// Namespace import on purpose: under `bun --bun` the `{ z }` alias of zod 4
// resolves to `undefined` (Bun mis-links `export { z, z as default }`).
import * as z from "zod"
import { issuePriorities, issueStatuses } from "@/lib/issue-fields"

/**
 * The persisted-query contract shared by the issue list, the board, cycles
 * and saved views: every filter, grouping and ordering the server accepts is
 * a closed enum here, so nothing coming from a URL reaches `ORDER BY` or
 * `GROUP BY` as a column name.
 */
export const issueGroupings = [
  "status",
  "assignee",
  "priority",
  "project",
  "cycle",
  "label",
  "none",
] as const
export type IssueGrouping = (typeof issueGroupings)[number]

export const issueLayouts = ["list", "board"] as const
export type IssueLayout = (typeof issueLayouts)[number]

export const issueOrders = [
  "updated",
  "created",
  "priority",
  "dueDate",
] as const
export type IssueOrder = (typeof issueOrders)[number]

/** Sentinels accepted in `assignee` beside member ids. */
export const assigneeMe = "me"
export const assigneeUnassigned = "unassigned"

/**
 * Sentinels accepted in `cycle` beside cycle ids: `current` is the active
 * cycle of each issue's own team (resolved per row, so it works across teams),
 * `none` matches issues outside any cycle.
 */
export const cycleCurrent = "current"
export const cycleNone = "none"

/** Distinct values per multi-valued filter (`assignee`, `createdBy`, `cycle`, `label`, `milestone`, `project`, `subscribed`). */
export const issueQueryListMax = 20
/**
 * Distinct ids across every multi-valued filter of one query. D1 allows 100
 * bound parameters per statement; `listIssues` binds the whole predicate in
 * each of its two statements, so 30 ids + every status + every priority +
 * team + workspace + actor + limit stays well under that (`issueQueryBindsMax`).
 */
export const issueQueryIdsMax = 30
/** Bound parameters one `listIssues` statement may carry (D1 caps at 100). */
export const issueQueryBindsMax = 60
/** Raw array length accepted before deduplication, whatever the values. */
export const issueQueryRawMax = 100
/** Rows one `listIssues` call returns at most; the default when no limit is given. */
export const issueListLimitMax = 500
/** Rows `searchIssues` (command menu) returns at most. */
export const issueSearchLimitMax = 50
/** Characters of a search string `searchIssues` looks at. */
export const issueSearchQueryMax = 100

const unique = <T>(values: readonly T[]) => [...new Set(values)]

/** Deduplicated, so repeated values never inflate the bound parameters. */
const idList = z
  .array(z.string().min(1).max(64))
  .max(issueQueryRawMax)
  .transform(unique)
  .refine((values) => values.length <= issueQueryListMax, {
    message: `at most ${issueQueryListMax} distinct values`,
  })

/** Closed enums: deduplicated, so the length is bounded by the enum itself. */
const enumList = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.array(z.enum(values)).max(issueQueryRawMax).transform(unique)

const idListKeys = [
  "assignee",
  "createdBy",
  "cycle",
  "label",
  "milestone",
  "project",
  "subscribed",
] as const

function countIds(
  query: {
    [K in (typeof idListKeys)[number]]?: readonly string[]
  },
) {
  return idListKeys.reduce((sum, key) => sum + (query[key]?.length ?? 0), 0)
}

/**
 * Dimensions whose verb can flip to "is not" (BR-PAR-051): the negated
 * dimension excludes its values (`NOT IN` / `NOT EXISTS`) instead of
 * requiring them. Alphabetical, which is also the normalized order of `not`.
 */
export const negatableDimensions = [
  "assignee",
  "cycle",
  "label",
  "milestone",
  "priority",
  "project",
  "status",
] as const
export type NegatableDimension = (typeof negatableDimensions)[number]

/** Dimensions negated, in `negatableDimensions` order, without repeats. */
const notList = z
  .array(z.enum(negatableDimensions))
  .max(issueQueryRawMax)
  .transform((values) =>
    negatableDimensions.filter((dimension) => values.includes(dimension)),
  )

const issueQueryShape = z.object({
  /**
   * Include archived issues in the list. Absent (or `false`) hides them:
   * archived work stays in the counts and progress, only the default views
   * drop it. A trashed issue is never listed, archived flag or not.
   */
  archived: z
    .boolean()
    .optional()
    .describe(
      "true also lists archived issues; omitted or false hides them (archived issues still count in progress). Ignored when deleted is true",
    ),
  /**
   * `true` lists the trash only; absent or `false` lists the live issues.
   * Trash wins over `archived`: a trashed archived issue shows in the trash
   * alone, and restoring it lands it back in the archive pool (hidden by
   * default).
   */
  deleted: z
    .boolean()
    .optional()
    .describe(
      "true lists only the trash (issues removed with delete_issue); omitted or false lists live issues. Wins over archived",
    ),
  /** `"me"`, `"unassigned"` or member ids; several values are OR-ed. */
  assignee: idList
    .optional()
    .describe(
      'Assignee filter: member user ids (from get_workspace), "me" (the caller) or "unassigned"; several values are OR-ed. Up to 20 distinct values, 64 characters each. Negatable through not',
    ),
  /** `"me"` or member ids; issues whose `createdByUserId` is one of them. */
  createdBy: idList
    .optional()
    .describe(
      'Creator filter: member user ids (from get_workspace) or "me" (the caller); several values are OR-ed. Up to 20 distinct values. Not negatable',
    ),
  /** `"current"`, `"none"` or cycle ids; several values are OR-ed. */
  cycle: idList
    .optional()
    .describe(
      'Cycle filter: cycle ids (from list_cycles), "current" (the open cycle of each issue\'s own team whose dates contain today, UTC) or "none" (outside any cycle); several values are OR-ed. Up to 20 distinct values. Negatable through not',
    ),
  group: z
    .enum(issueGroupings)
    .optional()
    .describe(
      "Grouping the app uses to display the list (status, assignee, priority, project, cycle, label or none). Stored in views; it does not filter or change the rows list_issues returns",
    ),
  label: idList
    .optional()
    .describe(
      "Label filter: label ids (from list_labels); an issue matches when it carries any of them. Up to 20 distinct values. Negated through not, it keeps issues carrying none of them (unlabelled ones included)",
    ),
  layout: z
    .enum(issueLayouts)
    .optional()
    .describe(
      "How the app displays the issues: list (rows) or board (columns). Stored in views; it does not change the rows list_issues returns",
    ),
  /** Milestone ids; several values are OR-ed. Null milestone is "not" any id. */
  milestone: idList
    .optional()
    .describe(
      "Milestone filter: milestone ids (from list_milestones); several values are OR-ed. Up to 20 distinct values. Negated through not, issues without a milestone also match",
    ),
  /**
   * Dimensions read as "is not": their values are excluded. Absent for the
   * URLs written before negation existed, which keep meaning inclusion.
   */
  not: notList
    .optional()
    .describe(
      'Filters to read as "is not": each listed dimension (assignee, cycle, label, milestone, priority, project or status) excludes its values instead of requiring them. A dimension without values in this query is ignored. Omitted means every filter is "is"',
    ),
  order: z
    .enum(issueOrders)
    .optional()
    .describe(
      "Sort order: updated (default, most recently updated first), created (newest first), priority (urgent first, then most recently updated) or dueDate (earliest first, issues without a due date last)",
    ),
  priority: enumList(issuePriorities)
    .optional()
    .describe(
      "Priority filter: any of urgent, high, medium, low, none; several values are OR-ed. Negatable through not",
    ),
  project: idList
    .optional()
    .describe(
      "Project filter: project ids (from list_projects); several values are OR-ed. Up to 20 distinct values. Negated through not, issues without a project also match",
    ),
  /** `false` hides issues that have a parent; default shows every issue. */
  showSubIssues: z
    .boolean()
    .optional()
    .describe(
      "false hides issues that have a parent (lists top-level issues only); omitted or true lists sub-issues too",
    ),
  status: enumList(issueStatuses)
    .optional()
    .describe(
      "Status filter: any of backlog, todo, in_progress, done, canceled; several values are OR-ed. Negatable through not",
    ),
  /**
   * `"me"` or member ids. An issue matches when one of them is still a
   * workspace member and is in the S11 audience (assignee, creator, comment
   * author, or lead of the issue's project).
   */
  subscribed: idList
    .optional()
    .describe(
      'Subscriber filter: member user ids (from get_workspace) or "me". An issue matches when one of them is still a member and follows it: its assignee, creator, a comment author, the lead of its project, or watching it (watch_issue), and not silencing it (unwatch_issue), which wins over every other link. Up to 20 distinct values. Not negatable',
    ),
  team: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Team id (from get_workspace, not the team key) to restrict the issues to one team; omitted lists every team",
    ),
})

export const issueQuerySchema = issueQueryShape.refine(
  (query) => countIds(query) <= issueQueryIdsMax,
  { message: `at most ${issueQueryIdsMax} ids across filters` },
)

export type IssueQuery = z.infer<typeof issueQueryShape>

const listKeys = [
  "assignee",
  "createdBy",
  "cycle",
  "label",
  "milestone",
  "priority",
  "project",
  "status",
  "subscribed",
] as const
type ListKey = (typeof listKeys)[number]
const listElement: Record<ListKey, z.ZodType<string>> = {
  assignee: z.string().min(1).max(64),
  createdBy: z.string().min(1).max(64),
  cycle: z.string().min(1).max(64),
  label: z.string().min(1).max(64),
  milestone: z.string().min(1).max(64),
  priority: z.enum(issuePriorities),
  project: z.string().min(1).max(64),
  status: z.enum(issueStatuses),
  subscribed: z.string().min(1).max(64),
}
const scalarKeys = ["group", "layout", "order", "team"] as const

type SearchInput =
  | URLSearchParams
  | string
  | Record<string, string | string[] | boolean | undefined | unknown>

function readValues(search: SearchInput, key: string): string[] {
  if (typeof search === "string") {
    return readValues(new URLSearchParams(search), key)
  }
  const raw =
    search instanceof URLSearchParams ? search.getAll(key) : search[key]
  const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
  return values
    .flatMap((value) =>
      typeof value === "string"
        ? value.split(",")
        : typeof value === "boolean"
          ? [String(value)]
          : [],
    )
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

/**
 * Reads a query from URL search params (or the router's search object).
 * Lenient on purpose: unknown values are dropped, never thrown, so a stale
 * or hand-edited URL still renders the list with the filters it understands.
 */
export function parseIssueQuery(search: SearchInput): IssueQuery {
  const query: IssueQuery = {}
  let idBudget = issueQueryIdsMax
  for (const key of listKeys) {
    let values = unique(
      readValues(search, key).filter(
        (value) => listElement[key].safeParse(value).success,
      ),
    )
    // Over the limits the extra values are dropped, never thrown: the URL
    // still renders with the first filters it carries. Enum lists are bounded
    // by deduplication alone.
    if (key !== "status" && key !== "priority") {
      values = values.slice(0, Math.min(issueQueryListMax, idBudget))
      idBudget -= values.length
    }
    if (values.length > 0) query[key] = values as never
  }
  for (const key of scalarKeys) {
    const [value] = readValues(search, key)
    if (value === undefined) continue
    const parsed = issueQueryShape.shape[key].safeParse(value)
    if (parsed.success && parsed.data !== undefined) {
      query[key] = parsed.data as never
    }
  }
  const [showSubIssues] = readValues(search, "showSubIssues")
  if (showSubIssues === "true") query.showSubIssues = true
  if (showSubIssues === "false") query.showSubIssues = false
  const [archived] = readValues(search, "archived")
  if (archived === "true") query.archived = true
  if (archived === "false") query.archived = false
  const [deleted] = readValues(search, "deleted")
  if (deleted === "true") query.deleted = true
  if (deleted === "false") query.deleted = false
  const not = activeNegations(query, readValues(search, "not"))
  if (not.length > 0) query.not = not
  return query
}

/**
 * The negations that apply: known dimensions that carry values, in
 * `negatableDimensions` order. A `not` for an empty dimension means nothing
 * and is dropped, so removing a dimension also clears its negation.
 */
function activeNegations(
  query: IssueQuery,
  requested: readonly string[] | undefined,
): NegatableDimension[] {
  if (!requested || requested.length === 0) return []
  return negatableDimensions.filter(
    (dimension) =>
      requested.includes(dimension) && (query[dimension]?.length ?? 0) > 0,
  )
}

/** Whether `dimension` reads as "is not" in `query`. */
export function isNegated(
  query: IssueQuery,
  dimension: NegatableDimension,
): boolean {
  return query.not?.includes(dimension) ?? false
}

/** `query` with the verb of `dimension` flipped between "is" and "is not". */
export function toggleNegation(
  query: IssueQuery,
  dimension: NegatableDimension,
): IssueQuery {
  const current = query.not ?? []
  const requested = current.includes(dimension)
    ? current.filter((item) => item !== dimension)
    : [...current, dimension]
  const not = activeNegations(query, requested)
  const out: IssueQuery = { ...query }
  if (not.length === 0) delete out.not
  else out.not = not
  return out
}

/**
 * The inverse of `parseIssueQuery`: a flat `Record<string, string>` ready for
 * the router's `search` or `URLSearchParams`. Empty arrays and undefined
 * values are omitted so the URL only carries what the user chose.
 */
export function serializeIssueQuery(query: IssueQuery): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of listKeys) {
    const values = query[key]
    if (values && values.length > 0) out[key] = values.join(",")
  }
  for (const key of scalarKeys) {
    const value = query[key]
    if (value) out[key] = value
  }
  if (query.showSubIssues !== undefined) {
    out.showSubIssues = String(query.showSubIssues)
  }
  if (query.archived !== undefined) {
    out.archived = String(query.archived)
  }
  if (query.deleted !== undefined) {
    out.deleted = String(query.deleted)
  }
  const not = activeNegations(query, query.not)
  if (not.length > 0) out.not = not.join(",")
  return out
}

/**
 * The search of the board reached from a list: the same query in the other
 * layout. `layout=board` tells this board from the menu's own Quadro (see
 * `menuPathname`). The trash stays behind, because a board of trashed cards
 * has no move to offer.
 */
export function boardViewSearch(query: IssueQuery): Record<string, string> {
  return serializeIssueQuery({ ...query, deleted: undefined, layout: "board" })
}

/**
 * The path the sidebar highlights. A board reached from a list is that list
 * in another layout, so the menu keeps the list's item; `/board` without the
 * marker is the menu's own Quadro.
 */
export function menuPathname(pathname: string, query: IssueQuery): string {
  return pathname === "/board" && query.layout === "board"
    ? "/issues"
    : pathname
}

/**
 * Saved views persist one `IssueQuery` as JSON (`view.query`). Both
 * directions go through `issueQuerySchema`, so the stored text is always the
 * normalized shape (deduplicated lists, closed enums) and a row edited by
 * hand can never reach `listIssues` with values the schema refuses.
 */
export const viewVisibilities = ["personal", "team", "workspace"] as const
export type ViewVisibility = (typeof viewVisibilities)[number]

export function isViewVisibility(value: string): value is ViewVisibility {
  return (viewVisibilities as readonly string[]).includes(value)
}

export const viewNameMax = 60
export const viewDescriptionMax = 500
/** Saved views one user may own per workspace (the quota that matters). */
export const userViewsMax = 50
/** Administrative ceiling for the whole workspace, above the per-user one. */
export const workspaceViewsMax = 500

/** Drops empty lists and undefined scalars so the JSON only carries choices. */
function compactIssueQuery(query: IssueQuery): IssueQuery {
  const normalized: IssueQuery = {}
  for (const key of listKeys) {
    const values = query[key]
    if (values && values.length > 0) normalized[key] = values as never
  }
  for (const key of scalarKeys) {
    const value = query[key]
    if (value) normalized[key] = value as never
  }
  if (query.showSubIssues !== undefined) {
    normalized.showSubIssues = query.showSubIssues
  }
  if (query.archived !== undefined) {
    normalized.archived = query.archived
  }
  if (query.deleted !== undefined) {
    normalized.deleted = query.deleted
  }
  const not = activeNegations(normalized, query.not)
  if (not.length > 0) normalized.not = not
  return normalized
}

/**
 * Validates and normalizes a query for storage; `null` when the schema
 * refuses it (the command maps that to `errors.view.queryInvalid`).
 */
export function serializeViewQuery(query: unknown): string | null {
  const parsed = issueQuerySchema.safeParse(query)
  if (!parsed.success) return null
  return JSON.stringify(compactIssueQuery(parsed.data))
}

/**
 * Reads a stored view query. Lenient like `parseIssueQuery`: text that no
 * longer parses (a row written before a filter was removed) yields the empty
 * query, so the view still opens instead of crashing the list.
 */
export function parseViewQuery(json: string): IssueQuery {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return {}
  }
  const parsed = issueQuerySchema.safeParse(raw)
  return parsed.success ? compactIssueQuery(parsed.data) : {}
}
