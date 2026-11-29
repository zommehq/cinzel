import { and, desc, eq, isNull, or, type SQL, sql } from "drizzle-orm"
import { issueSearchQueryMax } from "@/lib/issue-query"
import {
  artifact,
  initiative,
  issue,
  issueKeyAlias,
  project,
} from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import { parseKeyQuery } from "./issue-search"
import type { AppDatabase } from "./types"

/**
 * Server-side search behind the assistant's context picker: the picker sends
 * the typed text and shows only these hits, instead of downloading every
 * issue, project, document and initiative of the workspace.
 *
 * Every read is scoped to `actor.workspaceId` and drops the rows the default
 * lists drop: trashed or archived issues (`listIssues`), trashed or archived
 * documents (`listArtifacts`). Projects and initiatives have no trash, and
 * `listProjects`/`listInitiatives` return every status, so neither does
 * this search.
 */

export type AssistantContextType =
  | "artifact"
  | "initiative"
  | "issue"
  | "project"

/** Same shape as `AssistantContextChoice` (`assistant-panel-state.ts`). */
export interface AssistantContextHit {
  id: string
  label: string
  type: AssistantContextType
  value: string
}

/** Hits per type, at most; four types keep the total at 32 or fewer. */
export const ASSISTANT_CONTEXT_TYPE_LIMIT = 8

/** `%`, `_` and `\` typed by the user are literal characters, not wildcards. */
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/** Explicit folds for Latin letters that NFD does not decompose. */
const LatinFolds = new Map([
  ["đ", "d"],
  ["ħ", "h"],
  ["ı", "i"],
  ["ł", "l"],
  ["ŀ", "l"],
  ["ø", "o"],
  ["ŧ", "t"],
])
const Ligatures = new Map([
  ["ß", "ss"],
  ["ẞ", "ss"],
  ["æ", "ae"],
  ["Æ", "ae"],
  ["œ", "oe"],
  ["Œ", "oe"],
])

/** Used only to generate classes for the explicitly covered letter ranges. */
function foldCoveredLetter(value: string): string {
  return [...value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()]
    .map(
      (char) =>
        LatinFolds.get(char) ??
        Ligatures.get(char) ??
        (char === "ς" ? "σ" : char),
    )
    .join("")
}

/**
 * Match variants through GLOB classes instead of one SQL replace per letter:
 * long replacement chains overflow libSQL's parser stack. Only the covered
 * letters' NFD marks and six ligatures need replacement on the column.
 */
const LETTER_FOLDS = new Map(Ligatures)
const COMBINING_MARKS = new Set<string>()
for (const [start, end] of [
  [0x41, 0x5a],
  [0xc0, 0x17f],
  [0x370, 0x3ff],
  [0x400, 0x4ff],
]) {
  for (let code = start; code <= end; code += 1) {
    const letter = String.fromCodePoint(code)
    if (!/\p{L}/u.test(letter)) continue
    const base = foldCoveredLetter(letter)
    if (start === 0xc0 && !/^[a-z]$/.test(base)) continue
    LETTER_FOLDS.set(letter, base)
    LETTER_FOLDS.set(base, base)
    for (const mark of letter.normalize("NFD").match(/\p{M}/gu) ?? []) {
      COMBINING_MARKS.add(mark)
    }
  }
}
// New Latin ranges reuse the original mark budget; unsupported marks stay literal.
for (const [start, end] of [
  [0x180, 0x24f],
  [0x1e00, 0x1eff],
]) {
  for (let code = start; code <= end; code += 1) {
    const letter = String.fromCodePoint(code)
    if (!/\p{L}/u.test(letter)) continue
    const [base, ...marks] = letter.normalize("NFD")
    const foldedBase = base === undefined ? undefined : LETTER_FOLDS.get(base)
    if (
      foldedBase !== undefined &&
      [...foldedBase].length === 1 &&
      marks.length > 0 &&
      marks.every((mark) => COMBINING_MARKS.has(mark))
    ) {
      LETTER_FOLDS.set(letter, foldedBase)
    }
  }
}

