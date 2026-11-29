import { type SQL, sql } from "drizzle-orm"
import type { BatchItem, BatchResponse } from "drizzle-orm/batch"
import type { SQLiteTable } from "drizzle-orm/sqlite-core"
import type { AppDatabase } from "@/server/commands/types"

export type AtomicStatement = BatchItem<"sqlite">

/**
 * A raw SQL statement (usually DDL) that runs at the position of the item in
 * the batch: on the async drivers `db.run` yields the lazy `SQLiteRaw` the
 * batch executes in place, and on the sync drivers it runs right where the
 * fallback loop reaches it, inside the `begin`/`commit`.
 */
export interface DeferredSql {
  deferredSql: SQL
}

export function deferredSql(query: SQL): DeferredSql {
  return { deferredSql: query }
}

function isDeferredSql(
  item: AtomicStatement | DeferredSql,
): item is DeferredSql {
  return typeof item === "object" && item !== null && "deferredSql" in item
}

/** One transaction at a time per in-memory connection (D1 serializes itself). */
const queues = new WeakMap<object, Promise<unknown>>()

/**
 * Runs the statements as one unit. D1 exposes `batch` (one transaction, all
 * or nothing, no `BEGIN`); the in-memory drivers behind the tests have no
 * `batch`, so the same statements run between `BEGIN` and `COMMIT` on their
 * single connection, queued so concurrent callers never nest transactions.
 * Either way a failing statement leaves nothing behind — DDL items included:
 * a `DeferredSql` runs at its position, inside the same transaction, and
 * rolls back with the rest.
 */
export function runAtomic<
  T extends readonly [AtomicStatement, ...AtomicStatement[]],
>(db: AppDatabase, statements: T): Promise<BatchResponse<T>>
export function runAtomic(
  db: AppDatabase,
  statements: readonly (AtomicStatement | DeferredSql)[],
): Promise<unknown[]>
export async function runAtomic(
  db: AppDatabase,
  statements: readonly (AtomicStatement | DeferredSql)[],
): Promise<unknown[]> {
  const batchable = db as unknown as {
    batch?: (items: readonly AtomicStatement[]) => Promise<unknown[]>
  }
  if (typeof batchable.batch === "function") {
    // `db.run` on the async drivers answers a lazy `SQLiteRaw`, a valid
    // batch item; the sync drivers have no `batch`, so this branch never
    // sees them. The assertion is why the union type is kept local.
    return batchable.batch(
      statements.map((item) =>
        isDeferredSql(item)
          ? (db.run(item.deferredSql) as AtomicStatement)
          : item,
      ),
    )
  }
  const previous = queues.get(db) ?? Promise.resolve()
  const run = previous.then(async () => {
    await db.run(sql`begin`)
    try {
      const results: unknown[] = []
      for (const statement of statements) {
        results.push(
          isDeferredSql(statement)
            ? await db.run(statement.deferredSql)
            : await statement,
        )
      }
      await db.run(sql`commit`)
      return results
    } catch (error) {
      await db.run(sql`rollback`)
      throw error
    }
  })
  queues.set(
    db,
    run.catch(() => undefined),
  )
  return run
}

/**
 * `INSERT … SELECT <row> FROM <from> WHERE <where>`: the row only lands when
 * `where` still holds at the moment the batch reaches it. `row` keys must
 * follow the table definition order (drizzle maps them positionally); values
 * may be literals or column references of `from`.
 */
export function insertWhen<T extends SQLiteTable>(
  db: AppDatabase,
  table: T,
  row: Record<string, unknown>,
  from: SQLiteTable,
  where: SQL,
) {
  const values = Object.values(row).map((value) =>
    value instanceof Date ? value.getTime() : value,
  )
  return db.insert(table).select(
    sql`select ${sql.join(
      values.map((value) => sql`${value}`),
      sql`, `,
    )} from ${from} where ${where}`,
  )
}

/**
 * True for the SQLite/D1 error raised when a UNIQUE index refuses a write.
 * Drizzle wraps driver errors, so the chain of `cause`s is inspected too.
 */
export function isUniqueViolation(error: unknown, indexName?: string) {
  let current: unknown = error
  for (let depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (
      current.message.includes("UNIQUE constraint failed") &&
      (indexName === undefined || current.message.includes(indexName))
    ) {
      return true
    }
    current = current.cause
  }
  return false
}
