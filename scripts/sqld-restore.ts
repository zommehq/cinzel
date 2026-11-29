import { type ChildProcess, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  accessSync,
  chmodSync,
  constants,
  createReadStream,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createGunzip } from "node:zlib"
import { type Client, createClient } from "@libsql/client"
import { ensurePrivateSqliteFile } from "./lib/private-sqlite"
import { redactSecrets } from "./lib/redact"
import { defaultMigrationsDir, migrationTags } from "./migrate-libsql"

const USAGE =
  "usage: bun scripts/sqld-restore.ts <dump> (--url <libsql url> | --check) [--batch-bytes <n>]"
const TEMP_DIR_MODE = 0o700
export const DEFAULT_BATCH_BYTES = 4 * 1024 * 1024

/**
 * Bounding row count of a page (cheap rows) and of the sizing slice: the
 * page is planned from a bounded size expression before the fetch, so the
 * fetched representation is small by construction. The size expression
 * counts representation bytes only, not the JSON envelope of each cell
 * (three projected columns per source column), so the row cap keeps a page
 * of many small cells under sqld's response limit as well.
 */
const SIZE_PROBE_LIMIT = 10_000
const PAGE_ROW_CAP = 2_000

/**
 * Cap on the representation bytes (hex doubles BLOB/TEXT size) of a single
 * page. The page is planned from the bounded size expression before the
 * fetch, so the process memory stays bounded by this cap plus the open
 * batch, never by the table's size. The verification reads the target with
 * the same pages, so the cap must also stay under sqld's response limit
 * (`--max-response-size`, 10 MB by default): a 16 MiB page failed with
 * RESPONSE_TOO_LARGE on attachment_chunk.
 */
const PAGE_REPR_CAP = 4 * 1024 * 1024

type RestoreMode = "restore" | "check"

interface RestoreArgs {
  batchBytes: number
  dumpPath: string
  mode: RestoreMode
  url?: string
}

interface TableCount {
  name: string
  rows: number
}

interface DatabaseSummary {
  byTable: TableCount[]
  integrity: string
  migration: string | null
  tables: number
  totalRows: number
}

class UsageError extends Error {}

function parseRestoreArgs(argv: readonly string[]): RestoreArgs {
  const args = argv.slice(2)
  const dumps: string[] = []
  let check = false
  let url: string | undefined
  let batchBytes: number | undefined

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === "--check") {
      if (check) throw new UsageError("duplicate mode")
      check = true
      continue
    }
    if (arg === "--url") {
      if (url !== undefined) throw new UsageError("duplicate --url")
      const value = args[index + 1]
      if (!value || value.startsWith("--")) {
        throw new UsageError("missing --url value")
      }
      url = value
      index += 1
      continue
    }
    if (arg === "--batch-bytes") {
      if (batchBytes !== undefined) {
        throw new UsageError("duplicate --batch-bytes")
      }
      const value = args[index + 1]
      if (
        !value ||
        value.startsWith("--") ||
        !/^\d+$/u.test(value) ||
        Number(value) <= 0
      ) {
        throw new UsageError("invalid --batch-bytes value")
      }
      batchBytes = Number(value)
      index += 1
      continue
    }
    if (arg.startsWith("--")) throw new UsageError("unknown option")
    dumps.push(arg)
  }

  if (dumps.length !== 1 || (check && url !== undefined)) {
    throw new UsageError("invalid arguments")
  }
  if (!check && url === undefined) throw new UsageError("missing mode")
  if (url !== undefined && !/^(file|https?|libsql):/iu.test(url)) {
    throw new UsageError("unsupported database URL")
  }

  const dumpPath = dumps[0]
  if (!dumpPath || !existsSync(dumpPath) || !statSync(dumpPath).isFile()) {
    throw new UsageError("dump file does not exist")
  }

  return {
    batchBytes: batchBytes ?? DEFAULT_BATCH_BYTES,
    dumpPath,
    mode: check ? "check" : "restore",
    ...(url ? { url } : {}),
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * The staging loader binary: `SQLITE3_BIN` when set (a set-but-missing path
 * is a failure, no PATH fallback), otherwise `sqlite3` on the PATH.
 */
export function resolveSqlite3Binary(
  env: Record<string, string | undefined>,
): string | null {
  const explicit = env.SQLITE3_BIN?.trim()
  if (explicit) return isExecutableFile(explicit) ? explicit : null
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "sqlite3")
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

// A sqld / `sqlite3 .dump` dump ends with a line that is exactly `COMMIT;`.
// The check is a streaming scan of the last non-empty line so the ~235 MiB
// dump text never enters the process memory. `sqlite3` itself does not fail
// on a truncated final statement, so this pre-check is the truncation
// guard: a dump that ends earlier never reaches the loader.
async function lastNonEmptyLine(path: string): Promise<string | null> {
  const input = createReadStream(path)
  const stream = path.endsWith(".gz") ? input.pipe(createGunzip()) : input
  const decoder = new TextDecoder()
  let buffer = ""
  let last: string | null = null
  const commit = (line: string): void => {
    const stripped = line.replace(/\r$/u, "")
    if (stripped.trim().length > 0) last = stripped
  }
  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true })
      const parts = buffer.split("\n")
      buffer = parts.pop() ?? ""
      for (const line of parts) commit(line)
    }
    buffer += decoder.decode()
    commit(buffer)
  } finally {
    input.destroy()
  }
  return last
}

async function assertDumpComplete(path: string): Promise<void> {
  const last = await lastNonEmptyLine(path)
  if (last === null || !/^COMMIT;\s*$/iu.test(last)) {
    throw new Error("dump is truncated: missing final COMMIT;")
  }
}

/**
 * The sqlite3 CLI echoes the offending SQL (with the dump's values) into
 * the stderr of a parse/runtime error, and the header itself may carry a
 * value as its message — quoted (possibly spanning the newline) or bare.
 * Only the error class and the line number survive, deduped, in order: no
 * category, no quoted token, no pointer line, no SQL fragment, no dump
 * value.
 */
