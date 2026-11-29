import { spawn, spawnSync } from "node:child_process"
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import { createClient } from "@libsql/client"
import { afterEach, describe, expect, test } from "vitest"
import { defaultMigrationsDir, migrationTags } from "./migrate-libsql"
import {
  type BatchTarget,
  type Cell,
  DEFAULT_BATCH_BYTES,
  makeCell,
  packBatches,
  planPages,
  realCell,
  renderInsertBatch,
  resolveSqlite3Binary,
  runCopyBatches,
  sanitizeDiagnostics,
  sizeExpression,
  sqlValue,
} from "./sqld-restore"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-sqld-restore-test-"))
  dirs.push(dir)
  return dir
}

function dumpSql(migration = migrationTags(defaultMigrationsDir()).at(-1)) {
  if (!migration) throw new Error("migration journal is empty")
  return [
    "PRAGMA foreign_keys=OFF;",
    "BEGIN TRANSACTION;",
    'CREATE TABLE IF NOT EXISTS "__migrations" ("name" text PRIMARY KEY, "applied_at" text);',
    `INSERT INTO "__migrations" ("name", "applied_at") VALUES ('${migration}', '2026-09-24');`,
    'CREATE TABLE IF NOT EXISTS "t" ("value" text);',
    'INSERT INTO "t" ("value") VALUES (\'one\');',
    'INSERT INTO "t" ("value") VALUES (\'two\');',
    "COMMIT;",
    "",
  ].join("\n")
}

function dumpSqlTag(): string {
  const tag = migrationTags(defaultMigrationsDir()).at(-1)
  if (!tag) throw new Error("migration journal is empty")
  return tag
}

// The value bytes of the default synthetic dump's rows: one
// `__migrations` row (the tag plus the date) and two `t` rows. A batch is
// one table's rows (one INSERT), and the batch limit plus the progress line
// count exactly these value bytes.
function defaultDumpValueBytes(tag = dumpSqlTag()): {
  migrations: number
  t: number
} {
  const migrations =
    Buffer.byteLength(tag, "utf8") + Buffer.byteLength("2026-09-24", "utf8")
  const t = Buffer.byteLength("one", "utf8") + Buffer.byteLength("two", "utf8")
  return { migrations, t }
}

function writeDump(dir: string, name = "dump.sql", sql = dumpSql()): string {
  const path = join(dir, name)
  const contents = name.endsWith(".gz") ? gzipSync(Buffer.from(sql)) : sql
  writeFileSync(path, contents)
  return path
}

function runRestore(
  args: string[],
  options: { env?: Record<string, string>; timeout?: number } = {},
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    NO_COLOR: "1",
  }
  delete env.FORCE_COLOR
  // A caller that does not pin SQLITE3_BIN gets a resolvable binary so the
  // e2e runs are hermetic (the Homebrew opt dir is not always on the PATH);
  // an explicit SQLITE3_BIN from the caller is always honored as-is, even
  // when it points at a missing file.
  if (options.env?.SQLITE3_BIN === undefined) {
    const resolved = resolveSqlite3ForTests(process.env)
    if (resolved) env.SQLITE3_BIN = resolved
  }
  return spawnSync(
    "bun",
    ["--no-env-file", "scripts/sqld-restore.ts", ...args],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env,
      timeout: options.timeout ?? 15_000,
    },
  )
}

