import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import type { WorkspaceRole } from "@/lib/roles"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { AppDatabase } from "@/server/commands/types"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import { generateId } from "@/server/db/id"
import * as schema from "@/server/db/schema"

const require = createRequire(import.meta.url)

export function loadMigrationSql(upToPrefix?: string): string {
  const dir = join(process.cwd(), "drizzle")
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    // Zero-padded four-digit prefixes compare lexicographically: "0007" is
    // everything from `0000_init` through `0007_cycle`.
    .filter((name) => !upToPrefix || name.slice(0, 4) <= upToPrefix)
  return files
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n")
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(";\n")
}

/** Everything from the named migration on (inclusive). */
export function loadMigrationSqlSince(sincePrefix: string): string {
  const dir = join(process.cwd(), "drizzle")
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql") && name.slice(0, 4) >= sincePrefix)
    .sort()
  return files
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n")
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(";\n")
}

/** The statements of one migration file, comments and breakpoints stripped. */
export function migrationStatements(sql: string): string[] {
  return sql
    .split("--> statement-breakpoint")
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

export type MemoryDbOptions = {
  /** Receives every SQL statement drizzle runs; lets a test count queries. */
  onQuery?: (query: string) => void
}

export function createMemoryDb(options?: MemoryDbOptions): AppDatabase {
  const sql = loadMigrationSql()
  const logger = options?.onQuery
    ? { logQuery: (query: string) => options.onQuery?.(query) }
    : undefined
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    const { Database } = require("bun:sqlite") as {
      Database: new (path: string) => { exec: (value: string) => void }
    }
    const { drizzle } = require("drizzle-orm/bun-sqlite") as {
      drizzle: (
        client: unknown,
        config: { logger?: typeof logger; schema: typeof schema },
      ) => unknown
    }
    const sqlite = new Database(":memory:")
    // D1 (and better-sqlite3 below) enforce foreign keys; bun:sqlite leaves
    // them off unless asked, which would hide a missing cascade.
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(sql)
    return drizzle(sqlite, { logger, schema }) as AppDatabase
  }
  const Database = require("better-sqlite3") as typeof import("better-sqlite3")
  const { drizzle } =
    require("drizzle-orm/better-sqlite3") as typeof import("drizzle-orm/better-sqlite3")
  const sqlite = new Database(":memory:")
  sqlite.exec(sql)
  return drizzle(sqlite, { logger, schema }) as AppDatabase
}

export interface FileDb {
  db: AppDatabase
  /** Closes this handle's sqlite connection; the file stays on disk. */
  close: () => void
}

/**
 * A real file-backed sqlite handle, independent of every other handle the
 * test opens. `createMemoryDb` stays `:memory:`; this factory exists for
 * the production identity shape of the Node/EdgeR provider, where
 * `client.libsql.ts` builds a fresh client per request and
 * `env.DATABASE_URL` is what ties the requests to one database — distinct
 * real clients over the same file. The first handle of a path applies the
 * migrations; the handles that follow pass `skipMigrations`.
 */
export function createFileDb(
  path: string,
  options?: { skipMigrations?: boolean },
): FileDb {
  const sql = options?.skipMigrations ? "" : loadMigrationSql()
  type RawSqlite = { close: () => void; exec: (value: string) => void }
  let raw: RawSqlite
  let makeDb: (client: unknown, config: { schema: unknown }) => AppDatabase
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    const { Database } = require("bun:sqlite") as {
      Database: new (path: string) => RawSqlite
    }
    raw = new Database(path)
    makeDb = (
      require("drizzle-orm/bun-sqlite") as {
        drizzle: (c: unknown, cfg: { schema: unknown }) => AppDatabase
      }
    ).drizzle
  } else {
    raw = new (
      require("better-sqlite3") as unknown as new (
        path: string,
      ) => RawSqlite
    )(path)
    makeDb = (
      require("drizzle-orm/better-sqlite3") as {
        drizzle: (c: unknown, cfg: { schema: unknown }) => AppDatabase
      }
    ).drizzle
  }
  raw.exec("pragma foreign_keys = on")
  if (sql) raw.exec(sql)
  const db = makeDb(raw, { schema })
  return { close: () => raw.close(), db }
}

/**
 * Runs `interleave` right before the command's first atomic batch begins
 * (`runAtomic` opens it with `db.run(begin)`), so a test can slip a
 * concurrent write between a command's reads and its guarded batch.
 */
export function beforeFirstBatch(
  db: AppDatabase,
  interleave: () => Promise<void>,
): AppDatabase {
  let interleaved = false
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<typeof db.run>) => {
        if (!interleaved) {
          interleaved = true
          await interleave()
        }
        return db.run(...args)
      }
    },
  }) as AppDatabase
}

export async function seedOwner(
  db: AppDatabase,
  input?: { email?: string; name?: string; now?: Date },
) {
  const now = input?.now ?? new Date()
  const userId = generateId()
  await db.insert(schema.user).values({
    createdAt: now,
    email: input?.email ?? `owner-${userId.slice(0, 8)}@cinzel.local`,
    emailVerified: true,
    id: userId,
    name: input?.name ?? "Owner",
    role: "user",
    updatedAt: now,
  })
  const created = await createWorkspaceWithOwner(db, {
    now,
    teamKey: "PLA",
    teamName: "Platform",
    userId,
    workspaceName: "Acme Engineering",
  })
  const actor: WorkspaceActor = {
    email: input?.email ?? `owner-${userId.slice(0, 8)}@cinzel.local`,
    kind: "human",
    role: "owner",
    userId,
    workspaceId: created.workspaceId,
  }
  return {
    actor,
    teamId: created.teamId,
    userId,
    workspaceId: created.workspaceId,
  }
}

/**
 * A user already inside `workspaceId` with the given role, bypassing the
 * invite flow so role and permission tests do not depend on it.
 */
export async function seedMember(
  db: AppDatabase,
  input: {
    email?: string
    name?: string
    now?: Date
    role: WorkspaceRole
    workspaceId: string
  },
) {
  const now = input.now ?? new Date()
  const userId = generateId()
  const email = input.email ?? `member-${userId.slice(0, 8)}@cinzel.local`
  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name: input.name ?? "Member",
    role: "user",
    updatedAt: now,
  })
  await db.insert(schema.workspaceMembership).values({
    createdAt: now,
    email,
    id: generateId(),
    role: input.role,
    updatedAt: now,
    userId,
    workspaceId: input.workspaceId,
  })
  const actor: WorkspaceActor = {
    email,
    kind: "human",
    role: input.role,
    userId,
    workspaceId: input.workspaceId,
  }
  return { actor, email, userId }
}

export async function seedOutsider(
  db: AppDatabase,
  input?: { email?: string; now?: Date },
) {
  const now = input?.now ?? new Date()
  const userId = generateId()
  const email = input?.email ?? `out-${userId.slice(0, 8)}@cinzel.local`
  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name: "Outsider",
    role: "user",
    updatedAt: now,
  })
  return { email, userId }
}