export function sanitizeDiagnostics(raw: string): string {
  const kept: string[] = []
  for (const line of raw.split(/\r?\n/u)) {
    const match = /^\s*(Parse|Runtime) (error|warning) near line (\d+)/u.exec(
      line,
    )
    if (match === null) continue
    kept.push(`${match[1]} ${match[2]} near line ${match[3]}`)
  }
  return [...new Set(kept)].join(" ")
}

/**
 * Pipes the dump text (plain or gunzipped) into `sqlite3 -bail` over stdin —
 * no shell, and the dump never travels through argv. A non-zero exit is a
 * failure carrying the sanitized stderr (no dump content). The staging file
 * is a fresh private 0600 file the CLI fills.
 */
function loadStagingDatabase(
  dumpPath: string,
  stagingPath: string,
  env: NodeJS.ProcessEnv,
  runtime: RestoreRuntime,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const binary = resolveSqlite3Binary(env)
    if (binary === null) {
      reject(
        new Error(
          "sqlite3 binary not found: install sqlite3 or set SQLITE3_BIN",
        ),
      )
      return
    }
    const child = spawn(binary, ["-bail", stagingPath], {
      stdio: ["pipe", "ignore", "pipe"],
    })
    runtime.child = child
    const input = createReadStream(dumpPath)
    const stream = dumpPath.endsWith(".gz") ? input.pipe(createGunzip()) : input
    let stderr = ""
    let settled = false
    const cleanup = (): void => {
      input.destroy()
      stream.destroy()
    }
    const fail = (error: Error): void => {
      if (!settled) {
        settled = true
        cleanup()
        reject(error)
      }
    }
    // The child bails early and closes stdin on the first SQL error; the
    // resulting EPIPE is not the failure — the exit code and stderr are.
    child.stdin?.on("error", () => undefined)
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8192)
    })
    stream.on("error", (error: Error) =>
      fail(new Error(`dump read failed: ${errorMessage(error)}`)),
    )
    child.on("error", (error: Error) =>
      fail(new Error(`sqlite3 spawn failed: ${errorMessage(error)}`)),
    )
    child.on("close", (code) => {
      if (code === 0) {
        if (!settled) {
          settled = true
          cleanup()
          resolve()
        }
        return
      }
      fail(
        new Error(
          `sqlite3 staging load failed (exit ${code}): ${
            sanitizeDiagnostics(stderr) || "no safe diagnostic available"
          }`,
        ),
      )
    })
    stream.pipe(child.stdin as NodeJS.WritableStream)
  })
}

function openClient(url: string, env: NodeJS.ProcessEnv): Client {
  ensurePrivateSqliteFile(url)
  const authToken = env.DATABASE_AUTH_TOKEN?.trim()
  return createClient({ url, ...(authToken ? { authToken } : {}) })
}

async function tableNames(client: Client): Promise<string[]> {
  const result = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  )
  return result.rows
    .map((row) => row.name)
    .filter((name): name is string => typeof name === "string")
    .filter((name) => !name.startsWith("sqlite_"))
    .sort()
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

function countValue(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value
  }
  if (
    typeof value === "bigint" &&
    value >= 0n &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(value)
  }
  throw new Error("table row count is invalid")
}

function resultText(rows: readonly Record<string, unknown>[]): string {
  const values = rows.map((row) => Object.values(row)[0])
  return values.length > 0 ? values.map(String).join(", ") : "unknown"
}

async function summarizeDatabase(client: Client): Promise<DatabaseSummary> {
  const integrityResult = await client.execute("PRAGMA integrity_check")
  const integrity = resultText(integrityResult.rows)
  const names = await tableNames(client)
  const byTable: TableCount[] = []

  for (const name of names) {
    const result = await client.execute(
      `SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`,
    )
    byTable.push({ name, rows: countValue(result.rows[0]?.count) })
  }

  let migration: string | null = null
  if (names.includes("__migrations")) {
    const result = await client.execute(
      "SELECT name FROM __migrations ORDER BY name DESC LIMIT 1",
    )
    const value = result.rows[0]?.name
    migration = typeof value === "string" ? value : null
  }

  return {
    byTable,
    integrity,
    migration,
    tables: names.length,
    totalRows: byTable.reduce((total, item) => total + item.rows, 0),
  }
}

function formatRestoreResult(summary: DatabaseSummary): string {
  return `restore ok: ${summary.tables} tables, ${summary.totalRows} rows`
}

function formatCheckResult(summary: DatabaseSummary): {
  ok: boolean
  output: string
} {
  const lastRepoTag = migrationTags(defaultMigrationsDir()).at(-1)
  let migrationLine: string
  let migrationOk = false
  if (summary.migration === null || lastRepoTag === undefined) {
    migrationLine = "migrations: missing"
  } else {
    migrationOk = summary.migration === lastRepoTag
    migrationLine = `migrations: ${summary.migration} (repo: ${lastRepoTag}) ${migrationOk ? "ok" : "mismatch"}`
  }

  const lines = [
    `integrity: ${summary.integrity}`,
    migrationLine,
    `tables: ${summary.tables}, rows: ${summary.totalRows}`,
    ...summary.byTable.map(({ name, rows }) => `  ${name} ${rows}`),
  ]
  const ok = summary.integrity === "ok" && migrationOk
  lines.push(ok ? "restore-test ok" : "restore-test failed")
  return { ok, output: lines.join("\n") }
}

// The staging database is a private file inside a 0700 temp directory that
// the native sqlite3 CLI loads from the dump text over stdin. The directory
// (and the staging file inside it) is removed afterwards, on success, on
// failure and when SIGINT/SIGTERM arrive.

interface RestoreRuntime {
  child: ChildProcess | null
  stagingRoot: string | null
}

/**
 * SIGINT/SIGTERM: stop the staging child by the PID the script holds, wait
 * for it to exit (5 s ceiling, then finish anyway), remove the staging
// directory and exit with the conventional 130/143. SIGKILL cannot be
 * caught; no guarantee is claimed for it.
 */