// The CLI loads the staging database with the native sqlite3 binary. The
// suites that need a real staging load skip when no binary is reachable (a
// CI runner without sqlite3); a machine with the Homebrew sqlite keeps
// every test running.
const TEST_SQLITE3_CANDIDATES = [
  "/opt/homebrew/opt/sqlite/bin/sqlite3",
  "/opt/homebrew/bin/sqlite3",
  "/usr/local/bin/sqlite3",
  "/usr/bin/sqlite3",
]

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function resolveSqlite3ForTests(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.SQLITE3_BIN?.trim()
  if (explicit) return isExecutableFile(explicit) ? explicit : null
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "sqlite3")
    if (isExecutableFile(candidate)) return candidate
  }
  for (const candidate of TEST_SQLITE3_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

const sqlite3Available = resolveSqlite3ForTests(process.env) !== null

function rowValue(row: { [key: string]: unknown }, key: string): string {
  const value = row[key]
  if (typeof value !== "string") throw new Error(`${key} is not text`)
  return value
}

function hexOf(bytes: Uint8Array): string {
  let out = ""
  for (let offset = 0; offset < bytes.length; offset += 65536) {
    out += Buffer.from(bytes.subarray(offset, offset + 65536)).toString("hex")
  }
  return out
}

// The file client returns BLOBs as ArrayBuffer and the http client as
// Uint8Array; normalize before comparing.
function blobView(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new Error(`not a blob value: ${typeof value}`)
}

function expectSameBytes(actual: unknown, expected: Uint8Array): void {
  const view = blobView(actual)
  expect(view.byteLength).toBe(expected.byteLength)
  expect(Buffer.compare(Buffer.from(view), Buffer.from(expected))).toBe(0)
}

// --- Round 6 helpers: REAL bit fidelity through independent reads ---

// The 8-byte IEEE-754 (little-endian) representation of a double,
// computed in JS: independent of the script's projection and digest
// paths.
function realBits(value: number): string {
  const bytes = Buffer.alloc(8)
  new DataView(bytes.buffer).setFloat64(0, value)
  return bytes.toString("hex")
}

// Deterministic PRNG for the fixed-seed random-double suite.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 1000 random doubles with a fixed seed: full 52-bit mantissas across
// binary exponents -128..+128, which stays inside the decimal-exponent
// zone (>= -86) where the local target parser is proven bit-exact (the
// divergence zone is mapped in the report; the 5e-324 and the largest
// finite are covered by the named edge values).
function seededRandomDoubles(count: number): number[] {
  const rnd = mulberry32(0x5eed2026)
  const out: number[] = []
  while (out.length < count) {
    const fraction = rnd()
    const exponent = Math.floor(rnd() * 257) - 128
    const value = (fraction - 0.5) * 2 ** exponent
    if (Number.isFinite(value)) out.push(value)
  }
  return out
}

// The SQL literal a dump carries for a double: JS's shortest round-trip
// decimal, forced to a form SQLite reads as REAL.
function dumpRealLiteral(value: number): string {
  if (Number.isNaN(value)) {
    throw new Error("the dump format has no NaN literal")
  }
  if (!Number.isFinite(value)) return value < 0 ? "-9e999" : "9e999"
  if (Object.is(value, -0)) return "-0.0"
  const text = value.toString()
  return /[.eE]/u.test(text) ? text : `${text}.0`
}

// Builds a staging database the same way the script does (dump text into
// `sqlite3 -bail` over stdin): an independent path for the bit
// comparisons.
function buildStagingViaCli(dir: string, name: string, sql: string): string {
  const staging = join(dir, name)
  const binary = resolveSqlite3ForTests(process.env)
  if (!binary) throw new Error("no sqlite3 binary for the staging probe")
  const result = spawnSync(binary, ["-bail", staging], {
    input: sql,
    encoding: "utf8",
  })
  if (result.status !== 0)
    throw new Error(`staging build failed: ${result.stderr}`)
  return staging
}

// Reads a one-column table's values as raw driver numbers: the driver
// decodes the stored 8 bytes to an exact double, independent of the
// script's projection.
async function readRealValues(dir: string, file: string): Promise<number[]> {
  const url = `file:${file.startsWith("/") ? file : join(dir, file)}`
  const client = createClient({ url })
  try {
    const rows = await client.execute("SELECT v FROM t ORDER BY rowid")
    return rows.rows.map((row) => {
      const value = row.v
      if (typeof value !== "number") throw new Error("expected a REAL value")
      return value
    })
  } finally {
    client.close()
  }
}

describe("sqld restore", () => {
  test.skipIf(!sqlite3Available)(
    "restores a plain dump into an empty file database and counts rows",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir)
      const url = `file:${join(dir, "restored.db")}`
      const bytes = defaultDumpValueBytes()

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        `batch 1 (table __migrations) (${bytes.migrations} bytes)\nbatch 2 (table t) (${bytes.t} bytes)\nrestore ok: 2 tables, 3 rows\n`,
      )
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT value FROM t ORDER BY value")
        expect(rows.rows.map((row) => rowValue(row, "value"))).toEqual([
          "one",
          "two",
        ])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a gzip dump based on its .gz suffix",
    () => {
      const dir = tempDir()
      const dump = writeDump(dir, "dump.sql.gz")
      const url = `file:${join(dir, "restored.db")}`
      const bytes = defaultDumpValueBytes()

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        `batch 1 (table __migrations) (${bytes.migrations} bytes)\nbatch 2 (table t) (${bytes.t} bytes)\nrestore ok: 2 tables, 3 rows\n`,
      )
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a child row inserted before its parent because FKs are off in every batch",
    async () => {
      const dir = tempDir()
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "parent" ("id" text PRIMARY KEY, "name" text);',
        'CREATE TABLE IF NOT EXISTS "child" ("id" text PRIMARY KEY, "parent_id" text REFERENCES "parent"("id"));',
        'INSERT INTO "child" ("id", "parent_id") VALUES (\'c1\', \'p1\');',
        'INSERT INTO "parent" ("id", "name") VALUES (\'p1\', \'parent one\');',
        'INSERT INTO "child" ("id", "parent_id") VALUES (\'c2\', \'p1\');',
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "fk.sql", sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table parent) (12 bytes)\nbatch 2 (table child) (8 bytes)\nrestore ok: 2 tables, 3 rows\n",
      )
      const client = createClient({ url })
      try {
        const children = await client.execute(
          'SELECT id, parent_id FROM "child" ORDER BY id',
        )
        expect(
          children.rows.map((row) => [
            rowValue(row, "id"),
            rowValue(row, "parent_id"),
          ]),
        ).toEqual([
          ["c1", "p1"],
          ["c2", "p1"],
        ])
        const parent = await client.execute('SELECT name FROM "parent"')
        expect(parent.rows.map((row) => rowValue(row, "name"))).toEqual([
          "parent one",
        ])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger whose body has internal semicolons and the trigger works after the restore",
    async () => {
      const dir = tempDir()
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "audit" ("n" integer);',
        'CREATE TABLE IF NOT EXISTS "t" ("id" integer PRIMARY KEY, "n" integer);',
        'CREATE TRIGGER "trg" AFTER INSERT ON "t"',
        "BEGIN",
        '  UPDATE "t" SET "n" = "n" + 1;',
        '  INSERT INTO "audit" ("n") VALUES (NEW.n);',
        "END;",
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "trigger.sql", sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe("restore ok: 2 tables, 0 rows\n")
      const client = createClient({ url })
      try {
        const definition = await client.execute(
          "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg'",
        )
        expect(definition.rows).toHaveLength(1)
        await client.execute('INSERT INTO "t" ("id", "n") VALUES (1, 7)')
        const audit = await client.execute('SELECT "n" FROM "audit"')
        expect(audit.rows.map((row) => Number(row.n))).toEqual([7])
        const updated = await client.execute('SELECT "n" FROM "t"')
        expect(updated.rows.map((row) => Number(row.n))).toEqual([8])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "copies the data before the triggers so a dump trigger that would fire on the copy does not run",
    async () => {
      const dir = tempDir()
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "audit" ("n" integer);',
        'CREATE TABLE IF NOT EXISTS "t" ("id" integer PRIMARY KEY, "n" integer);',
        'INSERT INTO "t" ("id", "n") VALUES (1, 5);',
        'CREATE TRIGGER "trg" AFTER INSERT ON "t"',
        "BEGIN",
        '  UPDATE "t" SET "n" = "n" + 1;',
        '  INSERT INTO "audit" ("n") VALUES (NEW.n);',
        "END;",
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "trigger-data.sql", sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table t) (16 bytes)\nrestore ok: 2 tables, 1 rows\n",
      )
      const client = createClient({ url })
      try {
        // The copy inserted the row without the trigger, so audit is empty and
        // the row still holds the dumped value.
        const audit = await client.execute('SELECT "n" FROM "audit"')
        expect(audit.rows).toHaveLength(0)
        const copied = await client.execute('SELECT "n" FROM "t"')
        expect(copied.rows.map((row) => Number(row.n))).toEqual([5])
        // And the trigger works after the restore. The trigger's UPDATE has no
        // WHERE, so the test INSERT bumps every row: 5 → 6 and 9 → 10.
        await client.execute('INSERT INTO "t" ("id", "n") VALUES (2, 9)')
        const fired = await client.execute('SELECT "n" FROM "audit"')
        expect(fired.rows.map((row) => Number(row.n))).toEqual([9])
        const after = await client.execute('SELECT "n" FROM "t" ORDER BY "id"')
        expect(after.rows.map((row) => Number(row.n))).toEqual([6, 10])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "copies a BLOB byte for byte and sends the oversized row alone in its batch",
    async () => {
      const dir = tempDir()
      const blobSize = 5 * 1024 * 1024
      const expected = new Uint8Array(blobSize)
      for (let i = 0; i < blobSize; i += 1) expected[i] = i % 256
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "blob_t" ("id" integer PRIMARY KEY, "data" BLOB);',
        `INSERT INTO "blob_t" ("id", "data") VALUES (1, X'${hexOf(expected)}');`,
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "blob.sql", sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url], { timeout: 60_000 })

      expect(result.status).toBe(0)
      // The row is 8 bytes (id) plus the 5 MiB BLOB, above the default limit,
      // so it goes alone in its batch.
      expect(result.stdout).toBe(
        `batch 1 (table blob_t) (${8 + blobSize} bytes)\nrestore ok: 1 tables, 1 rows\n`,
      )
      const client = createClient({ url })
      try {
        const rows = await client.execute('SELECT "data" FROM "blob_t"')
        expect(rows.rows).toHaveLength(1)
        expectSameBytes(rows.rows[0]?.data, expected)
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "copies sqlite_sequence after the tables so AUTOINCREMENT keeps its last value",
    async () => {
      const dir = tempDir()
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "seq_t" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "v" text);',
        'INSERT INTO "seq_t" ("v") VALUES (\'a\');',
        'INSERT INTO "seq_t" ("v") VALUES (\'b\');',
        'INSERT INTO "seq_t" ("id", "v") VALUES (3, \'c\');',
        'DELETE FROM "seq_t" WHERE "id" = 3;',
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "sequence.sql", sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table seq_t) (18 bytes)\nbatch 2 (table sqlite_sequence) (13 bytes)\nrestore ok: 1 tables, 2 rows\n",
      )
      const client = createClient({ url })
      try {
        const sequence = await client.execute(
          "SELECT seq FROM sqlite_sequence WHERE name = 'seq_t'",
        )
        expect(sequence.rows.map((row) => Number(row.seq))).toEqual([3])
        // Without the copied sequence the next id would be 3 (max rowid + 1).
        await client.execute('INSERT INTO "seq_t" ("v") VALUES (\'d\')')
        const ids = await client.execute(
          'SELECT "id" FROM "seq_t" ORDER BY "id"',
        )
        expect(ids.rows.map((row) => Number(row.id))).toEqual([1, 2, 4])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "--batch-bytes packs rows by their value bytes",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir)
      const url = `file:${join(dir, "restored.db")}`
      const bytes = defaultDumpValueBytes()

      const result = runRestore([dump, "--url", url, "--batch-bytes", "4"])

      expect(result.status).toBe(0)
      // The __migrations row (tag + date) is above the limit and goes alone;
      // the two 3-byte t rows no longer share a batch, so each goes alone.
      expect(result.stdout).toBe(
        `batch 1 (table __migrations) (${bytes.migrations} bytes)\nbatch 2 (table t) (3 bytes)\nbatch 3 (table t) (3 bytes)\nrestore ok: 2 tables, 3 rows\n`,
      )
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT COUNT(*) AS count FROM t")
        expect(Number(Object.values(rows.rows[0])[0])).toBe(2)
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "sends rows bigger than the default 4 MiB limit alone, one batch per row",
    async () => {
      const dir = tempDir()
      const filler = "x".repeat(DEFAULT_BATCH_BYTES + 1000)
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "big" ("value" text);',
        `INSERT INTO "big" VALUES ('${filler}');`,
        `INSERT INTO "big" VALUES ('${filler.replace("x", "y")}');`,
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "big.sql", sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url], { timeout: 60_000 })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain("batch 1 (table big) (")
      expect(result.stdout).toContain("batch 2 (table big) (")
      expect(result.stdout).toMatch(/restore ok: 1 tables, 2 rows\n/u)
      const client = createClient({ url })
      try {
        const rows = await client.execute('SELECT length("value") FROM "big"')
        expect(rows.rows.map((row) => Number(row[0]))).toEqual([
          DEFAULT_BATCH_BYTES + 1000,
          DEFAULT_BATCH_BYTES + 1000,
        ])
      } finally {
        client.close()
      }
    },
  )

  test("--batch-bytes rejects invalid values with the usage", () => {
    const dir = tempDir()
    const dump = writeDump(dir)
    const cases: string[][] = [["abc"], ["0"], ["-3"], ["1.5"], []]

    for (const value of cases) {
      const result = runRestore([dump, "--check", "--batch-bytes", ...value])
      expect(result.status, value.join(" ")).toBe(2)
      expect(result.stderr, value.join(" ")).toMatch(/^usage: /u)
    }

    const duplicated = runRestore([
      dump,
      "--check",
      "--batch-bytes",
      "20",
      "--batch-bytes",
      "30",
    ])
    expect(duplicated.status).toBe(2)
    expect(duplicated.stderr).toMatch(/^usage: /u)
  })

  test("refuses a non-empty target without changing its data", async () => {
    const dir = tempDir()
    const dump = writeDump(dir)
    const url = `file:${join(dir, "existing.db")}`
    const existing = createClient({ url })
    try {
      await existing.execute("CREATE TABLE kept (value text)")
      await existing.execute("INSERT INTO kept VALUES ('original')")
    } finally {
      existing.close()
    }

    const result = runRestore([dump, "--url", url])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("target is not empty (1 tables)")
    const check = createClient({ url })
    try {
      const rows = await check.execute("SELECT value FROM kept")
      expect(rows.rows.map((row) => rowValue(row, "value"))).toEqual([
        "original",
      ])
      const tables = await check.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kept'",
      )
      expect(tables.rows).toHaveLength(1)
    } finally {
      check.close()
    }
  })

  test.skipIf(!sqlite3Available)(
    "restore-test reports a valid database and the final migration",
    () => {
      const dir = tempDir()
      const dump = writeDump(dir)
      const expectedTag = migrationTags(defaultMigrationsDir()).at(-1)

      const result = runRestore([dump, "--check"])

      expect(result.status).toBe(0)
      expect(result.stdout).toContain("integrity: ok\n")
      expect(result.stdout).toContain(
        `migrations: ${expectedTag} (repo: ${expectedTag}) ok\n`,
      )
      expect(result.stdout).toContain("tables: 2, rows: 3\n")
      expect(result.stdout).toContain("  __migrations 1\n  t 2\n")
      expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("restore-test ok")
    },
  )

  test.skipIf(!sqlite3Available)(
    "check mode applies a dump bigger than the batch limit to the staging database",
    async () => {
      const dir = tempDir()
      const filler = "x".repeat(DEFAULT_BATCH_BYTES + 1000)
      const migration = migrationTags(defaultMigrationsDir()).at(-1)
      if (!migration) throw new Error("migration journal is empty")
      const sql = [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN TRANSACTION;",
        'CREATE TABLE IF NOT EXISTS "__migrations" ("name" text PRIMARY KEY, "applied_at" text);',
        `INSERT INTO "__migrations" ("name", "applied_at") VALUES ('${migration}', '2026-09-24');`,
        'CREATE TABLE IF NOT EXISTS "big" ("value" text);',
        `INSERT INTO "big" VALUES ('${filler}');`,
        `INSERT INTO "big" VALUES ('${filler.replace("x", "y")}');`,
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "big-check.sql", sql)

      const result = runRestore([dump, "--check"], { timeout: 60_000 })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain("integrity: ok\n")
      expect(result.stdout).toContain("tables: 2, rows: 3\n")
      expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("restore-test ok")
    },
  )

  test.skipIf(!sqlite3Available)(
    "restore-test rejects an older migration tag",
    () => {
      const dir = tempDir()
      const oldTag = migrationTags(defaultMigrationsDir()).at(-2)
      if (!oldTag) throw new Error("migration journal needs at least two tags")
      const dump = writeDump(dir, "old.sql", dumpSql(oldTag))

      const result = runRestore([dump, "--check"])

      expect(result.status).toBe(1)
      expect(result.stdout).toContain(
        `migrations: ${oldTag} (repo: ${migrationTags(defaultMigrationsDir()).at(-1)}) mismatch\n`,
      )
      expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(
        "restore-test failed",
      )
    },
  )

  test.skipIf(!sqlite3Available)(
    "restore-test reports missing migration history",
    () => {
      const dir = tempDir()
      const sql = dumpSql().replace(
        /CREATE TABLE IF NOT EXISTS "__migrations"[^\n]*\nINSERT INTO "__migrations"[^\n]*\n/u,
        "",
      )
      const dump = writeDump(dir, "missing.sql", sql)

      const result = runRestore([dump, "--check"])

      expect(result.status).toBe(1)
      expect(result.stdout).toContain("migrations: missing\n")
      expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(
        "restore-test failed",
      )
    },
  )

  test("restore-test rejects a dump without COMMIT before executing its SQL", () => {
    const dir = tempDir()
    const attachedDatabase = join(dir, "attached.db")
    const dump = writeDump(
      dir,
      "truncated.sql",
      dumpSql().replace(
        "COMMIT;\n",
        `ATTACH DATABASE '${attachedDatabase}' AS side_effect;\nCREATE TABLE side_effect.marker (value text);\n`,
      ),
    )
    const tempRoot = join(dir, "temporary")
    mkdirSync(tempRoot)

    const result = runRestore([dump, "--check"], { env: { TMPDIR: tempRoot } })

    expect(result.status).toBe(1)
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(
      "restore-test failed",
    )
    expect(result.stderr).toContain("dump is truncated: missing final COMMIT;")
    expect(existsSync(attachedDatabase)).toBe(false)
    expect(readdirSync(tempRoot)).toEqual([])
  })

  test("usage errors return 2 and name the usage", () => {
    const dir = tempDir()
    const missing = join(dir, "missing.sql")
    const cases = [
      [],
      [missing],
      [missing, "--url", "file:target.db", "--check"],
      [missing, "--url"],
      [missing, "--check"],
    ]

    for (const args of cases) {
      const result = runRestore(args)
      expect(result.status, args.join(" ")).toBe(2)
      expect(result.stderr, args.join(" ")).toMatch(/^usage: /u)
    }
  })

  test("redacts DATABASE_AUTH_TOKEN from a failed remote connection", () => {
    const dir = tempDir()
    const dump = writeDump(dir)

    const result = runRestore([dump, "--url", "http://127.0.0.1:9"], {
      env: { DATABASE_AUTH_TOKEN: "secret-xyz" },
      timeout: 10_000,
    })

    expect(result.status).toBe(1)
    expect(`${result.stdout}${result.stderr}`).not.toContain("secret-xyz")
  })
})

