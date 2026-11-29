/**
 * `runAtomic` with `deferredSql` items, on both drivers the command layer
 * can see: the in-memory sync database (no `batch`, the `begin`/`commit`
 * fallback) and a libsql database on a temporary file (the real async
 * driver with `batch`). SQLite DDL is transactional, so a deferred `create
 * table` must roll back with a failing batch.
 *
 * Also covers the sync-driver queue (concurrent callers serialize on one
 * connection; a failing batch leaves the queue usable), `insertWhen`
 * (guard true/false, evaluated at the batch position, column references and
 * `Date` values, table-definition order) and `isUniqueViolation` (direct
 * and nested UNIQUE errors, the index filter, non-Error values, the depth
 * limit, a real driver refusal on both drivers).
 */
import { and, eq, type SQL, sql } from "drizzle-orm"
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { describe, expect, test } from "vitest"
import { createLocalLibsqlDb } from "@/server/test/local-libsql-db"
import { createMemoryDb } from "@/server/test/memory-db"
import {
  deferredSql,
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "./transaction"

const drivers = ["sqlite", "libsql"] as const

const probe = sqliteTable("cin99_probe", {
  a: text("a").notNull(),
  b: text("b").notNull(),
})

const cin104Src = sqliteTable("cin104_src", {
  id: text("id").primaryKey(),
  a: text("a").notNull(),
  live: integer("live").notNull(),
})

const cin104Dst = sqliteTable("cin104_dst", {
  a: text("a").notNull(),
  b: text("b").notNull(),
  at: integer("at").notNull(),
})

async function makeDb(driver: (typeof drivers)[number]) {
  if (driver === "sqlite") {
    return { close: () => undefined, db: createMemoryDb() }
  }
  return createLocalLibsqlDb()
}

/**
 * Rows changed by a batch answer, on either driver: the sync driver
 * answers `{ changes }`, the libsql driver `{ rowsAffected }`.
 */
function changed(value: unknown): number {
  const result = value as { changes?: number; rowsAffected?: number }
  if (typeof result.rowsAffected === "number") return result.rowsAffected
  return result.changes ?? 0
}

describe("runAtomic with deferredSql", () => {
  test.each(drivers)(
    "%s: a deferredSql that is never passed to runAtomic does not execute",
    async (driver) => {
      const { db, close } = await makeDb(driver)
      try {
        deferredSql(sql.raw("create table cin99_probe (a)"))
        const rows = await db.all<{ name: string }>(
          sql`select name from sqlite_master
            where type = 'table' and name = 'cin99_probe'`,
        )
        expect(rows).toEqual([])
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "%s: a failing batch rolls back its DDL items with the rest",
    async (driver) => {
      const { db, close } = await makeDb(driver)
      try {
        await expect(
          runAtomic(db, [
            deferredSql(sql.raw("create table cin99_probe (a text, b text)")),
            db.insert(probe).values({ a: "x", b: "1" }),
            deferredSql(sql.raw("insert into cin99_missing (a) values ('x')")),
          ]),
        ).rejects.toThrow()
        const rows = await db.all<{ name: string }>(
          sql`select name from sqlite_master
            where type = 'table' and name = 'cin99_probe'`,
        )
        expect(rows).toEqual([])
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "%s: a successful batch applies the items in order and answers at their positions",
    async (driver) => {
      const { db, close } = await makeDb(driver)
      try {
        const results = await runAtomic(db, [
          deferredSql(
            sql.raw(
              "create table cin99_probe (a text not null, b text not null)",
            ),
          ),
          db.insert(probe).values({ a: "x", b: "1" }),
          // Reads the row written by the item above: it inserts only when
          // the builder ran first, so the answer also proves the order.
          deferredSql(
            sql.raw(
              "insert into cin99_probe (a, b) select 'y', b from cin99_probe where a = 'x'",
            ),
          ),
          deferredSql(sql`select a, b from cin99_probe order by a`),
        ])
        // One answer per item, at the item's position: the DDL changed
        // nothing, each insert changed one row, the select changed nothing.
        expect(results).toHaveLength(4)
        expect(changed(results[0])).toBe(0)
        expect(changed(results[1])).toBe(1)
        expect(changed(results[2])).toBe(1)
        expect(changed(results[3])).toBe(0)
        const rows = await db.all<{ a: string; b: string }>(
          sql`select a, b from cin99_probe order by a`,
        )
        expect(rows).toEqual([
          { a: "x", b: "1" },
          { a: "y", b: "1" },
        ])
      } finally {
        close()
      }
    },
  )
})

/**
 * A `returning()` answer, on either driver: the sync driver answers the
 * rows directly, the libsql driver `{ rows, rowsAffected }`.
 */
function returnedRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return (value as { rows: unknown[] }).rows ?? []
}

describe("runAtomic queue (sync driver)", () => {
  test("two concurrent batches serialize on the queue and both persist", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    await db.run(
      sql`create table cin104_dst (a text not null, b text not null, at integer not null)`,
    )
    const first = runAtomic(db, [
      db.insert(cin104Dst).values({ a: "first", b: "1", at: 0 }),
    ])
    const second = runAtomic(db, [
      db.insert(cin104Dst).values({ a: "second", b: "2", at: 0 }),
    ])
    try {
      await Promise.all([first, second])
      const rows = await db.all<{ a: string }>(
        sql`select a from cin104_dst order by a`,
      )
      expect(rows).toEqual([{ a: "first" }, { a: "second" }])
      // The driver's own query log proves the serialization: exactly two
      // transactions, and the second `begin` only after the first
      // `commit` — a second `begin` inside an open transaction would be
      // refused by the driver.
      const indexes = (needle: string) =>
        queries
          .map((query, index) => (query.toLowerCase() === needle ? index : -1))
          .filter((index) => index >= 0)
      const begins = indexes("begin")
      const commits = indexes("commit")
      expect(begins).toHaveLength(2)
      expect(commits).toHaveLength(2)
      expect(begins[1]).toBeGreaterThan(commits[0])
    } finally {
      // `:memory:`; nothing to close beyond the dropped reference.
      queries.length = 0
    }
  })

  test("a failing batch leaves the queue usable for the next caller", async () => {
    const db = createMemoryDb()
    await db.run(
      sql`create table cin104_dst (a text not null, b text not null, at integer not null)`,
    )
    const failing = runAtomic(db, [
      db.insert(cin104Dst).values({ a: "gone", b: "2", at: 0 }),
      deferredSql(sql.raw("insert into cin104_missing (a) values ('x')")),
    ])
    const good = runAtomic(db, [
      db.insert(cin104Dst).values({ a: "ok", b: "1", at: 0 }),
    ])
    const [failingState, goodState] = await Promise.allSettled([failing, good])
    expect(failingState.status).toBe("rejected")
    expect(goodState.status).toBe("fulfilled")
    // The failed batch rolled back its own write; the queued batch landed.
    const rows = await db.all<{ a: string }>(
      sql`select a from cin104_dst order by a`,
    )
    expect(rows).toEqual([{ a: "ok" }])
    // A third, sequential batch still works on the same connection.
    await runAtomic(db, [
      db.insert(cin104Dst).values({ a: "ok2", b: "3", at: 0 }),
    ])
    const after = await db.all<{ a: string }>(
      sql`select a from cin104_dst order by a`,
    )
    expect(after).toEqual([{ a: "ok" }, { a: "ok2" }])
  })
})

describe("insertWhen", () => {
  async function seedSrc(driver: (typeof drivers)[number]) {
    const { db, close } = await makeDb(driver)
    await db.run(
      sql`create table cin104_src (id text primary key, a text not null, live integer not null)`,
    )
    await db.run(
      sql`create table cin104_dst (a text not null, b text not null, at integer not null)`,
    )
    await db.insert(cin104Src).values({ a: "one", id: "s1", live: 1 })
    await db.insert(cin104Src).values({ a: "two", id: "s2", live: 0 })
    return { close, db }
  }

  test.each(drivers)(
    "%s: the row lands only when the guard holds, values mapped by table order",
    async (driver) => {
      const { db, close } = await seedSrc(driver)
      try {
        const now = new Date("2026-11-06T12:00:00.000Z")
        // `row` keys follow the `cin104_dst` definition order (a, b, at);
        // `a` is a column reference of the source table, `at` a Date.
        const results = await runAtomic(db, [
          insertWhen(
            db,
            cin104Dst,
            { a: cin104Src.a, b: "fixed", at: now },
            cin104Src,
            and(eq(cin104Src.id, "s1"), eq(cin104Src.live, 1)) as SQL,
          ).returning({ a: cin104Dst.a, at: cin104Dst.at }),
          insertWhen(
            db,
            cin104Dst,
            { a: cin104Src.a, b: "fixed", at: now },
            cin104Src,
            and(eq(cin104Src.id, "s2"), eq(cin104Src.live, 1)) as SQL,
          ).returning({ a: cin104Dst.a, at: cin104Dst.at }),
        ])
        // First item: the guard held — the column reference copied `a`
        // from the source row and the Date landed as its real timestamp.
        expect(returnedRows(results[0])).toEqual([
          { a: "one", at: now.getTime() },
        ])
        // Second item: the guard did not hold — nothing landed.
        expect(returnedRows(results[1])).toEqual([])
        const rows = await db.all<{ a: string; at: number; b: string }>(
          sql`select a, b, at from cin104_dst order by a`,
        )
        expect(rows).toEqual([{ a: "one", at: now.getTime(), b: "fixed" }])
      } finally {
        close()
      }
    },
  )

  test.each(drivers)(
    "%s: the guard is evaluated when the batch reaches the item",
    async (driver) => {
      const { db, close } = await seedSrc(driver)
      try {
        const now = new Date("2026-11-06T12:30:00.000Z")
        // An earlier statement of the same batch turns the guard off, so
        // the insert must not land — even though the guard held before.
        const flipped = await runAtomic(db, [
          db.update(cin104Src).set({ live: 0 }).where(eq(cin104Src.id, "s1")),
          insertWhen(
            db,
            cin104Dst,
            { a: cin104Src.a, b: "late", at: now },
            cin104Src,
            and(eq(cin104Src.id, "s1"), eq(cin104Src.live, 1)) as SQL,
          ).returning({ b: cin104Dst.b }),
        ])
        expect(returnedRows(flipped[1])).toEqual([])
        // Control: the same guard, untouched, still lands.
        await db.insert(cin104Src).values({ a: "three", id: "s3", live: 1 })
        const control = await runAtomic(db, [
          insertWhen(
            db,
            cin104Dst,
            { a: cin104Src.a, b: "late", at: now },
            cin104Src,
            and(eq(cin104Src.id, "s3"), eq(cin104Src.live, 1)) as SQL,
          ).returning({ b: cin104Dst.b }),
        ])
        expect(returnedRows(control[0])).toEqual([{ b: "late" }])
        const rows = await db.all<{ b: string }>(
          sql`select b from cin104_dst order by b`,
        )
        expect(rows).toEqual([{ b: "late" }])
      } finally {
        close()
      }
    },
  )
})

describe("isUniqueViolation", () => {
  test("a direct UNIQUE error is a unique violation", () => {
    expect(
      isUniqueViolation(new Error("UNIQUE constraint failed: cin104_dst.a")),
    ).toBe(true)
  })

  test("a non-UNIQUE error is not", () => {
    expect(isUniqueViolation(new Error("no such table: cin104_missing"))).toBe(
      false,
    )
  })

  test("a UNIQUE error nested in the cause chain is found", () => {
    const failure = new Error("driver: write failed", {
      cause: new Error("UNIQUE constraint failed: cin104_dst.a"),
    })
    expect(isUniqueViolation(failure)).toBe(true)
  })

  test("a requested index name must appear in the message", () => {
    const failure = new Error(
      "UNIQUE constraint failed: issue_subscription_workspace_state_unique",
    )
    expect(
      isUniqueViolation(failure, "issue_subscription_workspace_state_unique"),
    ).toBe(true)
    expect(isUniqueViolation(failure, "some_other_idx")).toBe(false)
  })

  test("non-Error values are never a unique violation", () => {
    expect(isUniqueViolation("UNIQUE constraint failed: cin104_dst.a")).toBe(
      false,
    )
    expect(isUniqueViolation(null)).toBe(false)
    expect(isUniqueViolation(undefined)).toBe(false)
    expect(isUniqueViolation(42)).toBe(false)
  })

  test("the cause chain is inspected through depth 4, not 5", () => {
    let failure: Error = new Error("UNIQUE constraint failed: cin104_dst.a")
    for (let depth = 0; depth < 4; depth += 1) {
      failure = new Error(`wrapper ${depth}`, { cause: failure })
    }
    expect(isUniqueViolation(failure)).toBe(true)
    const oneDeeper = new Error("wrapper 5", { cause: failure })
    expect(isUniqueViolation(oneDeeper)).toBe(false)
  })

  test.each(drivers)(
    "%s: a real unique refusal from the driver is a unique violation",
    async (driver) => {
      const { db, close } = await makeDb(driver)
      try {
        await db.run(sql`create table cin104_unique (a text not null, b text)`)
        await db.run(
          sql`create unique index cin104_unique_a_idx on cin104_unique (a)`,
        )
        await db.run(sql`insert into cin104_unique (a, b) values ('x', '1')`)
        let failure: unknown
        try {
          await db.run(sql`insert into cin104_unique (a, b) values ('x', '2')`)
        } catch (error) {
          failure = error
        }
        expect(failure).toBeInstanceOf(Error)
        expect(isUniqueViolation(failure)).toBe(true)
        // The driver names the table and column, not the index.
        expect(isUniqueViolation(failure, "cin104_unique_a_idx")).toBe(false)
      } finally {
        close()
      }
    },
  )
})
