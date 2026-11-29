/**
 * Applies `drizzle/*.sql` to a libSQL database, in the order recorded by
 * `drizzle/meta/_journal.json` (the same files D1 uses).
 *
 *   bun run db:migrate:libsql
 *   bun run db:migrate:libsql -- --baseline
 *
 * Reads `DATABASE_URL` and, when set, `DATABASE_AUTH_TOKEN`. Neither value
 * is printed. A second run applies nothing.
 *
 * Each file is one `batch` (one transaction): a failing statement rolls the
 * file back and leaves it out of `__migrations`.
 *
 * `--baseline` does not read the `.sql` files. It records journal tags through the schema baseline head
 * when the imported schema already has that head's sentinel and
 * `__migrations` is empty.
 */
import { readFileSync, realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Client, createClient, type InStatement } from "@libsql/client"
import { ensurePrivateSqliteFile } from "./lib/private-sqlite"
import { redactSecrets } from "./lib/redact"

const BREAKPOINT = "--> statement-breakpoint"
const CONTROL_TABLE = `CREATE TABLE IF NOT EXISTS __migrations (
  name text PRIMARY KEY,
  applied_at text
)`
// Baseline through the project lifecycle migration; update head and sentinel together.
const JOURNAL_SENTINEL = "project_workspace_deleted_idx"
const BASELINE_HEAD = "0041_project_lifecycle"

export type MigrateCounts = {
  applied: number
  skipped: number
}

export type BaselineCounts = {
  baselined: number
}

export type MigrateMode = "apply" | "baseline"

export type MigrateEnv = {
  DATABASE_URL?: string
  DATABASE_AUTH_TOKEN?: string
  [key: string]: string | undefined
}

type JournalEntry = {
  idx: number
  tag: string
}

export function defaultMigrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle")
}

export function formatCounts(counts: MigrateCounts): string {
  return `applied=${counts.applied} skipped=${counts.skipped}`
}

export function formatBaseline(counts: BaselineCounts): string {
  return `baselined=${counts.baselined}`
}

/** `apply` when argv has no flag. `--baseline` is the only accepted flag. */
export function parseMigrateArgs(argv: readonly string[]): MigrateMode {
  const args = argv.slice(2)
  if (args.length === 0) return "apply"
  if (args.length === 1 && args[0] === "--baseline") return "baseline"
  throw new Error("unknown argument")
}

export { redactSecrets }

export function requireDatabaseUrl(env: MigrateEnv): string {
  const url = env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL is required")
  return url
}

/** Journal tags in `idx` order. Filenames are not the source of order. */
export function migrationTags(migrationsDir: string): string[] {
  const journalPath = join(migrationsDir, "meta", "_journal.json")
  const parsed: unknown = JSON.parse(readFileSync(journalPath, "utf8"))
  return journalEntries(parsed)
    .sort((a, b) => a.idx - b.idx)
    .map((entry) => {
      if (!/^[0-9A-Za-z_-]+$/.test(entry.tag)) {
        throw new Error("invalid migration name")
      }
      return entry.tag
    })
}

/** One drizzle file: breakpoints split statements; full-line `--` comments drop. */
export function migrationStatements(sql: string): string[] {
  return sql
    .split(BREAKPOINT)
    .map((part) =>
      part
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n")
        .trim()
        .replace(/;$/, ""),
    )
    .filter((statement) => statement.length > 0)
}

export async function applyMigrations(
  client: Client,
  migrationsDir: string,
): Promise<MigrateCounts> {
  await client.execute(CONTROL_TABLE)
  const tags = migrationTags(migrationsDir)
  const existing = await client.execute("SELECT name FROM __migrations")
  const appliedNames = new Set<string>()
  for (const row of existing.rows) {
    const name = row.name
    if (typeof name !== "string") {
      throw new Error("__migrations.name is not text")
    }
    appliedNames.add(name)
  }

  let applied = 0
  let skipped = 0
  for (const tag of tags) {
    if (appliedNames.has(tag)) {
      skipped += 1
      continue
    }
    const sql = readFileSync(join(migrationsDir, `${tag}.sql`), "utf8")
    const statements: InStatement[] = [
      ...migrationStatements(sql),
      {
        sql: "INSERT INTO __migrations (name, applied_at) VALUES (?, ?)",
        args: [tag, new Date().toISOString()],
      },
    ]
    await client.batch(statements, "write")
    applied += 1
  }
  return { applied, skipped }
}