function installSignalHandlers(runtime: RestoreRuntime): void {
  const handle = (code: number): void => {
    const finish = (): void => {
      if (runtime.stagingRoot !== null) {
        try {
          rmSync(runtime.stagingRoot, { recursive: true, force: true })
        } catch {
          // best effort: the staging file is private and short-lived
        }
      }
      process.exit(code)
    }
    const child = runtime.child
    if (
      child !== null &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const timer = setTimeout(finish, 5_000)
      timer.unref?.()
      let settled = false
      const onExit = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        finish()
      }
      child.once("close", onExit)
      try {
        child.kill("SIGTERM")
      } catch {
        onExit()
      }
      return
    }
    finish()
  }
  process.on("SIGINT", () => handle(130))
  process.on("SIGTERM", () => handle(143))
}

async function withStaging<T>(
  dumpPath: string,
  env: NodeJS.ProcessEnv,
  runtime: RestoreRuntime,
  callback: (client: Client) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-sqld-restore-"))
  chmodSync(directory, TEMP_DIR_MODE)
  runtime.stagingRoot = directory
  const stagingPath = join(directory, "staging.db")
  try {
    ensurePrivateSqliteFile(`file:${stagingPath}`)
    await loadStagingDatabase(dumpPath, stagingPath, env, runtime)
    const client = createClient({ url: `file:${stagingPath}` })
    try {
      return await callback(client)
    } finally {
      client.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Driver errors (LibsqlError and the like) can quote the failing SQL or a
// value from the dump in their message (a CHECK constraint quotes its
// expression), so only their code is published. The script's own errors
// carry no code and keep their message.
function describeError(error: unknown): string {
  const code =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown }).code
      : undefined
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) return code
  return errorMessage(error)
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "unknown error"
}

function safeError(
  error: unknown,
  env: NodeJS.ProcessEnv,
  url?: string,
): string {
  const extra = url ? [url] : []
  const authToken = env.DATABASE_AUTH_TOKEN?.trim()
  if (authToken) extra.push(authToken)
  return redactSecrets(describeError(error), env, extra)
}

// ---------------------------------------------------------------------------
// Copy stage
//
// The restore does not parse the dump's SQL. The dump text is piped over
// stdin into `sqlite3 -bail` (SQLITE3_BIN, or sqlite3 on the PATH), which
// loads a private staging file database — the native path is the fast one:
// ~2 s for the 235 MiB production dump, versus ~266 s for a libSQL
// executeMultiple of the same text. The staging database's `sqlite_master`
// is the source of the target's DDL, and its rows are copied table by table,
// in content-byte-limited batches, so the process memory is bounded by the
// largest batch plus a page (itself capped at PAGE_REPR_CAP of
// representations), never the whole dump.
//
// TEXT/BLOB and INTEGER never pass through a JavaScript value: they are
// read through a SQL projection of the storage class (`typeof`) and the
// exact representation (hex for TEXT/BLOB, the exact 64-bit decimal for
// INTEGER). REAL is the one value the driver must read as a number —
// SQLite's CAST-to-TEXT of a REAL rounds it to 15 digits — so the
// projection reads it raw (the driver decodes the stored 8 bytes to the
// exact double) and `realCell` re-emits JS's shortest round-trip literal
// plus the 8 IEEE-754 bits, which the content digest hashes. The target
// literal is generated from that: TEXT as `CAST(X'hex' AS TEXT)` (NUL
// bytes survive), BLOB as `X'hex'`, INTEGER as the exact decimal, REAL as
// the shortest round-trip literal (integral values keep the REAL form,
// infinities as 9e999/-9e999), NULL as NULL. The pagination cursors
// (rowid, or the primary key row-value for WITHOUT ROWID tables) are the
// exact decimal text, validated and inlined — a 64-bit rowid never passes
// through `Number`. The final verification re-reads both sides with the
// same projection and compares a running sha256 digest per table.
// ---------------------------------------------------------------------------