describe("staging loader", () => {
  test("fails with a clear message when the sqlite3 binary is missing", () => {
    const dir = tempDir()
    const dump = writeDump(dir)
    const missing = join(dir, "no-such-sqlite3")
    const env = { SQLITE3_BIN: missing }

    const restore = runRestore(
      [dump, "--url", `file:${join(dir, "restored.db")}`],
      { env },
    )
    expect(restore.status).toBe(1)
    expect(restore.stderr).toContain("restore failed: sqlite3 binary not found")
    expect(restore.stderr).toContain("install sqlite3 or set SQLITE3_BIN")
    // The target was refused before any staging: it exists (openClient
    // pre-creates the private file) but is empty.
    expect(statSync(join(dir, "restored.db")).size).toBe(0)

    // A set-but-missing SQLITE3_BIN must not fall back to the PATH binary.
    const check = runRestore([dump, "--check"], { env })
    expect(check.status).toBe(1)
    expect(check.stderr).toContain("sqlite3 binary not found")
    expect(check.stdout.trimEnd().split("\n").at(-1)).toBe(
      "restore-test failed",
    )
  })

  test("resolves the binary: explicit SQLITE3_BIN wins, with no PATH fallback when it is missing", () => {
    const dir = tempDir()
    const fake = join(dir, "sqlite3")
    writeFileSync(fake, "#!/bin/sh\nexit 0\n")
    chmodSync(fake, 0o755)

    expect(resolveSqlite3Binary({ SQLITE3_BIN: fake, PATH: "" })).toBe(fake)
    expect(
      resolveSqlite3Binary({ SQLITE3_BIN: join(dir, "absent"), PATH: dir }),
    ).toBe(null)
    expect(resolveSqlite3Binary({ PATH: dir })).toBe(fake)
    expect(resolveSqlite3Binary({ PATH: "" })).toBe(null)
    expect(resolveSqlite3Binary({ PATH: "", SQLITE3_BIN: "  " })).toBe(null)
  })
})