// Invert the same map used by the query, so every folded letter can match itself.
const LETTER_VARIANTS = new Map<string, Set<string>>()
for (const [letter, base] of LETTER_FOLDS) {
  if ([...base].length !== 1) continue // Ligatures expand through SQL replace().
  const variants = LETTER_VARIANTS.get(base) ?? new Set([base])
  variants.add(letter)
  LETTER_VARIANTS.set(base, variants)
}

/** Only generated marks and mapped letters transform; other code points are literal. */
export function foldSearchText(value: string): string {
  return [...value]
    .map((char) =>
      COMBINING_MARKS.has(char) ? "" : (LETTER_FOLDS.get(char) ?? char),
    )
    .join("")
}

const COLUMN_REPLACEMENTS = [
  ...[...COMBINING_MARKS].map((mark) => [mark, ""]),
  ...Ligatures,
]
const STRIP_OPEN = sql.raw("replace(".repeat(COLUMN_REPLACEMENTS.length))
const STRIP_CLOSE = sql.raw(
  COLUMN_REPLACEMENTS.map(([from, to]) => `, '${from}', '${to}')`).join(""),
)

function stripMarksSql(column: unknown): SQL {
  return sql`${STRIP_OPEN}${column}${STRIP_CLOSE}`
}

/** Covered letters match their class; GLOB metacharacters remain literal. */
function globPattern(folded: string): string {
  let pattern = ""
  for (const char of folded) {
    if (char === "*" || char === "?" || char === "[") {
      pattern += `[${char}]`
    } else {
      const variants = LETTER_VARIANTS.get(char)
      pattern += variants ? `[${[...variants].join("")}]` : char
    }
  }
  return pattern
}

/** `query` must already be folded by `foldSearchText`. */
function containsPattern(column: unknown, query: string): SQL {
  return sql`${stripMarksSql(column)} glob ${`*${globPattern(query)}*`}`
}

function prefixFirst(column: unknown, query: string): SQL {
  return sql`case when ${stripMarksSql(column)} glob ${`${globPattern(query)}*`} then 0 else 1 end`
}

const issueLabel = (row: { key: string; title: string }) =>
  `${row.key} · ${row.title}`

function hit(type: AssistantContextType, id: string, label: string) {
  return { id, label, type, value: `${type}:${id}` }
}

/**
 * Case- and accent-insensitive keyword match (`globPattern`: "validacao"
 * finds "Validação" and the other way round) over
 * project names, issue keys and titles, document titles and initiative
 * names, at most `limit` (≤ 8) hits per type. Order: issues whose key
 * matches the query (exact key first, then key prefixes; `DJA-12`,
 * `dja 12` and a bare `12` all name a key), then projects, the remaining
 * issues, documents and initiatives; inside a type, names that start with
 * the query come first, then the most recently updated.
 *
 * An empty query answers the most recently updated rows of each type (same
 * caps), so the picker is useful before anything is typed.
 */