/** A libSQL `Client` satisfies this shape; tests may inject a target. */
export interface BatchTarget {
  execute(
    sql: string,
    args?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>
  executeMultiple(sql: string): Promise<unknown>
}

/**
 * One SQLite value as read through the class-preserving projection:
 * `klass` is `typeof(c)`; `repr` is the exact textual form (hex for
 * TEXT/BLOB, the exact 64-bit decimal for INTEGER, the shortest
 * round-trip literal for REAL, null for NULL); `bits` — REAL only — is
 * the 8-byte IEEE-754 representation in hex, the digest's REAL form.
 * TEXT/BLOB and INTEGER never pass through a JavaScript value, so 64-bit
 * integers, NUL bytes, the storage class of integral REALs, the sign of
 * zero and infinities all survive the copy.
 */
export interface Cell {
  bits?: string
  klass: string
  repr: string | null
}

const HEX_RE = /^[0-9a-fA-F]*$/u
const INTEGER_RE = /^-?\d+$/u
// A REAL-form literal always carries a dot or an exponent (a bare decimal
// parses back as INTEGER); it never carries anything else.
const REAL_LITERAL_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u

/**
 * Validates a projected value before it can be inlined into SQL (the
 * pagination cursor literals and the batch row literals). A representation
 * that does not match its storage class is rejected: the cursor values are
 * spliced into the query text, so only exact canonical forms are accepted.
 */
export function makeCell(klass: unknown, repr: unknown): Cell {
  if (klass === "null") {
    if (repr !== null && repr !== undefined) {
      throw new Error(
        "invalid projection: NULL value carries no representation",
      )
    }
    return { klass: "null", repr: null }
  }
  if (typeof klass !== "string" || typeof repr !== "string") {
    throw new Error(
      "invalid projection: expected a storage class and a representation",
    )
  }
  if (klass === "text" || klass === "blob") {
    if (!HEX_RE.test(repr) || repr.length % 2 !== 0) {
      throw new Error(`invalid projection: ${klass} values are even-length hex`)
    }
    return { klass, repr }
  }
  if (klass === "integer") {
    if (!INTEGER_RE.test(repr)) {
      throw new Error("invalid projection: integer values are exact decimals")
    }
    return { klass, repr }
  }
  if (klass === "real") {
    // No normalization here: realCell owns the literal (it computes the
    // bits), makeCell only validates that the projection is a REAL-form
    // literal — a bare decimal would parse back as INTEGER.
    if (repr === null || !REAL_LITERAL_RE.test(repr) || !/[.eE]/u.test(repr)) {
      throw new Error("invalid projection: real values are REAL-form literals")
    }
    return { klass, repr }
  }
  throw new Error(`unsupported storage class in restore copy: ${klass}`)
}

/**
 * The REAL cell from the driver-decoded double: JS's shortest round-trip
 * literal (the parser-safe encoding — SQLite's textual REAL vocabulary is
 * exactly these decimal literals, and no other form is invented) plus the
 * 8-byte IEEE-754 bits the digest hashes. NaN has no SQL literal and is
 * rejected.
 */
export function realCell(value: number): Cell {
  if (Number.isNaN(value)) {
    throw new Error("invalid real projection: NaN has no SQL literal")
  }
  if (Object.is(value, -0)) {
    return { klass: "real", repr: "-0.0", bits: ieee754Bits(value) }
  }
  if (!Number.isFinite(value)) {
    return {
      bits: ieee754Bits(value),
      klass: "real",
      repr: value < 0 ? "-9e999" : "9e999",
    }
  }
  let repr = value.toString()
  if (!/[.eE]/u.test(repr)) repr = `${repr}.0`
  return { klass: "real", repr, bits: ieee754Bits(value) }
}

function ieee754Bits(value: number): string {
  // The standard IEEE-754 display: most significant byte first
  // (3ff0000000000001 for 1.0000000000000002).
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setFloat64(0, value)
  let out = ""
  for (let i = 0; i < 8; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0")
  }
  return out
}

/**
 * Serializes one class-preserving cell as a SQL literal: TEXT as
 * `CAST(X'hex' AS TEXT)` (the bytes, NUL included, are the content), BLOB as
 * `X'hex'`, INTEGER as the exact decimal, REAL as the shortest round-trip
 * literal (SQLite reads it back as the exact same 8 bytes), NULL as NULL.
 */
export function sqlValue(cell: Cell): string {
  if (cell.klass === "null" || cell.repr === null) return "NULL"
  if (cell.klass === "text") return `CAST(X'${cell.repr}' AS TEXT)`
  if (cell.klass === "blob") return `X'${cell.repr}'`
  if (cell.klass === "integer" || cell.klass === "real") return cell.repr
  throw new Error(`unsupported storage class in restore copy: ${cell.klass}`)
}

// The batch limit metric is the content bytes: TEXT/BLOB are the raw value
// bytes (the hex representation is twice that), INTEGER and REAL are their
// 8-byte storage size, NULL is 0.
function cellBytes(cell: Cell): number {
  if (cell.klass === "null" || cell.repr === null) return 0
  if (cell.klass === "text" || cell.klass === "blob") {
    return cell.repr.length / 2
  }
  return 8
}

interface MasterRow {
  name: string
  sql: string | null
  type: string
}

interface CopyBatch {
  bytes: number
  columns: string[]
  /** When set, the batch deletes the existing rows for these column values before the INSERT (delete-then-insert upsert). */
  conflictColumn?: string
  rows: Cell[][]
  table: string
}

interface SchemaPlan {
  indexDdls: string[]
  tableDdls: string[]
  tableOrder: string[]
  triggerDdls: string[]
  viewDdls: string[]
  withSequence: boolean
}

async function readMasterRows(local: Client): Promise<MasterRow[]> {
  const result = await local.execute(
    "SELECT name, type, sql FROM sqlite_master ORDER BY rowid",
  )
  return result.rows.map((row) => ({
    name: String(row.name),
    sql: typeof row.sql === "string" ? row.sql : null,
    type: String(row.type),
  }))
}

async function tableColumns(
  local: BatchTarget,
  name: string,
): Promise<{ name: string; pk: number }[]> {
  const result = await local.execute(
    `PRAGMA table_info(${quoteIdentifier(name)})`,
  )
  return result.rows.map((row) => ({
    name: String(row.name),
    pk: Number(row.pk),
  }))
}

// WITHOUT ROWID tables have no rowid pseudo-column on SQLite versions that
// still report the error; page them by primary key with a row-value
// comparison instead. Newer SQLite versions expose a rowid-like cursor on
// such tables; the probe and the paging queries use the same client, so the
// detected behavior is the one the pagers run.
async function hasRowid(local: BatchTarget, name: string): Promise<boolean> {
  try {
    await local.execute(`SELECT rowid FROM ${quoteIdentifier(name)} LIMIT 1`)
    return true
  } catch (error) {
    if (errorMessage(error).includes("no such column: rowid")) return false
    throw error
  }
}

/**
 * The per-column projection triple, computed in SQL so the storage class
 * and the bytes never pass through a JavaScript value for TEXT/BLOB and
 * INTEGER: `k` is `typeof(c)`, `x` is the exact text/hex representation
 * (for INTEGER, TEXT and BLOB cells and the cursors) and `v` is the raw
 * value for REAL only — the driver decodes the stored 8 bytes to the exact
 * double, where SQLite's CAST-to-TEXT would round it to 15 digits.
 */
function projectionColumns(column: string, index: number): string[] {
  const q = quoteIdentifier(column)
  return [
    `typeof(${q}) AS k${index}`,
    `CASE WHEN ${q} IS NULL THEN NULL ` +
      `WHEN typeof(${q}) = 'real' THEN NULL ` +
      `WHEN typeof(${q}) = 'integer' THEN CAST(${q} AS TEXT) ` +
      `ELSE hex(${q}) END AS x${index}`,
    `CASE WHEN typeof(${q}) = 'real' THEN ${q} ELSE NULL END AS v${index}`,
  ]
}

/**
 * The row's value bytes, bounded in SQL: TEXT/BLOB are exact (2 x the
 * byte length; TEXT is measured as a BLOB because length() counts
 * characters and stops at a NUL, while hex() emits every byte), REAL is bounded by its longest literal (24) and INTEGER by the
 * longest 64-bit decimal (20) — the bounds feed the pre-fetch page sizing.
 */
export function sizeExpression(column: string): string {
  const q = quoteIdentifier(column)
  return (
    `CASE typeof(${q}) ` +
    `WHEN 'text' THEN 2 * length(CAST(${q} AS BLOB)) ` +
    `WHEN 'blob' THEN 2 * length(${q}) ` +
    `WHEN 'real' THEN 24 ` +
    `WHEN 'integer' THEN 20 ` +
    `ELSE 0 END`
  )
}

/**
 * Reads a table's content page by page, without ever materializing a raw
 * value: TEXT/BLOB and INTEGER are projected to their storage class and
 * exact representation (computed in SQL); REAL is the only value read as a
 * number — the driver decodes the stored 8 bytes to the exact double
 * (SQLite's CAST-to-TEXT would round it to 15 digits) — and `realCell`
 * turns it back into the shortest round-trip literal plus the 8 IEEE-754
 * bits.
 *
 * The page is bounded before the fetch: a cheap sizing pass
 * (`SIZE_PROBE_LIMIT` rows, the size expression only) bounds each row's
 * value bytes, `planPages` groups the slice so a page stays at or under
 * `PAGE_REPR_CAP` of representation bytes and `PAGE_ROW_CAP` rows, and the
 * fetch selects only the group's rowid/primary-key range. A row whose size
 * alone exceeds the cap is fetched in a page by itself. The process
 * memory is bounded by the cap plus the open batch, never by the table's
 * size. The cursors (the exact decimal rowid, or the primary-key
 * row-value with class-correct literals for WITHOUT ROWID tables) are
 * validated and inlined — a 64-bit rowid or a large primary key never
 * passes through `Number`.
 */
async function* tableContentPages(
  local: BatchTarget,
  name: string,
  columns: readonly { name: string; pk: number }[],
): AsyncGenerator<{ columns: string[]; cells: Cell[][] }> {
  const columnNames = columns.map((column) => column.name)
  const quoted = quoteIdentifier(name)
  const pks = columns
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
  const pkIndexes = pks.map((pk) => columnNames.indexOf(pk.name))
  const pkQuoted = pks.map((pk) => quoteIdentifier(pk.name))
  const useRowid = await hasRowid(local, name)
  if (!useRowid && pks.length === 0) {
    throw new Error(
      `restore copy: table ${name} has no rowid and no primary key`,
    )
  }
  const ordered = useRowid
    ? "ORDER BY rowid"
    : `ORDER BY ${pkQuoted.join(", ")}`
  const sizeExpr = `(${columns
    .map((column) => sizeExpression(column.name))
    .join(" + ")}) AS cinzel_size`
  const sizingColumns = useRowid
    ? ["CAST(rowid AS TEXT) AS cinzel_rowid"]
    : pkIndexes.flatMap((_, i) =>
        projectionColumns(columnNames[pkIndexes[i]], 900 + i),
      )
  const fetchColumns = columnNames.flatMap((column, index) =>
    projectionColumns(column, index),
  )
  const toCells = (rows: Record<string, unknown>[]): Cell[][] =>
    rows.map((row) =>
      columnNames.map((_, index) =>
        cellFromProjection(
          row[`k${index}`],
          row[`x${index}`],
          row[`v${index}`],
        ),
      ),
    )
  const sizesOf = (rows: Record<string, unknown>[]): number[] =>
    rows.map((row) => countValue(row.cinzel_size))

  if (useRowid) {
    // Rowid tables: the cursor is the exact decimal text of the previous
    // slice's last rowid; each group's fetch is the rowid range
    // (previous bound, group's last rowid], which is the group itself
    // (the walk visits every row in order).
    let cursor: string | null = null
    for (;;) {
      const sized = await local.execute(
        `SELECT ${sizingColumns.join(", ")}, ${sizeExpr} FROM ${quoted}${
          cursor === null ? "" : ` WHERE rowid > ${cursor}`
        } ${ordered} LIMIT ${SIZE_PROBE_LIMIT}`,
      )
      if (sized.rows.length === 0) return
      const rowids = sized.rows.map((row) => rowValueText(row.cinzel_rowid))
      for (const group of planPages(
        sizesOf(sized.rows),
        PAGE_REPR_CAP,
        PAGE_ROW_CAP,
      )) {
        const lower = group.start === 0 ? cursor : rowids[group.start - 1]
        const where =
          lower === null
            ? ` WHERE rowid <= ${rowids[group.end - 1]}`
            : ` WHERE rowid > ${lower} AND rowid <= ${rowids[group.end - 1]}`
        const page = await local.execute(
          `SELECT ${fetchColumns.join(", ")} FROM ${quoted}${where} ${ordered}`,
        )
        yield { columns: columnNames, cells: toCells(page.rows) }
      }
      if (sized.rows.length < SIZE_PROBE_LIMIT) return
      cursor = rowids[sized.rows.length - 1]
    }
  }

  const pkCellsOfRow = (row: Record<string, unknown>): Cell[] =>
    pkIndexes.map((_, i) =>
      cellFromProjection(
        row[`k${900 + i}`],
        row[`x${900 + i}`],
        row[`v${900 + i}`],
      ),
    )
  const pkLiteral = (cells: Cell[]): string =>
    `(${cells.map((cell) => sqlValue(cell)).join(", ")})`

  // WITHOUT ROWID tables: the cursor is the previous slice's last primary
  // key row-value, rendered with its storage class; each group's fetch is
  // the row-value range (previous bound, group's last primary key].
  let previous: Cell[] | null = null
  for (;;) {
    const whereCursor =
      previous === null
        ? ""
        : ` WHERE (${pkQuoted.join(", ")}) > ${pkLiteral(previous)}`
    const sized = await local.execute(
      `SELECT ${sizingColumns.join(", ")}, ${sizeExpr} FROM ${quoted}${whereCursor} ${ordered} LIMIT ${SIZE_PROBE_LIMIT}`,
    )
    if (sized.rows.length === 0) return
    for (const group of planPages(
      sizesOf(sized.rows),
      PAGE_REPR_CAP,
      PAGE_ROW_CAP,
    )) {
      const lower =
        group.start === 0 ? previous : pkCellsOfRow(sized.rows[group.start - 1])
      const upper = pkCellsOfRow(sized.rows[group.end - 1])
      const conditions = [`(${pkQuoted.join(", ")}) <= ${pkLiteral(upper)}`]
      if (lower !== null) {
        conditions.unshift(`(${pkQuoted.join(", ")}) > ${pkLiteral(lower)}`)
      }
      const where = ` WHERE ${conditions.join(" AND ")}`
      const page = await local.execute(
        `SELECT ${fetchColumns.join(", ")} FROM ${quoted}${where} ${ordered}`,
      )
      yield { columns: columnNames, cells: toCells(page.rows) }
    }
    if (sized.rows.length < SIZE_PROBE_LIMIT) return
    previous = pkCellsOfRow(sized.rows[sized.rows.length - 1])
  }
}

// Builds the cell from the projection triple: REAL cells come from the
// raw driver value (exact 8 bytes) via `realCell`; the other classes come
// from the validated exact representation via `makeCell`.
function cellFromProjection(klass: unknown, x: unknown, v: unknown): Cell {
  if (klass === "real") {
    if (typeof v !== "number") {
      throw new Error("invalid projection: real values are decoded numbers")
    }
    return realCell(v)
  }
  return makeCell(klass, x)
}

function rowValueText(value: unknown): string {
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    throw new Error("restore copy: cannot page table by rowid")
  }
  return value
}