function openClient(env: MigrateEnv): Client {
  const url = requireDatabaseUrl(env)
  ensurePrivateSqliteFile(url)
  const authToken = env.DATABASE_AUTH_TOKEN?.trim()
  return createClient({
    url,
    ...(authToken ? { authToken } : {}),
  })
}

export async function migrateLibsql(
  env: MigrateEnv,
  migrationsDir: string = defaultMigrationsDir(),
): Promise<MigrateCounts> {
  const client = openClient(env)
  try {
    return await applyMigrations(client, migrationsDir)
  } finally {
    client.close()
  }
}

/**
 * Records tags through BASELINE_HEAD without reading `.sql`. Refuses when
 * `__migrations` already has a row, or when the final journal sentinel object
 * is missing.
 */
export async function baselineMigrations(
  client: Client,
  migrationsDir: string,
): Promise<BaselineCounts> {
  const tags = migrationTags(migrationsDir)
  if (!(await schemaHasJournalSentinel(client))) {
    throw new Error("schema is missing the journal sentinel")
  }
  const headIndex = tags.indexOf(BASELINE_HEAD)
  if (headIndex < 0) throw new Error("baseline head is missing from journal")
  const baselineTags = tags.slice(0, headIndex + 1)
  await client.execute(CONTROL_TABLE)
  const existing = await client.execute(
    "SELECT COUNT(*) AS n FROM __migrations",
  )
  if (asCount(existing.rows[0]?.n) !== 0) {
    throw new Error("__migrations is not empty")
  }
  const now = new Date().toISOString()
  const statements: InStatement[] = baselineTags.map((tag) => ({
    sql: "INSERT INTO __migrations (name, applied_at) VALUES (?, ?)",
    args: [tag, now],
  }))
  await client.batch(statements, "write")
  return { baselined: baselineTags.length }
}

export async function baselineLibsql(
  env: MigrateEnv,
  migrationsDir: string = defaultMigrationsDir(),
): Promise<BaselineCounts> {
  const client = openClient(env)
  try {
    return await baselineMigrations(client, migrationsDir)
  } finally {
    client.close()
  }
}

async function schemaHasJournalSentinel(client: Client): Promise<boolean> {
  const object = await client.execute(
    "SELECT name FROM sqlite_master WHERE name = ?",
    [JOURNAL_SENTINEL],
  )
  return object.rows.length > 0
}

function asCount(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  throw new Error("__migrations count is not a number")
}

function journalEntries(value: unknown): JournalEntry[] {
  if (typeof value !== "object" || value === null || !("entries" in value)) {
    throw new Error("invalid migration journal")
  }
  const { entries } = value
  if (!Array.isArray(entries)) throw new Error("invalid migration journal")
  return entries.map((entry) => {
    if (!isJournalEntry(entry)) throw new Error("invalid migration journal")
    return entry
  })
}

function isJournalEntry(entry: unknown): entry is JournalEntry {
  if (typeof entry !== "object" || entry === null) return false
  if (!("idx" in entry) || !("tag" in entry)) return false
  return typeof entry.idx === "number" && typeof entry.tag === "string"
}

function isCliEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isCliEntry()) {
  cliLine(process.argv, process.env)
    .then((line) => {
      console.log(line)
    })
    .catch((error: unknown) => {
      const message =
        error instanceof Error && error.message.length > 0
          ? error.message
          : "migration failed"
      console.error(redactSecrets(message, process.env))
      process.exitCode = 1
    })
}

async function cliLine(
  argv: readonly string[],
  env: MigrateEnv,
): Promise<string> {
  const mode = parseMigrateArgs(argv)
  if (mode === "baseline") {
    return formatBaseline(await baselineLibsql(env))
  }
  return formatCounts(await migrateLibsql(env))
}