export async function searchAssistantContext(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { limit?: number; q?: string } = {},
): Promise<AssistantContextHit[]> {
  const query = (input.q ?? "").trim()
  if (query.length > issueSearchQueryMax) {
    throw new ValidationError("errors.issue.searchTooLong")
  }
  const size = Math.min(
    Math.max(1, Math.trunc(input.limit ?? ASSISTANT_CONTEXT_TYPE_LIMIT)),
    ASSISTANT_CONTEXT_TYPE_LIMIT,
  )
  const issueScope = and(
    eq(issue.workspaceId, actor.workspaceId),
    isNull(issue.deletedAt),
    isNull(issue.archivedAt),
  )
  const artifactScope = and(
    eq(artifact.workspaceId, actor.workspaceId),
    isNull(artifact.deletedAt),
    sql`${artifact.status} <> 'archived'`,
  )

  if (query.length === 0) {
    const [projects, issues, artifacts, initiatives] = await Promise.all([
      db
        .select({ id: project.id, name: project.name })
        .from(project)
        .where(
          and(
            eq(project.workspaceId, actor.workspaceId),
            isNull(project.deletedAt),
          ),
        )
        .orderBy(desc(project.updatedAt), sql`${project}.rowid desc`)
        .limit(size),
      db
        .select({ id: issue.id, key: issue.key, title: issue.title })
        .from(issue)
        .where(issueScope)
        .orderBy(desc(issue.updatedAt), sql`${issue}.rowid desc`)
        .limit(size),
      db
        .select({ id: artifact.id, title: artifact.title })
        .from(artifact)
        .where(artifactScope)
        .orderBy(desc(artifact.updatedAt), sql`${artifact}.rowid desc`)
        .limit(size),
      db
        .select({ id: initiative.id, name: initiative.name })
        .from(initiative)
        .where(eq(initiative.workspaceId, actor.workspaceId))
        .orderBy(desc(initiative.updatedAt), sql`${initiative}.rowid desc`)
        .limit(size),
    ])
    return [
      ...projects.map((row) => hit("project", row.id, row.name)),
      ...issues.map((row) => hit("issue", row.id, issueLabel(row))),
      ...artifacts.map((row) => hit("artifact", row.id, row.title)),
      ...initiatives.map((row) => hit("initiative", row.id, row.name)),
    ]
  }

  // Key-like shapes name a key: `DJA-12`, `dja 12` and `dja12` the exact
  // key, a bare `12` the issue number in any team. A key prefix (`DJA-1`
  // for `DJA-12`) also counts as a key match, but only once the query has a
  // digit or a dash: a bare team prefix (`dj`) would make every issue a key
  // match and push the title matches out.
  const folded = foldSearchText(query)
  // Only combining marks: nothing left to match (`**` would match all).
  if (folded.length === 0) return []
  const keyQuery = parseKeyQuery(query)
  const exactKey =
    keyQuery?.prefix != null ? `${keyQuery.prefix}-${keyQuery.number}` : null
  // The issue's old keys (DJA-639): a moved issue answers its exact alias,
  // scoped to the actor's workspace, with the current key in the hit.
  const exactAlias =
    exactKey !== null
      ? sql<boolean>`exists (
          select 1 from ${issueKeyAlias} as a
          where a.workspaceId = ${actor.workspaceId}
            and a.issueId = ${issue.id}
            and a.key = ${exactKey}
        )`
      : null
  const keyConditions: SQL[] = []
  if (/[\d-]/.test(query)) {
    keyConditions.push(
      sql`${issue.key} like ${`${escapeLike(query)}%`} escape '\\'`,
    )
  }
  if (exactKey !== null) {
    keyConditions.push(eq(issue.key, exactKey))
    if (exactAlias !== null) keyConditions.push(exactAlias as SQL)
  }
  if (keyQuery !== null && keyQuery.prefix === null) {
    keyConditions.push(eq(issue.number, keyQuery.number))
  }
  const keyMatch =
    keyConditions.length > 0 ? (or(...keyConditions) as SQL) : sql`0`
  // No term when the query is not key-like: a bare `1` in ORDER BY is not
  // a constant but the first result column (the random id). The issue that
  // carries the exact key today ranks ahead of the issue that keeps it only
  // as an alias (DJA-639), whatever their `updatedAt`.
  const exactRank: SQL[] =
    exactKey !== null
      ? [
          sql`case when ${issue.key} = ${exactKey} then 0 when ${exactAlias ?? sql`0`} then 1 else 2 end`,
        ]
      : keyQuery !== null
        ? [
            sql`case when ${issue.number} = ${keyQuery.number} then 0 else 1 end`,
          ]
        : []

  const [projects, issues, artifacts, initiatives] = await Promise.all([
    db
      .select({ id: project.id, name: project.name })
      .from(project)
      .where(
        and(
          and(
            eq(project.workspaceId, actor.workspaceId),
            isNull(project.deletedAt),
          ),
          containsPattern(project.name, folded),
        ),
      )
      .orderBy(
        prefixFirst(project.name, folded),
        desc(project.updatedAt),
        sql`${project}.rowid desc`,
      )
      .limit(size),
    db
      .select({
        id: issue.id,
        key: issue.key,
        keyMatch: sql<number>`case when ${keyMatch} then 1 else 0 end`,
        title: issue.title,
      })
      .from(issue)
      .where(
        and(issueScope, or(keyMatch, containsPattern(issue.title, folded))),
      )
      .orderBy(
        sql`case when ${keyMatch} then 0 else 1 end`,
        ...exactRank,
        prefixFirst(issue.title, folded),
        desc(issue.updatedAt),
        sql`${issue}.rowid desc`,
      )
      .limit(size),
    db
      .select({ id: artifact.id, title: artifact.title })
      .from(artifact)
      .where(and(artifactScope, containsPattern(artifact.title, folded)))
      .orderBy(
        prefixFirst(artifact.title, folded),
        desc(artifact.updatedAt),
        sql`${artifact}.rowid desc`,
      )
      .limit(size),
    db
      .select({ id: initiative.id, name: initiative.name })
      .from(initiative)
      .where(
        and(
          eq(initiative.workspaceId, actor.workspaceId),
          containsPattern(initiative.name, folded),
        ),
      )
      .orderBy(
        prefixFirst(initiative.name, folded),
        desc(initiative.updatedAt),
        sql`${initiative}.rowid desc`,
      )
      .limit(size),
  ])
  const keyIssues = issues.filter((row) => Number(row.keyMatch) === 1)
  const titleIssues = issues.filter((row) => Number(row.keyMatch) !== 1)
  return [
    ...keyIssues.map((row) => hit("issue", row.id, issueLabel(row))),
    ...projects.map((row) => hit("project", row.id, row.name)),
    ...titleIssues.map((row) => hit("issue", row.id, issueLabel(row))),
    ...artifacts.map((row) => hit("artifact", row.id, row.title)),
    ...initiatives.map((row) => hit("initiative", row.id, row.name)),
  ]
}