// The DDLs of the staging database, in creation order (rowid order of
// `sqlite_master`): tables first, then the indexes, views and triggers are
// applied after the rows. `sqlite_sequence` has no DDL of its own here — an
// AUTOINCREMENT table creates it automatically — so only its rows are
// copied, after the data tables.
function extractSchema(master: readonly MasterRow[]): SchemaPlan {
  const plan: SchemaPlan = {
    indexDdls: [],
    tableDdls: [],
    tableOrder: [],
    triggerDdls: [],
    viewDdls: [],
    withSequence: false,
  }
  for (const row of master) {
    if (
      row.type !== "table" &&
      row.type !== "index" &&
      row.type !== "view" &&
      row.type !== "trigger"
    ) {
      continue
    }
    if (row.name.startsWith("sqlite_") && row.name !== "sqlite_sequence") {
      continue
    }
    if (row.type === "table") {
      if (row.name === "sqlite_sequence") {
        plan.withSequence = true
        continue
      }
      if (row.sql === null) {
        throw new Error(`restore copy: no stored DDL for table ${row.name}`)
      }
      plan.tableDdls.push(row.sql)
      plan.tableOrder.push(row.name)
    } else if (row.sql === null) {
    } else if (row.type === "index") {
      plan.indexDdls.push(row.sql)
    } else if (row.type === "view") {
      plan.viewDdls.push(row.sql)
    } else {
      plan.triggerDdls.push(row.sql)
    }
  }
  return plan
}