// Fixtures from the rev-4 review (rev-3-20261015T122416.probe.py): value
// fidelity through the copy (storage class and exact bytes must come back
// identical in the target), the PII canary on the staging load error, the
// signal cleanup and the partial-target marking on a read failure.
describe("rev-4 value fidelity and hygiene", () => {
  // Restore a single-column table with one or more values and return the
  // target's typeof / hex / CAST(v AS TEXT) per row in rowid order.
  async function restoredValues(
    dir: string,
    valueSqls: string[],
  ): Promise<{ k: string; h: string; x: string }[]> {
    const sql = [
      "BEGIN;",
      "CREATE TABLE t(v);",
      ...valueSqls.map((value) => `INSERT INTO t VALUES(${value});`),
      "COMMIT;",
      "",
    ].join("\n")
    const dump = writeDump(dir, "fidelity.sql", sql)
    const url = `file:${join(dir, "restored.db")}`
    const result = runRestore([dump, "--url", url])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("restore ok: 1 tables, ")
    const client = createClient({ url })
    try {
      const rows = await client.execute(
        "SELECT typeof(v) AS k, hex(v) AS h, CAST(v AS TEXT) AS x FROM t ORDER BY rowid",
      )
      return rows.rows.map((row) => ({
        k: rowValue(row, "k"),
        h: rowValue(row, "h"),
        x: rowValue(row, "x"),
      }))
    } finally {
      client.close()
    }
  }

  test.skipIf(!sqlite3Available)(
    "restores a TEXT containing a NUL byte for byte (nul-text)",
    async () => {
      const dir = tempDir()
      // typeof and hex are computed in SQL, so they prove the stored bytes
      // (the driver itself truncates a raw TEXT read at the first NUL).
      const rows = await restoredValues(dir, ["CAST(X'610062' AS TEXT)"])
      expect(rows.map((row) => [row.k, row.h])).toEqual([["text", "610062"]])
    },
  )

  test.skipIf(!sqlite3Available)(
    "keeps an integral REAL stored as REAL, not reclassified as INTEGER (real-integer)",
    async () => {
      const dir = tempDir()
      expect(await restoredValues(dir, ["2.0"])).toEqual([
        { k: "real", h: "322E30", x: "2.0" },
      ])
    },
  )

  test.skipIf(!sqlite3Available)(
    "keeps a negative zero stored as REAL (negative-zero)",
    async () => {
      const dir = tempDir()
      expect(await restoredValues(dir, ["-0.0"])).toEqual([
        { k: "real", h: "302E30", x: "0.0" },
      ])
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a 64-bit integer exactly (large-integer)",
    async () => {
      const dir = tempDir()
      const decimal = "9223372036854775807"
      expect(await restoredValues(dir, [decimal])).toEqual([
        {
          k: "integer",
          h: Buffer.from(decimal, "utf8").toString("hex"),
          x: decimal,
        },
      ])
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a REAL infinity (infinity)",
    async () => {
      const dir = tempDir()
      expect(await restoredValues(dir, ["9e999", "-9e999"])).toEqual([
        // ORDER BY rowid: the inserted order.
        { k: "real", h: "496E66", x: "Inf" },
        { k: "real", h: "2D496E66", x: "-Inf" },
      ])
    },
  )

  test.skipIf(!sqlite3Available)(
    "keeps a fraction REAL and non-BMP text identical (controls)",
    async () => {
      const dir = tempDir()
      expect(await restoredValues(dir, ["2.5"])).toEqual([
        { k: "real", h: "322E35", x: "2.5" },
      ])
      const dir2 = tempDir()
      expect(await restoredValues(dir2, ["'a''b\n\u{1F600}'"])).toEqual([
        { k: "text", h: "6127620AF09F9880", x: "a'b\n\u{1F600}" },
      ])
      const dir3 = tempDir()
      expect(await restoredValues(dir3, ["X''"])).toEqual([
        { k: "blob", h: "", x: "" },
      ])
    },
  )

  test.skipIf(!sqlite3Available)(
    "keeps the dump's values out of the staging load error (pii canary)",
    () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "pii.sql",
        "BEGIN;\nCREATE TABLE t(v);\nINSERT INTO t VALUES('pii-canary@example.invalid',);\nCOMMIT;\n",
      )
      const url = `file:${join(dir, "pii.db")}`

      const result = runRestore([dump, "--url", url], { env: { TMPDIR: dir } })

      expect(result.status).toBe(1)
      // Only the class and the line survive: not the category, not the
      // value, not the pointer line.
      expect(result.stderr).toContain(
        "restore failed: sqlite3 staging load failed (exit 1): Parse error near line 3",
      )
      expect(result.stderr).not.toContain("syntax error")
      expect(result.stderr).not.toContain("pii-canary@example.invalid")
      expect(result.stderr).not.toContain("error here")
      expect(
        readdirSync(dir).filter((name) =>
          name.startsWith("cinzel-sqld-restore-"),
        ),
      ).toEqual([])
    },
  )

  // The reviewer's signal probe, converted: a SQLITE3_BIN wrapper that loads
  // the dump with the real binary, signals readiness with the staging path
  // and its own PID, then blocks. The signal goes only to the restore's PID;
  // the script must kill the child, wait for it, remove the staging and exit
  // 130/143.
  async function signalCleanup(
    signal: "SIGINT" | "SIGTERM",
    expectedExit: number,
  ): Promise<void> {
    const dir = tempDir()
    const dump = writeDump(
      dir,
      "signal.sql",
      "BEGIN;\nCREATE TABLE t(v);\nINSERT INTO t VALUES('signal-synthetic-pii');\nCOMMIT;\n",
    )
    const marker = join(dir, "marker.json")
    const wrapper = join(dir, "sqlite3-wrapper")
    writeFileSync(
      wrapper,
      [
        "#!/usr/bin/env python3",
        "import json, os, subprocess, sys, time",
        'real = os.environ["REAL_SQLITE3"]',
        'marker = os.environ["STAGE_MARKER"]',
        "result = subprocess.run([real] + sys.argv[1:], stdin=sys.stdin)",
        // Written to a temporary name and renamed, so the test never reads
        // a half-written marker.
        "json.dump({'pid': os.getpid(), 'stage': sys.argv[-1]}, open(marker + '.tmp', 'w'))",
        "os.replace(marker + '.tmp', marker)",
        "time.sleep(30)",
        "sys.exit(result.returncode)",
      ].join("\n"),
    )
    chmodSync(wrapper, 0o755)
    const url = `file:${join(dir, "signal.db")}`
    const realBinary = resolveSqlite3ForTests(process.env)
    if (!realBinary) throw new Error("no sqlite3 binary for the signal probe")
    const child = spawn(
      "bun",
      ["--no-env-file", "scripts/sqld-restore.ts", dump, "--url", url],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NO_COLOR: "1",
          TMPDIR: dir,
          SQLITE3_BIN: wrapper,
          REAL_SQLITE3: realBinary,
          STAGE_MARKER: marker,
        },
      },
    )
    let info: { pid: number; stage: string } | null = null
    try {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline && !existsSync(marker)) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(
        existsSync(marker),
        "the staging wrapper never signaled readiness",
      ).toBe(true)
      const parsed: { pid: number; stage: string } = JSON.parse(
        readFileSync(marker, "utf8"),
      )
      info = parsed
      const stagingRoot = dirname(parsed.stage)
      expect(existsSync(stagingRoot)).toBe(true)
      child.kill(signal)
      const exit = await new Promise<{
        code: number | null
        signal: string | null
      }>((resolve) => {
        child.on("exit", (code, sig) => resolve({ code, signal: sig ?? null }))
        setTimeout(() => resolve({ code: null, signal: "timeout" }), 15_000)
      })
      if (exit.signal === "timeout") {
        throw new Error("the restore did not exit after the signal")
      }
      expect(exit.code).toBe(expectedExit)
      // the staging is gone and the wrapper child was killed by the script
      expect(existsSync(stagingRoot)).toBe(false)
      const wrapperDead = await pidBecomesDead(parsed.pid, 5_000)
      expect(wrapperDead, "the wrapper child was still running").toBe(true)
      expect(
        readdirSync(dir).filter((name) =>
          name.startsWith("cinzel-sqld-restore-"),
        ),
      ).toEqual([])
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL")
      }
      if (info !== null) {
        try {
          process.kill(info.pid, "SIGKILL")
        } catch {
          // already dead
        }
      }
    }
  }

  function pidBecomesDead(pid: number, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const deadline = Date.now() + ms
      const check = (): void => {
        try {
          process.kill(pid, 0)
          if (Date.now() < deadline) {
            setTimeout(check, 50)
          } else {
            resolve(false)
          }
        } catch {
          resolve(true)
        }
      }
      check()
    })
  }

  test.skipIf(!sqlite3Available)(
    "SIGTERM during the staging load removes the staging and exits 143 (signal-cleanup)",
    () => signalCleanup("SIGTERM", 143),
    40_000,
  )

  test.skipIf(!sqlite3Available)(
    "SIGINT during the staging load removes the staging and exits 130",
    () => signalCleanup("SIGINT", 130),
    40_000,
  )

  // The review's large-integer failure used to happen during the staging
  // read/pagination, after the target tables were created. The same class of
  // failure — injected here by a SQLITE3_BIN wrapper that corrupts the
  // staging data page after the load (the schema page stays intact, so the
  // DDL and the counts succeed) — must mark the target partial.
  test.skipIf(!sqlite3Available)(
    "a staging read failure after the first write names the target partial",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "corrupt-read.sql",
        "BEGIN;\nCREATE TABLE t(v);\nINSERT INTO t VALUES('partial-read-canary');\nCOMMIT;\n",
      )
      const wrapper = join(dir, "corrupt-wrapper")
      writeFileSync(
        wrapper,
        [
          "#!/usr/bin/env python3",
          "import os, subprocess, sys",
          "result = subprocess.run([os.environ['REAL_SQLITE3']] + sys.argv[1:], stdin=sys.stdin)",
          "if result.returncode == 0:",
          "    with open(sys.argv[-1], 'r+b') as handle:",
          "        handle.seek(-1000, 2)",
          "        handle.write(b'\\xff' * 1000)",
          "sys.exit(result.returncode)",
        ].join("\n"),
      )
      chmodSync(wrapper, 0o755)
      const url = `file:${join(dir, "partial.db")}`

      const result = runRestore([dump, "--url", url], {
        env: {
          SQLITE3_BIN: wrapper,
          REAL_SQLITE3: resolveSqlite3ForTests(process.env) ?? "",
          TMPDIR: dir,
        },
      })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain(
        "target is partial and must be recreated empty before retrying",
      )
      // the dump's value does not leak through the corrupted-read error
      expect(result.stderr).not.toContain("partial-read-canary")
      // the table was created before the read failure: the target is partial
      const client = createClient({ url })
      try {
        const tables = await client.execute(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='t'",
        )
        expect(tables.rows).toHaveLength(1)
      } finally {
        client.close()
      }
    },
  )
})