/**
 * The label of one context (`type` + `id`) in the actor's workspace, for a
 * context that is not among the picker's current hits (picked from the
 * route, a deep link or a past run). `null` when the row does not exist, is
 * in another workspace, or is trashed/archived the way the search drops it.
 */
export async function resolveAssistantContext(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { id: string; type: AssistantContextType },
): Promise<AssistantContextHit | null> {
  const { id, type } = input
  if (type === "project") {
    const [row] = await db
      .select({ name: project.name })
      .from(project)
      .where(
        and(
          eq(project.id, id),
          and(
            eq(project.workspaceId, actor.workspaceId),
            isNull(project.deletedAt),
          ),
        ),
      )
      .limit(1)
    return row ? hit("project", id, row.name) : null
  }
  if (type === "issue") {
    const [row] = await db
      .select({ key: issue.key, title: issue.title })
      .from(issue)
      .where(
        and(
          eq(issue.id, id),
          eq(issue.workspaceId, actor.workspaceId),
          // Archived rows still resolve (a past run about one keeps its
          // label); trashed rows do not.
          isNull(issue.deletedAt),
        ),
      )
      .limit(1)
    return row ? hit("issue", id, issueLabel(row)) : null
  }
  if (type === "artifact") {
    const [row] = await db
      .select({ title: artifact.title })
      .from(artifact)
      .where(
        and(
          eq(artifact.id, id),
          eq(artifact.workspaceId, actor.workspaceId),
          isNull(artifact.deletedAt),
        ),
      )
      .limit(1)
    return row ? hit("artifact", id, row.title) : null
  }
  const [row] = await db
    .select({ name: initiative.name })
    .from(initiative)
    .where(
      and(eq(initiative.id, id), eq(initiative.workspaceId, actor.workspaceId)),
    )
    .limit(1)
  return row ? hit("initiative", id, row.name) : null
}