/**
 * Groups a sized slice into pages: every page stays at or under `capBytes`
 * of representation bytes and `rowCap` rows — decided before the fetch —
 * and a row that alone exceeds the cap goes in a page by itself (its
 * neighbors are never merged into it). `start`/`end` are half-open indices
 * into the slice, in order.
 */
export function planPages(
  sizes: readonly number[],
  capBytes: number,
  rowCap: number,
): { end: number; start: number }[] {
  const groups: { end: number; start: number }[] = []
  let start = 0
  let sum = 0
  for (let i = 0; i < sizes.length; i += 1) {
    const size = sizes[i]
    if (i > start && (sum + size > capBytes || i - start + 1 > rowCap)) {
      groups.push({ start, end: i })
      start = i
      sum = 0
    }
    sum += size
    if (size > capBytes) {
      groups.push({ start, end: i + 1 })
      start = i + 1
      sum = 0
    }
  }
  if (start < sizes.length) groups.push({ start, end: sizes.length })
  return groups
}

/**
 * Greedy packing of the tables' rows by content bytes: a batch stays at or
 * under `limitBytes`, never mixes tables, and a row bigger than the limit
 * goes alone in its batch. Order is preserved.
 */
export function packBatches(
  tables: readonly { name: string; columns: string[]; rows: Cell[][] }[],
  limitBytes: number,
): CopyBatch[] {
  const batches: CopyBatch[] = []
  let current: CopyBatch | undefined

  const close = (): void => {
    if (current) batches.push(current)
    current = undefined
  }

  for (const table of tables) {
    for (const row of table.rows) {
      const bytes = row.reduce((total, cell) => total + cellBytes(cell), 0)
      if (
        current &&
        (current.table !== table.name || current.bytes + bytes > limitBytes)
      ) {
        close()
      }
      if (!current) {
        current = {
          table: table.name,
          columns: table.columns,
          rows: [],
          bytes: 0,
        }
      }
      current.rows.push(row)
      current.bytes += bytes
    }
  }
  close()
  return batches
}