describe("copy stage", () => {
  test("planPages closes the page before the cap or row cap is exceeded and sends an oversized row alone", () => {
    expect(planPages([], 10, 4)).toEqual([])
    // The page may reach the cap exactly.
    expect(planPages([1, 2, 3, 4], 10, 4)).toEqual([{ start: 0, end: 4 }])
    expect(planPages([1, 2, 3, 4, 1], 10, 4)).toEqual([
      { start: 0, end: 4 },
      { start: 4, end: 5 },
    ])
    expect(planPages([9, 2, 2], 10, 4)).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 3 },
    ])
    // An oversized row goes alone, without merging with its neighbors.
    expect(planPages([5, 11, 5], 10, 4)).toEqual([
      { start: 0, end: 1 },
      { start: 1, end: 2 },
      { start: 2, end: 3 },
    ])
    // The row cap bounds a page of cheap rows.
    expect(planPages([1, 1, 1, 1, 1], 100, 3)).toEqual([
      { start: 0, end: 3 },
      { start: 3, end: 5 },
    ])
  })
  test("serializes cells as storage-class-preserving SQL literals", () => {
    expect(sqlValue({ klass: "text", repr: "610062" })).toBe(
      "CAST(X'610062' AS TEXT)",
    )
    expect(sqlValue({ klass: "blob", repr: "01ff" })).toBe("X'01ff'")
    expect(sqlValue({ klass: "integer", repr: "9223372036854775807" })).toBe(
      "9223372036854775807",
    )
    expect(sqlValue({ klass: "real", repr: "2.0" })).toBe("2.0")
    expect(sqlValue({ klass: "real", repr: "-9e999" })).toBe("-9e999")
    expect(sqlValue({ klass: "null", repr: null })).toBe("NULL")
    expect(() => sqlValue({ klass: "varchar", repr: "x" })).toThrow(
      "unsupported storage class",
    )
  })

  test("validates the projections before they can be inlined (cursor safety)", () => {
    expect(makeCell("null", null).repr).toBe(null)
    expect(makeCell("integer", "-42").repr).toBe("-42")
    expect(makeCell("integer", "9223372036854775807").repr).toBe(
      "9223372036854775807",
    )
    expect(makeCell("real", "2.0").repr).toBe("2.0")
    expect(makeCell("real", "-0.0").repr).toBe("-0.0")
    expect(makeCell("real", "9e999").repr).toBe("9e999")
    expect(makeCell("real", "1e-7").repr).toBe("1e-7")
    // A bare decimal would parse back as INTEGER: makeCell no longer
    // normalizes it (realCell owns the literal) and rejects it.
    expect(() => makeCell("real", "2")).toThrow("invalid projection")
    expect(makeCell("text", "6100").repr).toBe("6100")
    expect(() => makeCell("null", "x")).toThrow("invalid projection")
    expect(() => makeCell("integer", "1.0")).toThrow("invalid projection")
    expect(() => makeCell("integer", "1' OR 1=1")).toThrow("invalid projection")
    expect(() => makeCell("real", 'x"')).toThrow("invalid projection")
    // Odd-length hex is not a whole number of bytes.
    expect(() => makeCell("text", "610")).toThrow("invalid projection")
    expect(() => makeCell("blob", "zz")).toThrow("invalid projection")
    expect(() => makeCell("varchar", "x")).toThrow("unsupported storage class")
  })

  test("real cells carry the shortest round-trip literal and the 8 IEEE-754 bits", () => {
    expect(realCell(1.0000000000000002)).toEqual({
      klass: "real",
      repr: "1.0000000000000002",
      bits: "3ff0000000000001",
    })
    expect(realCell(0.12345678901234566)).toEqual({
      klass: "real",
      repr: "0.12345678901234566",
      bits: "3fbf9add3746f65e",
    })
    expect(realCell(2.0).repr).toBe("2.0")
    expect(realCell(0.0).repr).toBe("0.0")
    expect(realCell(0.0).bits).toBe("0000000000000000")
    expect(realCell(-0.0).repr).toBe("-0.0")
    expect(realCell(-0.0).bits).toBe("8000000000000000")
    expect(realCell(Infinity).repr).toBe("9e999")
    expect(realCell(Infinity).bits).toBe("7ff0000000000000")
    expect(realCell(-Infinity).repr).toBe("-9e999")
    expect(realCell(-Infinity).bits).toBe("fff0000000000000")
    expect(realCell(5e-324).repr).toBe("5e-324")
    expect(realCell(5e-324).bits).toBe("0000000000000001")
    expect(realCell(2.2250738585072014e-308).repr).toBe(
      "2.2250738585072014e-308",
    )
    expect(realCell(1.7976931348623157e308).repr).toBe(
      "1.7976931348623157e+308",
    )
    expect(realCell(1e-7).repr).toBe("1e-7")
    expect(realCell(1.5).repr).toBe("1.5")
    // The dump format has no NaN literal; NaN is not a REAL cell.
    expect(() => realCell(Number.NaN)).toThrow()
  })

  test("keeps only the error class and the line number, never the rest of the header", () => {
    expect(
      sanitizeDiagnostics(
        'Parse error near line 3: near ")": syntax error\n' +
          "  INSERT INTO t VALUES('pii-canary@example.invalid',);\n" +
          "                                      error here ---^",
      ),
    ).toBe("Parse error near line 3")
    // A quoted token that spans the newline (the review's unterminated
    // INSERT): the line-based quote stripping used to leak it.
    expect(
      sanitizeDiagnostics(
        "Parse error near line 3: unrecognized token: 'unterminated-pii-canary@example.invalid\nCOMMIT;",
      ),
    ).toBe("Parse error near line 3")
    // A runtime error whose message is the value itself, unquoted.
    expect(
      sanitizeDiagnostics(
        "Runtime error near line 5: runtime-pii-canary@example.invalid",
      ),
    ).toBe("Runtime error near line 5")
    // Multiple headers, deduped, in order.
    expect(
      sanitizeDiagnostics(
        "Parse error near line 3: x\nRuntime error near line 12: no such table: other\nParse error near line 3: x\n",
      ),
    ).toBe("Parse error near line 3 Runtime error near line 12")
    expect(sanitizeDiagnostics("unrelated output only")).toBe("")
  })

  test("packs rows by content bytes (hex half), never mixes tables and keeps the order", () => {
    const text = (value: string): Cell => ({
      klass: "text",
      repr: Buffer.from(value, "utf8").toString("hex"),
    })
    const int = (value: number): Cell => ({
      klass: "integer",
      repr: String(value),
    })
    // A 4-byte BLOB is 8 hex characters and counts 4 content bytes; an
    // integer counts its 8-byte storage size.
    const blob4: Cell = { klass: "blob", repr: "00112233" }
    const a = {
      name: "a",
      columns: ["v"],
      rows: [[text("aaa")], [text("bbbb")]],
    }
    const b = { name: "b", columns: ["v"], rows: [[blob4], [int(1)]] }

    expect(packBatches([a, b], 8)).toEqual([
      {
        table: "a",
        columns: ["v"],
        rows: [[text("aaa")], [text("bbbb")]],
        bytes: 7,
      },
      { table: "b", columns: ["v"], rows: [[blob4]], bytes: 4 },
      { table: "b", columns: ["v"], rows: [[int(1)]], bytes: 8 },
    ])
    // The table boundary closes the batch even when the next row would fit.
    expect(packBatches([a, b], 4)).toEqual([
      { table: "a", columns: ["v"], rows: [[text("aaa")]], bytes: 3 },
      { table: "a", columns: ["v"], rows: [[text("bbbb")]], bytes: 4 },
      { table: "b", columns: ["v"], rows: [[blob4]], bytes: 4 },
      { table: "b", columns: ["v"], rows: [[int(1)]], bytes: 8 },
    ])
  })

  test("sends a row bigger than the limit alone and preserves the order", () => {
    const text = (value: string): Cell => ({
      klass: "text",
      repr: Buffer.from(value, "utf8").toString("hex"),
    })
    expect(
      packBatches(
        [
          {
            name: "t",
            columns: ["v"],
            rows: [[text("e".repeat(4))], [text("f")]],
          },
        ],
        2,
      ),
    ).toEqual([
      { table: "t", columns: ["v"], rows: [[text("eeee")]], bytes: 4 },
      { table: "t", columns: ["v"], rows: [[text("f")]], bytes: 1 },
    ])
    expect(packBatches([], 1)).toEqual([])
  })

  test("renders the pragma before the BEGIN, one INSERT with class-preserving literals and one COMMIT", () => {
    const batch = {
      table: 't"x',
      columns: ["a", "b"],
      rows: [
        [
          { klass: "text", repr: "7827" },
          { klass: "integer", repr: "1" },
        ],
        [
          { klass: "null", repr: null },
          { klass: "blob", repr: "0102" },
        ],
      ],
      bytes: 0,
    }

    expect(renderInsertBatch(batch)).toBe(
      [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN;",
        `INSERT INTO "t""x" ("a", "b") VALUES (CAST(X'7827' AS TEXT), 1),`,
        `(NULL, X'0102');`,
        "COMMIT;",
      ].join("\n"),
    )
    // The sqlite_sequence batch deletes the auto-advanced rows for its names
    // before the INSERT.
    expect(renderInsertBatch({ ...batch, conflictColumn: "a" })).toBe(
      [
        "PRAGMA foreign_keys=OFF;",
        "BEGIN;",
        `DELETE FROM "t""x" WHERE "a" IN (CAST(X'7827' AS TEXT), NULL);`,
        `INSERT INTO "t""x" ("a", "b") VALUES (CAST(X'7827' AS TEXT), 1),`,
        `(NULL, X'0102');`,
        "COMMIT;",
      ].join("\n"),
    )
  })

  test("a failed batch names the batch, marks the target partial and stops the remaining batches", async () => {
    const batches = packBatches(
      [
        {
          name: "t",
          columns: ["a"],
          rows: [
            [{ klass: "integer", repr: "1" }],
            [{ klass: "integer", repr: "2" }],
            [{ klass: "integer", repr: "3" }],
          ],
        },
      ],
      1,
    )
    expect(batches).toHaveLength(3)
    const sent: string[] = []
    const progress: string[] = []
    const target: BatchTarget = {
      execute: async () => ({ rows: [] }),
      executeMultiple: async (sql: string) => {
        sent.push(sql)
        if (sent.length === 2) throw new Error("boom")
        return undefined
      },
    }

    await expect(
      runCopyBatches(target, batches, (index, count, bytes) => {
        progress.push(`batch ${index}/${count} (${bytes} bytes)`)
      }),
    ).rejects.toThrow(
      "batch 2/3 failed: boom; target is partial and must be recreated empty before retrying",
    )
    expect(sent).toHaveLength(2)
    expect(progress).toEqual(["batch 1/3 (8 bytes)", "batch 2/3 (8 bytes)"])
    expect(sent[0]).toBe(
      'PRAGMA foreign_keys=OFF;\nBEGIN;\nINSERT INTO "t" ("a") VALUES (1);\nCOMMIT;',
    )
  })
})

