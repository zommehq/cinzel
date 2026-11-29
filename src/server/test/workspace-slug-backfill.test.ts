import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { migrationStatements } from "./memory-db"

/**
 * Migration 0030 backfills the `slug` of the workspaces that existed
 * before it: this test applies 0000–0029 to a scratch database, seeds the
 * named cases of the DJA-290 decision, runs 0030, and asserts the slugs —
 * the SQL transform is plain (no NFD), so accented names fall back to
 * `ws-<8 of the id>`, as do reserved names and duplicate names.
 */

type Row = { id: string; name: string; slug: string | null }

function migrationSql(excludingPrefix: string): string {
  const dir = join(process.cwd(), "drizzle")
  return readdirSync(dir)
    .filter(
      (name) => name.endsWith(".sql") && !name.startsWith(excludingPrefix),
    )
    .sort()
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n")
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(";\n")
}

const ids = [
  "aaaaaaaa-0000-4000-8000-000000000001",
  "bbbbbbbb-0000-4000-8000-000000000002",
  "cccccccc-0000-4000-8000-000000000003",
  "dddddddd-0000-4000-8000-000000000004",
  "eeeeeeee-0000-4000-8000-000000000005",
  "ffffffff-0000-4000-8000-000000000006",
  "11111111-0000-4000-8000-000000000007",
  "99998888-0000-4000-8000-000000000098",
  "99999999-0000-4000-8000-000000000099",
  "77777777-0000-4000-8000-000000000010",
]

const cases: Array<{ id: string; name: string; slug: string }> = [
  { id: ids[0], name: "ada", slug: "ada" },
  { id: ids[1], name: "Acme", slug: "acme" },
  {
    id: ids[2],
    name: "Acme Engineering",
    slug: "acme-engineering",
  },
  {
    id: ids[3],
    name: "Produtos & Serviços",
    slug: `ws-${ids[3].slice(0, 8)}`,
  },
  { id: ids[4], name: "Issues", slug: `ws-${ids[4].slice(0, 8)}` },
  { id: ids[5], name: "Same Name", slug: `ws-${ids[5].slice(0, 8)}` },
  { id: ids[6], name: "Same Name", slug: `ws-${ids[6].slice(0, 8)}` },
  // The name itself is a slug-shaped `ws-…` value: the first pass keeps it,
  // so the fallback of the next row (id 99999999-…) must not reuse it.
  { id: ids[7], name: "ws-99999999", slug: "ws-99999999" },
  {
    id: ids[8],
    name: "Issues",
    slug: `ws-${ids[8].slice(0, 12)}`,
  },
  // `health` is reserved (server/index.ts answers /health before the app),
  // so the name falls back to the id even though it is slug-shaped.
  { id: ids[9], name: "Health", slug: `ws-${ids[9].slice(0, 8)}` },
]

const timestamp = 1_790_000_000_000

test("0030 backfills the slugs of the existing workspaces", () => {
  const Database = require("better-sqlite3") as typeof import("better-sqlite3")
  const sqlite = new Database(":memory:")
  sqlite.exec("pragma foreign_keys = on")
  sqlite.exec(migrationSql("0030"))
  try {
    const insert = sqlite.prepare(
      `INSERT INTO \`workspace\` (\`id\`, \`name\`, \`description\`, \`createdAt\`, \`updatedAt\`)
       VALUES (?, ?, '', ?, ?)`,
    )
    for (const row of cases) {
      insert.run(row.id, row.name, timestamp, timestamp)
    }

    const sql = readFileSync(
      join(process.cwd(), "drizzle", "0030_workspace_slug.sql"),
      "utf8",
    )
    for (const statement of migrationStatements(sql)) {
      sqlite.exec(statement)
    }

    const rows: Row[] = sqlite
      .prepare("SELECT `id`, `name`, `slug` FROM `workspace`")
      .all() as Row[]
    expect(rows).toHaveLength(cases.length)
    for (const expected of cases) {
      const row = rows.find((candidate) => candidate.id === expected.id)
      expect(row?.slug, `${expected.name}`).toBe(expected.slug)
    }

    // No slug may be NULL, and the unique index refuses a second row with
    // a taken slug (the index the read-then-write race of
    // createWorkspaceWithOwner relies on).
    expect(
      sqlite
        .prepare("SELECT count(*) AS n FROM `workspace` WHERE `slug` IS NULL")
        .get(),
    ).toEqual({ n: 0 })
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'workspace_slug_unique'",
        )
        .get(),
    ).toBeDefined()
    expect(
      sqlite
        .prepare("SELECT DISTINCT `slug` FROM `workspace`")
        .all()
        .map((row) => (row as { slug: string }).slug),
    ).toHaveLength(cases.length)
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO \`workspace\` (\`id\`, \`name\`, \`description\`, \`createdAt\`, \`updatedAt\`, \`slug\`)
           VALUES (?, 'Acme Copy', '', ?, ?, 'acme')`,
        )
        .run("zzzzzzzz-0000-4000-8000-000000000008", timestamp, timestamp),
    ).toThrow(/UNIQUE/)
  } finally {
    sqlite.close()
  }
})

test("0030 keeps the id fallback unique when names take its shorter tiers", () => {
  const Database = require("better-sqlite3") as typeof import("better-sqlite3")
  const sqlite = new Database(":memory:")
  sqlite.exec("pragma foreign_keys = on")
  sqlite.exec(migrationSql("0030"))
  try {
    const victim = "99999999-0000-4000-8000-000000000099"
    const squatters = [
      "ws-99999999",
      "ws-99999999-000",
      "ws-99999999000040008000000000000099",
    ]
    const insert = sqlite.prepare(
      `INSERT INTO \`workspace\` (\`id\`, \`name\`, \`description\`, \`createdAt\`, \`updatedAt\`)
       VALUES (?, ?, '', ?, ?)`,
    )
    squatters.forEach((name, index) => {
      insert.run(
        `0000000${index}-0000-4000-8000-00000000000${index}`,
        name,
        timestamp,
        timestamp,
      )
    })
    insert.run(victim, "Issues", timestamp, timestamp)

    const sql = readFileSync(
      join(process.cwd(), "drizzle", "0030_workspace_slug.sql"),
      "utf8",
    )
    for (const statement of migrationStatements(sql)) {
      sqlite.exec(statement)
    }

    const slugs = sqlite
      .prepare("SELECT `name`, `slug` FROM `workspace` ORDER BY `name`")
      .all() as Array<{ name: string; slug: string }>
    expect(slugs.find((row) => row.name === "Issues")?.slug).toBe(
      `ws-${victim}`,
    )
    for (const name of squatters) {
      expect(slugs.find((row) => row.name === name)?.slug).toBe(name)
    }
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'workspace_slug_unique'",
        )
        .get(),
    ).toBeDefined()
  } finally {
    sqlite.close()
  }
})