// One executeMultiple per batch: the pragma before the BEGIN (it has no
// effect inside a transaction), one multi-row INSERT, one COMMIT. A batch
// with a conflict column deletes the rows it is about to replace first
// (delete-then-insert upsert): `sqlite_sequence` has no unique constraint,
// so ON CONFLICT cannot target it, and the AUTOINCREMENT tables already
// advanced the sequence while their rows were copied.
export function renderInsertBatch(batch: CopyBatch): string {
  const columns = batch.columns.map(quoteIdentifier).join(", ")
  const rows = batch.rows
    .map((row) => `(${row.map(sqlValue).join(", ")})`)
    .join(",\n")
  let preamble = ""
  if (batch.conflictColumn) {
    const index = batch.columns.indexOf(batch.conflictColumn)
    const values = [...new Set(batch.rows.map((row) => sqlValue(row[index])))]
    preamble = `DELETE FROM ${quoteIdentifier(batch.table)} WHERE ${quoteIdentifier(batch.conflictColumn)} IN (${values.join(", ")});\n`
  }
  return (
    "PRAGMA foreign_keys=OFF;\nBEGIN;\n" +
    preamble +
    `INSERT INTO ${quoteIdentifier(batch.table)} (${columns}) VALUES ${rows};\n` +
    "COMMIT;"
  )
}

/**
 * Sends the batches in order, one executeMultiple each, reporting progress
 * before every batch. A batch that fails names the failing batch and says
 * the target is partial; the remaining batches are not sent.
 */
export async function runCopyBatches(
  target: BatchTarget,
  batches: readonly CopyBatch[],
  onBatch: (index: number, count: number, bytes: number) => void,
): Promise<void> {
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]
    onBatch(index + 1, batches.length, batch.bytes)
    try {
      await target.executeMultiple(renderInsertBatch(batch))
    } catch (error) {
      throw new Error(
        `batch ${index + 1}/${batches.length} failed: ${describeError(
          error,
        )}; target is partial and must be recreated empty before retrying`,
      )
    }
  }
}

async function tableCounts(
  local: BatchTarget,
  names: readonly string[],
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const name of names) {
    const result = await local.execute(
      `SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`,
    )
    counts[name] = countValue(result.rows[0]?.count)
  }
  return counts
}

// Copies one table, page by page: a batch holds one table's rows (one
// INSERT) packed by content bytes up to the limit, an oversized row goes
// alone, and a batch is sent as soon as the next row would overflow it —
// so the process holds the open batch (at most the limit) plus one page,
// never the whole table. Progress is `batch i (table name)` with a counter
// that runs across the whole restore: an exact `i/n` total would require
// knowing every row's size before sending the first batch, i.e. holding all
// rows or re-reading the staging database once more, which defeats the
// point of the streaming copy. The `sqlite_sequence` rows delete the
// target's auto-advanced rows for the same names first (the AUTOINCREMENT
// tables advanced the sequence while their own rows were copied, and the
// table has no unique constraint for ON CONFLICT).
async function copyTable(
  local: Client,
  target: BatchTarget,
  name: string,
  limitBytes: number,
  sent: { count: number },
): Promise<void> {
  let columns: string[] = []
  let rows: Cell[][] = []
  let bytes = 0

  const send = async (): Promise<void> => {
    if (rows.length === 0) return
    sent.count += 1
    const batch: CopyBatch = { table: name, columns, rows, bytes }
    rows = []
    bytes = 0
    process.stdout.write(
      `batch ${sent.count} (table ${name}) (${batch.bytes} bytes)\n`,
    )
    try {
      await target.executeMultiple(
        renderInsertBatch(
          name === "sqlite_sequence"
            ? { ...batch, conflictColumn: "name" }
            : batch,
        ),
      )
    } catch (error) {
      throw new Error(
        `batch ${sent.count} (table ${name}) failed: ${describeError(
          error,
        )}; target is partial and must be recreated empty before retrying`,
      )
    }
  }

  const tableColumnsInfo = await tableColumns(local, name)
  for await (const page of tableContentPages(local, name, tableColumnsInfo)) {
    columns = page.columns
    for (const row of page.cells) {
      const rowBytes = row.reduce((total, cell) => total + cellBytes(cell), 0)
      if (rows.length > 0 && bytes + rowBytes > limitBytes) {
        await send()
      }
      rows.push(row)
      bytes += rowBytes
    }
  }
  await send()
}

// The staging DDLs, one statement per call: the stored `sql` text from
// `sqlite_master` is a single statement without a trailing semicolon, and
// SQLite itself parses it (including `;` inside a trigger body), so no
// splitting happens here.
async function applySchema(
  target: BatchTarget,
  plan: SchemaPlan,
): Promise<void> {
  for (const ddl of plan.tableDdls) {
    try {
      await target.executeMultiple(`${ddl};`)
    } catch (error) {
      throw new Error(
        `schema creation failed: ${describeError(
          error,
        )}; target is partial and must be recreated empty before retrying`,
      )
    }
  }
}

// Indexes, then views, then triggers, so a trigger body that references a
// table, view or index is always created after the objects it names.
async function applyStructure(
  target: BatchTarget,
  plan: SchemaPlan,
): Promise<void> {
  const statements = [...plan.indexDdls, ...plan.viewDdls, ...plan.triggerDdls]
  for (const ddl of statements) {
    try {
      await target.executeMultiple(`${ddl};`)
    } catch (error) {
      throw new Error(
        `structure creation failed: ${describeError(
          error,
        )}; target is partial and must be recreated empty before retrying`,
      )
    }
  }
}

/**
 * The running sha256 digest of a table's content, in rowid (or primary key)
// order: each row contributes its per-column (storage class, exact
 * representation) pairs. The rows never enter the process as raw values —
 * only the bounded per-page representations.
 */
async function tableContentDigest(
  local: BatchTarget,
  name: string,
  columns: readonly { name: string; pk: number }[],
): Promise<string> {
  const hash = createHash("sha256")
  for await (const page of tableContentPages(local, name, columns)) {
    for (const row of page.cells) {
      // The digest binds the value to its storage class — TEXT/BLOB the
      // exact bytes, INTEGER the exact 64-bit decimal, REAL the 8
      // IEEE-754 bits (a ulp, the sign of zero or a storage-class drift
      // changes the digest) — and to the walk order (rowid or primary-key
      // row value). Only the table name and the digest hex ever reach the
      // comparison, never a row value.
      hash.update(
        `${row
          .map((cell) => `${cell.klass}\u001f${cell.bits ?? cell.repr ?? ""}`)
          .join("\u001e")}\n`,
      )
    }
  }
  return hash.digest("hex")
}