// Fixtures from the rev-2 review (rev-2-20261015T103557.probe.fixtures.*.sql),
// which the base CLI accepted and the first batched patch rejected. They stay
// as end-to-end restores: every one must restore successfully and the
// trigger must work afterwards.
const LINE_COMMENT_TRIGGER_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE __migrations(name TEXT PRIMARY KEY,applied_at TEXT);",
  "INSERT INTO __migrations VALUES('0030_workspace_slug','2026-10-15');",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v INTEGER);",
  "-- audit definition;",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(NEW.n); UPDATE t SET n=n+1; END;",
  "COMMIT;",
  "",
].join("\n")

const BLOCK_COMMENT_TRIGGER_DUMP = LINE_COMMENT_TRIGGER_DUMP.replace(
  "-- audit definition;\n",
  "/* audit definition; */\n",
)

const COMMENT_WRAPPER_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "-- dump begins",
  "BEGIN TRANSACTION;",
  "CREATE TABLE __migrations(name TEXT PRIMARY KEY,applied_at TEXT);",
  "INSERT INTO __migrations VALUES('0030_workspace_slug','2026-10-15');",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v INTEGER);",
  "INSERT INTO t(n) VALUES(7);",
  "COMMIT;",
  "",
].join("\n")

const END_IDENTIFIER_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE __migrations(name TEXT PRIMARY KEY,applied_at TEXT);",
  "INSERT INTO __migrations VALUES('0030_workspace_slug','2026-10-15');",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v INTEGER);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(NEW.end); END;",
  "COMMIT;",
  "",
].join("\n")

const NESTED_CASE_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE __migrations(name TEXT PRIMARY KEY,applied_at TEXT);",
  "INSERT INTO __migrations VALUES('0030_workspace_slug','2026-10-15');",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v INTEGER);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(CASE WHEN NEW.n>0 THEN CASE WHEN NEW.n=7 THEN 70 ELSE 80 END ELSE 90 END); END;",
  "COMMIT;",
  "",
].join("\n")

describe("rev-2 P2 regressions", () => {
  test.skipIf(!sqlite3Available)(
    "restores a dump whose CREATE TRIGGER follows a -- comment in small batches, and the trigger works",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "line-comment-trigger.sql",
        LINE_COMMENT_TRIGGER_DUMP,
      )
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table __migrations) (29 bytes)\nrestore ok: 3 tables, 1 rows\n",
      )
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n) VALUES (1)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([1])
        const t = await client.execute("SELECT n FROM t")
        expect(t.rows.map((row) => Number(row.n))).toEqual([2])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a dump whose CREATE TRIGGER follows a /* */ comment in small batches, and the trigger works",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "block-comment-trigger.sql",
        BLOCK_COMMENT_TRIGGER_DUMP,
      )
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table __migrations) (29 bytes)\nrestore ok: 3 tables, 1 rows\n",
      )
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n) VALUES (3)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([3])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a dump whose BEGIN TRANSACTION carries a -- comment and the rows come back",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "comment-wrapper.sql", COMMENT_WRAPPER_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table __migrations) (29 bytes)\nbatch 2 (table t) (8 bytes)\nrestore ok: 3 tables, 2 rows\n",
      )
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT n FROM t")
        expect(rows.rows.map((row) => Number(row.n))).toEqual([7])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger that inserts NEW.end and the trigger records the column",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "end-identifier.sql", END_IDENTIFIER_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table __migrations) (29 bytes)\nrestore ok: 3 tables, 1 rows\n",
      )
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n, end) VALUES (1, 9)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([9])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "keeps a nested CASE inside a trigger body working when split into small batches",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "nested-case.sql", NESTED_CASE_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toBe(
        "batch 1 (table __migrations) (29 bytes)\nrestore ok: 3 tables, 1 rows\n",
      )
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n) VALUES (7)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([70])
      } finally {
        client.close()
      }
    },
  )
})

// Fixtures from the rev-3 review (rev-2-20261015T105201.probe.variants.*.sql):
// six of them failed the splitter-based CLI in small batches (end-alias also
// at the default limit by accident of reassembly, wrapper-comment-separator
// at both limits) and six are positive controls. Every one must restore
// end to end now; the small-batch runs are the deterministic regressions.
const END_SPACED_DOT_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(NEW . end); END;",
  "COMMIT;",
  "",
].join("\n")

const END_ALIAS_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) SELECT NEW.n AS end; END;",
  "COMMIT;",
  "",
].join("\n")

const END_ALIAS_SUBQUERY_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) SELECT end FROM (SELECT NEW.n AS end); END;",
  "COMMIT;",
  "",
].join("\n")

const END_COMMENT_DOT_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(NEW./* field */end); END;",
  "COMMIT;",
  "",
].join("\n")

const END_UNQUALIFIED_SET_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET end=NEW.n; END;",
  "COMMIT;",
  "",
].join("\n")

const WRAPPER_COMMENT_SEPARATOR_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN/**/TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "INSERT INTO t VALUES(7,9);",
  "COMMIT;",
  "",
].join("\n")

const END_STRING_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER, end INTEGER);",
  "CREATE TABLE audit(v);",
  "CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES('END; CASE it''s text'); END;",
  "COMMIT;",
  "",
].join("\n")

const IF_NOT_EXISTS_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE IF NOT EXISTS t(n INTEGER);",
  "CREATE TABLE t2(n INTEGER);",
  "INSERT INTO t VALUES(9);",
  "COMMIT;",
  "",
].join("\n")

const TEMP_TRIGGER_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE audit(v);",
  "CREATE TABLE t(n INTEGER);",
  "CREATE TEMP TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(NEW.n); END;",
  "COMMIT;",
  "",
].join("\n")

const TEMPORARY_COMMENT_TRIGGER_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE audit(v);",
  "CREATE TABLE t(n INTEGER);",
  "-- temporary definition;",
  "CREATE TEMPORARY TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO audit(v) VALUES(NEW.n); END;",
  "COMMIT;",
  "",
].join("\n")

const CREATE_LINE_COMMENT_DUMP = [
  "PRAGMA foreign_keys=OFF;",
  "BEGIN TRANSACTION;",
  "CREATE TABLE t(n INTEGER);",
  "-- CREATE TABLE audit(v INTEGER);",
  "INSERT INTO t(n) VALUES(7);",
  "COMMIT;",
  "",
].join("\n")

const CREATE_BLOCK_COMMENT_DUMP = CREATE_LINE_COMMENT_DUMP.replace(
  "-- CREATE TABLE audit(v INTEGER);",
  "/* CREATE TABLE audit(v INTEGER); */",
)

describe("rev-3 P2 regressions", () => {
  test.skipIf(!sqlite3Available)(
    "restores NEW . end with a space before the dot and the trigger records the column",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "end-spaced-dot.sql", END_SPACED_DOT_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n, end) VALUES (1, 9)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([9])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger that aliases END as a column name (SELECT NEW.n AS end)",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "end-alias.sql", END_ALIAS_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n, end) VALUES (4, 5)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([4])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger that aliases END inside a subquery",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "end-alias-subquery.sql",
        END_ALIAS_SUBQUERY_DUMP,
      )
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n, end) VALUES (6, 7)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([6])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger whose column is separated from the dot by a block comment",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "end-comment-dot.sql", END_COMMENT_DOT_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n, end) VALUES (1, 9)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => Number(row.v))).toEqual([9])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger that assigns the unqualified identifier end in a SET clause",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "end-unqualified-set.sql",
        END_UNQUALIFIED_SET_DUMP,
      )
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n, end) VALUES (4, 0)")
        const rows = await client.execute("SELECT end FROM t")
        expect(rows.rows.map((row) => Number(row.end))).toEqual([4])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a dump whose BEGIN and TRANSACTION are separated by a block comment, in small batches and at the default limit",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "wrapper-comment-separator.sql",
        WRAPPER_COMMENT_SEPARATOR_DUMP,
      )
      const url = `file:${join(dir, "restored.db")}`

      const small = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(small.status).toBe(0)
      expect(small.stdout).toMatch(/restore ok: 2 tables, 1 rows\n/u)
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT n, end FROM t")
        expect(
          rows.rows.map((row) => [Number(row.n), Number(row.end)]),
        ).toEqual([[7, 9]])
      } finally {
        client.close()
      }

      const second = `file:${join(dir, "restored-default.db")}`
      const atDefault = runRestore([dump, "--url", second])
      expect(atDefault.status).toBe(0)
      expect(atDefault.stdout).toMatch(/restore ok: 2 tables, 1 rows\n/u)
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a trigger whose body holds a string with END and CASE and the string comes back intact",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "end-string.sql", END_STRING_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
      const client = createClient({ url })
      try {
        await client.execute("INSERT INTO t (n) VALUES (1)")
        const audit = await client.execute("SELECT v FROM audit")
        expect(audit.rows.map((row) => rowValue(row, "v"))).toEqual([
          "END; CASE it's text",
        ])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores a CREATE TABLE IF NOT EXISTS that already exists in the staging database",
    async () => {
      const dir = tempDir()
      const dump = writeDump(dir, "if-not-exists.sql", IF_NOT_EXISTS_DUMP)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 2 tables, 1 rows\n/u)
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT n FROM t")
        expect(rows.rows.map((row) => Number(row.n))).toEqual([9])
        const tables = await client.execute(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        expect(tables.rows.map((row) => rowValue(row, "name"))).toEqual([
          "t",
          "t2",
        ])
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available).each([
    ["CREATE TEMP TRIGGER", TEMP_TRIGGER_DUMP, "temp-trigger.sql"],
    [
      "a CREATE TEMPORARY TRIGGER after a -- comment",
      TEMPORARY_COMMENT_TRIGGER_DUMP,
      "temporary-comment-trigger.sql",
    ],
  ] as const)("restores %s end to end", async (_label, sql, name) => {
    const dir = tempDir()
    const dump = writeDump(dir, name, sql)
    const url = `file:${join(dir, "restored.db")}`

    const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/restore ok: 2 tables, 0 rows\n/u)
  })

  test.skipIf(!sqlite3Available).each([
    [
      "a -- comment that looks like CREATE TABLE",
      CREATE_LINE_COMMENT_DUMP,
      "create-line-comment.sql",
    ],
    [
      "a /* */ comment that looks like CREATE TABLE",
      CREATE_BLOCK_COMMENT_DUMP,
      "create-block-comment.sql",
    ],
  ] as const)(
    "restores a dump with %s and the row comes back",
    async (_label, sql, name) => {
      const dir = tempDir()
      const dump = writeDump(dir, name, sql)
      const url = `file:${join(dir, "restored.db")}`

      const result = runRestore([dump, "--url", url, "--batch-bytes", "20"])

      expect(result.status).toBe(0)
      expect(result.stdout).toMatch(/restore ok: 1 tables, 1 rows\n/u)
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT n FROM t")
        expect(rows.rows.map((row) => Number(row.n))).toEqual([7])
      } finally {
        client.close()
      }
    },
  )
})