// The content verification: table by table, the staging and the target are
// read with the same class-preserving projection and their digests must be
// identical. A divergence is an error (the target is inside the mutating
// window, so the caller marks it partial). Only the table name and the
// digest hex reach the message, never a row value.
async function verifyContent(
  target: BatchTarget,
  local: Client,
  plan: SchemaPlan,
): Promise<void> {
  const names = plan.withSequence
    ? [...plan.tableOrder, "sqlite_sequence"]
    : plan.tableOrder
  for (const name of names) {
    const columns = await tableColumns(local, name)
    const staging = await tableContentDigest(local, name, columns)
    const restored = await tableContentDigest(target, name, columns)
    if (staging !== restored) {
      throw new Error(
        `content mismatch in table ${name}: staging ${staging} != target ${restored}`,
      )
    }
  }
}

// The copy is verified before the restore reports success: every table must
// hold exactly the rows the staging database held, and the target must pass
// its own integrity check.
async function verifyCopy(
  target: BatchTarget,
  counts: Record<string, number>,
): Promise<void> {
  try {
    const failures: string[] = []
    for (const [name, count] of Object.entries(counts)) {
      const result = await target.execute(
        `SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`,
      )
      const actual = countValue(result.rows[0]?.count)
      if (actual !== count) {
        failures.push(
          `table ${name}: ${count} rows in the source, ${actual} in the target`,
        )
      }
    }
    const integrity = resultText(
      (await target.execute("PRAGMA integrity_check")).rows,
    )
    if (integrity !== "ok") failures.push(`integrity_check: ${integrity}`)
    if (failures.length > 0) {
      throw new Error(failures.join("; "))
    }
  } catch (error) {
    throw new Error(
      `verification failed: ${describeError(
        error,
      )}; target is partial and must be recreated empty before retrying`,
    )
  }
}

// The mutating window (the first write to the target — the first CREATE
// TABLE — through the final verification) ends with this decoration on any
// error: the target already holds partial objects, so a retry is refused
// as a non-empty target unless it is recreated empty. Rejections before the
// first write (non-empty target, truncated dump, missing binary, the
// pre-write staging reads) keep their own messages.
function withPartialTarget(error: unknown): Error {
  const message = describeError(error)
  if (message.includes("target is partial")) {
    return error instanceof Error ? error : new Error(message)
  }
  return new Error(
    `${message}; target is partial and must be recreated empty before retrying`,
  )
}

async function runRestore(argv: readonly string[], env: NodeJS.ProcessEnv) {
  let args: RestoreArgs
  try {
    args = parseRestoreArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${USAGE}\n`)
      process.exitCode = 2
      return
    }
    process.stderr.write(`${USAGE}\n`)
    process.exitCode = 2
    return
  }

  const runtime: RestoreRuntime = { child: null, stagingRoot: null }
  installSignalHandlers(runtime)

  try {
    await assertDumpComplete(args.dumpPath)
  } catch (error) {
    const message = safeError(error, env, args.url)
    if (args.mode === "check") {
      process.stderr.write(`${message}\n`)
      process.stdout.write("restore-test failed\n")
    } else {
      process.stderr.write(`restore failed: ${message}\n`)
    }
    process.exitCode = 1
    return
  }

  if (args.mode === "check") {
    try {
      const report = await withStaging(
        args.dumpPath,
        env,
        runtime,
        async (client) => formatCheckResult(await summarizeDatabase(client)),
      )
      process.stdout.write(`${report.output}\n`)
      if (!report.ok) process.exitCode = 1
    } catch (error) {
      process.stderr.write(`${safeError(error, env)}\n`)
      process.stdout.write("restore-test failed\n")
      process.exitCode = 1
    }
    return
  }

  const url = args.url
  if (!url) {
    process.stderr.write(`${USAGE}\n`)
    process.exitCode = 2
    return
  }

  try {
    const client = openClient(url, env)
    try {
      const existingTables = await tableNames(client)
      if (existingTables.length > 0) {
        throw new Error(`target is not empty (${existingTables.length} tables)`)
      }
      await withStaging(args.dumpPath, env, runtime, async (local) => {
        const plan = extractSchema(await readMasterRows(local))
        // — the mutating window: from the first write to the target (the
        // first CREATE TABLE) through the final verification. Any failure
        // here — including a staging read/pagination error — leaves the
        // target partially written. —
        try {
          await applySchema(client, plan)
          const sent = { count: 0 }
          const counts: Record<string, number> = {}
          for (const name of plan.tableOrder) {
            const tableCount = await tableCounts(local, [name])
            counts[name] = tableCount[name]
            await copyTable(local, client, name, args.batchBytes, sent)
          }
          if (plan.withSequence) {
            const sequenceCount = await tableCounts(local, ["sqlite_sequence"])
            counts.sqlite_sequence = sequenceCount.sqlite_sequence
            await copyTable(
              local,
              client,
              "sqlite_sequence",
              args.batchBytes,
              sent,
            )
          }
          await applyStructure(client, plan)
          await verifyContent(client, local, plan)
          await verifyCopy(client, counts)
          process.stdout.write(
            `${formatRestoreResult(await summarizeDatabase(client))}\n`,
          )
        } catch (error) {
          throw withPartialTarget(error)
        }
      })
    } finally {
      client.close()
    }
  } catch (error) {
    process.stderr.write(`restore failed: ${safeError(error, env, url)}\n`)
    process.exitCode = 1
  }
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
  runRestore(process.argv, process.env).catch((error: unknown) => {
    process.stderr.write(`restore failed: ${safeError(error, process.env)}\n`)
    process.exitCode = 1
  })
}