// Round 6 (rev-4): REAL without loss. The review found that the
// CAST-to-TEXT projection rounds doubles (1.0000000000000002 came back
// as 1.0) and the digest inherited the same lossy projection. The fix
// reads the REAL as an exact driver number, re-emits JS's shortest
// round-trip literal and digests the 8 IEEE-754 bits; these tests
// compare the bits on both sides through independent reads (the driver
// decodes the stored 8 bytes, not the script's projection).
describe("rev-4 REAL bits and page cap", () => {
  test.skipIf(!sqlite3Available)(
    "restores the named edge doubles bit-exactly (staging == target == original)",
    async () => {
      const dir = tempDir()
      const values = [
        1.0000000000000002,
        0.12345678901234566,
        2.2250738585072014e-308, // smallest normal
        5e-324, // smallest subnormal
        1.7976931348623157e308, // largest finite
        -0.0,
        Infinity,
        -Infinity,
      ]
      const sql =
        "BEGIN;\nCREATE TABLE t(v);\n" +
        values
          .map((value) => `INSERT INTO t VALUES(${dumpRealLiteral(value)});`)
          .join("\n") +
        "\nCOMMIT;\n"
      const dump = writeDump(dir, "reals.sql", sql)
      const url = `file:${join(dir, "reals.db")}`
      const result = runRestore([dump, "--url", url])
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("restore ok: 1 tables, 8 rows")
      const target = await readRealValues(dir, "reals.db")
      const staging = await readRealValues(
        dir,
        buildStagingViaCli(dir, "reals-staging.db", sql),
      )
      for (let i = 0; i < values.length; i += 1) {
        expect(realBits(target[i]), `row ${i} target bits`).toBe(
          realBits(values[i]),
        )
        expect(realBits(staging[i]), `row ${i} staging bits`).toBe(
          realBits(values[i]),
        )
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "restores 1000 fixed-seed random doubles bit-exactly, all stored as REAL",
    async () => {
      const dir = tempDir()
      const values = seededRandomDoubles(1000)
      const sql =
        "BEGIN;\nCREATE TABLE t(v);\n" +
        values
          .map((value) => `INSERT INTO t VALUES(${dumpRealLiteral(value)});`)
          .join("\n") +
        "\nCOMMIT;\n"
      const dump = writeDump(dir, "rand.sql", sql)
      const url = `file:${join(dir, "rand.db")}`
      const result = runRestore([dump, "--url", url], { timeout: 30_000 })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("restore ok: 1 tables, 1000 rows")
      const client = createClient({ url })
      let classes: string[] = []
      try {
        const rows = await client.execute(
          "SELECT DISTINCT typeof(v) AS k FROM t",
        )
        classes = rows.rows.map((row) => rowValue(row, "k"))
      } finally {
        client.close()
      }
      expect(
        classes,
        "an integral double must stay REAL, not become INTEGER",
      ).toEqual(["real"])
      const target = await readRealValues(dir, "rand.db")
      const staging = await readRealValues(
        dir,
        buildStagingViaCli(dir, "rand-staging.db", sql),
      )
      for (let i = 0; i < values.length; i += 1) {
        expect(realBits(target[i]), `row ${i} target bits`).toBe(
          realBits(values[i]),
        )
        expect(realBits(staging[i]), `row ${i} staging bits`).toBe(
          realBits(values[i]),
        )
      }
    },
  )

  // The brief's fallback: when the target's SQLite parser cannot
  // round-trip a literal, the restore must stop (the digest turns the
  // divergence into a hard refusal), never invent another encoding. The
  // local libSQL file driver (SQLite 3.45) and the sqlite3 CLI diverge by
  // 1 ulp on some small-magnitude 15-digit literals; the divergence is
  // version-dependent, so the test skips when the local pair agrees.
  test.skipIf(!sqlite3Available)(
    "refuses (digest guard) when the target parser diverges from the staging parser",
    async (ctx) => {
      const dir = tempDir()
      const probe = "1.2345678901235e-200"
      const sql = `CREATE TABLE t(v);\nINSERT INTO t VALUES(${probe});\n`
      buildStagingViaCli(dir, "probe-staging.db", sql)
      const stagingBits = (await readRealValues(dir, "probe-staging.db")).map(
        (value) => realBits(value),
      )[0]
      const libPath = join(dir, "probe-lib.db")
      const lib = createClient({ url: `file:${libPath}` })
      let libBits = ""
      try {
        await lib.execute("CREATE TABLE t(v)")
        await lib.execute(`INSERT INTO t VALUES(${probe})`)
        libBits = realBits(
          (await lib.execute("SELECT v FROM t")).rows[0].v as number,
        )
      } finally {
        lib.close()
      }
      if (stagingBits === libBits) {
        ctx.skip(
          "the local sqlite3 CLI and the libSQL driver agree on the probe literal; the parser divergence is version-dependent",
        )
        return
      }
      const dump = writeDump(
        dir,
        "reject.sql",
        `BEGIN;\nCREATE TABLE t(v);\nINSERT INTO t VALUES(${probe});\nCOMMIT;\n`,
      )
      const url = `file:${join(dir, "reject.db")}`
      const result = runRestore([dump, "--url", url])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("content mismatch in table t")
      expect(result.stderr).toContain(
        "target is partial and must be recreated empty before retrying",
      )
      // the table was created before the verification failed: partial
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT COUNT(*) AS c FROM t")
        expect(Number(rows.rows[0].c)).toBe(1)
      } finally {
        client.close()
      }
    },
  )

  test.skipIf(!sqlite3Available)(
    "copies 1000 x 9000-byte BLOBs (the review's fixture) with the cap applied before the fetch",
    () => {
      const dir = tempDir()
      const sql = [
        "BEGIN;",
        "CREATE TABLE t(v);",
        "INSERT INTO t SELECT zeroblob(9000) FROM (WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) SELECT x FROM n);",
        "COMMIT;",
        "",
      ].join("\n")
      const dump = writeDump(dir, "page.sql", sql)
      const url = `file:${join(dir, "page.db")}`
      const result = runRestore([dump, "--url", url], { timeout: 30_000 })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("restore ok: 1 tables, 1000 rows")
      // 1000 x 18000 representation bytes would be one 18 MiB page under
      // the old row-count-only paging; with the cap applied before the
      // fetch the copy packs 466 rows per default batch (466 x 9000 =
      // 4194000 <= 4 MiB; 467 would overflow): 466 + 466 + 68.
      const batchLines = result.stdout
        .split("\n")
        .filter((line) => line.startsWith("batch "))
      expect(batchLines).toHaveLength(3)
      for (const line of batchLines) {
        const bytes = Number(line.match(/\((\d+) bytes\)$/u)?.[1])
        expect(bytes).toBeLessThanOrEqual(DEFAULT_BATCH_BYTES)
      }
    },
  )
})

describe("rev-5 regressions", () => {
  test.skipIf(!sqlite3Available)(
    "restores a WITHOUT ROWID table with a composite primary key",
    async () => {
      const dir = tempDir()
      const dump = writeDump(
        dir,
        "without-rowid.sql",
        [
          "BEGIN;",
          "CREATE TABLE w(a TEXT, b INTEGER, v, PRIMARY KEY (a, b)) WITHOUT ROWID;",
          "INSERT INTO w VALUES('x', 2, 'two');",
          "INSERT INTO w VALUES('x', 1, 'one');",
          "INSERT INTO w VALUES('y', 1, 'three');",
          "COMMIT;",
          "",
        ].join("\n"),
      )
      const url = `file:${join(dir, "restored.db")}`
      const result = runRestore([dump, "--url", url])
      expect(result.stderr).toBe("")
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("restore ok: 1 tables, 3 rows")
      const client = createClient({ url })
      try {
        const rows = await client.execute("SELECT a, b, v FROM w ORDER BY a, b")
        expect(rows.rows.map((row) => [row.a, Number(row.b), row.v])).toEqual([
          ["x", 1, "one"],
          ["x", 2, "two"],
          ["y", 1, "three"],
        ])
      } finally {
        client.close()
      }
    },
  )

  test("sizes TEXT by its bytes, past a NUL and outside the BMP, like the hex it becomes", async () => {
    const client = createClient({ url: ":memory:" })
    try {
      await client.execute("CREATE TABLE t(v)")
      await client.execute(
        `INSERT INTO t VALUES ('${"\u{1F600}".repeat(3000)}'), (CAST(X'61006200' AS TEXT)), (X'00FF'), (NULL)`,
      )
      const rows = await client.execute(
        `SELECT ${sizeExpression("v")} AS estimate, length(hex(v)) AS hex FROM t ORDER BY rowid`,
      )
      for (const row of rows.rows) {
        expect(Number(row.estimate)).toBe(Number(row.hex))
      }
      expect(Number(rows.rows[0].estimate)).toBe(2 * 4 * 3000)
    } finally {
      client.close()
    }
  })

  test.skipIf(!sqlite3Available)(
    "a driver error on the target publishes its code, never the value it quotes",
    () => {
      const dir = tempDir()
      const canary = "driver-pii-canary@example.invalid"
      // The staging load ignores the CHECK, the target enforces it: the
      // libSQL message quotes the constraint, value included.
      const dump = writeDump(
        dir,
        "driver-canary.sql",
        [
          "PRAGMA ignore_check_constraints=ON;",
          "BEGIN;",
          `CREATE TABLE t(v CHECK (v <> '${canary}'));`,
          `INSERT INTO t VALUES('${canary}');`,
          "COMMIT;",
          "",
        ].join("\n"),
      )
      const result = runRestore([
        dump,
        "--url",
        `file:${join(dir, "restored.db")}`,
      ])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("SQLITE_CONSTRAINT")
      expect(result.stderr).toContain(
        "target is partial and must be recreated empty before retrying",
      )
      expect(result.stderr).not.toContain(canary)
      expect(result.stdout).not.toContain(canary)
    },
  )
})
