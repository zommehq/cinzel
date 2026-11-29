import { existsSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve, sep } from "node:path"
import { cycleState, todayIsoDate, weekOf } from "@/lib/cycle-fields"
import { createCycle, listCycles } from "@/server/commands/cycle"
import { createIssue, listIssues } from "@/server/commands/issue"
import { createLabel, listLabels } from "@/server/commands/label"
import type { AppDatabase } from "@/server/commands/types"
import {
  createTeam,
  createWorkspaceWithOwner,
  listTeams,
  listWorkspacesForUser,
  requireActor,
} from "@/server/commands/workspace"
import * as schema from "@/server/db/schema"

interface SqliteDriver {
  new (path: string): unknown
}

interface SqliteModule {
  Database: SqliteDriver
}

interface DrizzleModule {
  drizzle: (client: unknown, config: { schema: typeof schema }) => AppDatabase
}

interface AuthCrypto {
  hashPassword: (password: string) => Promise<string>
}

const require = createRequire(import.meta.url)

// Fail closed: the seed writes credentials, so it needs the local
// environment *and* the explicit flag; anything else (staging, production,
// an inherited flag in CI) is refused with a non-zero exit.
if (process.env.ENV !== "local") {
  console.error(
    `Seed refused: ENV must be "local" (got ${JSON.stringify(process.env.ENV ?? "")}).`,
  )
  process.exit(1)
}
if (process.env.CINZEL_ENABLE_DEV_AUTH_SEED !== "true") {
  console.error("Seed refused: set CINZEL_ENABLE_DEV_AUTH_SEED=true.")
  process.exit(1)
}

/**
 * The `file:` database of this checkout, and nothing else: the path must
 * already resolve inside the checkout, and after the symlink is followed
 * (`realpathSync`) it must still be inside the checkout, so a symlinked
 * `DATABASE_URL` cannot point the script at a database outside the local
 * sandbox.
 */
function findLocalSqlite(): string {
  const configured = process.env.DATABASE_URL?.trim()
  if (!configured?.startsWith("file:")) {
    throw new Error(
      "Seed refused: DATABASE_URL must be a file: URL (e.g. file:.data/cinzel-dev.db).",
    )
  }
  const path = resolve(process.cwd(), configured.slice("file:".length))
  const checkout = realpathSync(process.cwd())
  if (!path.startsWith(checkout + sep)) {
    throw new Error("Seed refused: the database file is outside this checkout.")
  }
  if (!existsSync(path)) {
    throw new Error(
      "Local database not found. Run bun run db:migrate:libsql first.",
    )
  }
  const resolved = realpathSync(path)
  if (!resolved.startsWith(checkout + sep)) {
    throw new Error("Seed refused: the database file is outside this checkout.")
  }
  return resolved
}

function openLocalDb(path: string): AppDatabase {
  if ("Bun" in globalThis) {
    // Unchecked cast: bun:sqlite ships no types in this project's tsconfig.
    const sqlite = require("bun:sqlite") as SqliteModule
    const orm = require("drizzle-orm/bun-sqlite") as DrizzleModule
    return orm.drizzle(new sqlite.Database(path), { schema })
  }
  // Unchecked cast: better-sqlite3 exports the constructor as module.exports.
  const BetterSqlite = require("better-sqlite3") as SqliteDriver
  const orm = require("drizzle-orm/better-sqlite3") as DrizzleModule
  return orm.drizzle(new BetterSqlite(path), { schema })
}

// Unchecked cast: better-auth/crypto has no exported types for this entrypoint.
const { hashPassword } = require("better-auth/crypto") as AuthCrypto

const configuredEmail = process.env.CINZEL_SEED_EMAIL?.trim()
const email = configuredEmail ? configuredEmail : "owner@cinzel.local"
const name = process.env.CINZEL_DEV_NAME ?? "Ada Lovelace"
const password = process.env.CINZEL_DEV_PASSWORD ?? "cinzel-dev-password"
const now = new Date()
const db = openLocalDb(findLocalSqlite())

// The pilot workspace (AGENTS.md "Workspace Pilot Decision", BR-WSP-013):
// four real teams, a starter label catalog and one active weekly cycle per
// team. Every step is find-or-create, so re-running adds what is missing
// (a database seeded before cycles existed gets its teams and cycles) and
// never duplicates what is there.
const workspaceName = "Acme Engineering"
const pilotTeams = [
  { key: "PLA", name: "Platform" },
  { key: "AIE", name: "AI Engineering" },
  { key: "PDS", name: "Product Design" },
  { key: "QAO", name: "QA/Ops" },
] as const
const pilotLabels = [
  { color: "red", name: "Bug" },
  { color: "blue", name: "Feature" },
  { color: "orange", name: "Tech debt" },
  { color: "purple", name: "Design" },
  { color: "gray", name: "Docs" },
] as const

const existing = await db.query.user.findFirst({
  where: (table, { eq }) => eq(table.email, email),
})
let userId = existing?.id
if (userId) {
  console.log(`User already exists: ${email}`)
} else {
  userId = "dev-owner"
  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name,
    role: "user",
    updatedAt: now,
  })
  console.log(`Created user ${email}`)
}
// The password credential is found-or-created on its own: a user created
// by another provider, or a seed interrupted after `user`, still gets a
// working password login. The password itself is never printed.
const ownerId = userId
const credential = await db.query.account.findFirst({
  where: (table, { and, eq }) =>
    and(eq(table.userId, ownerId), eq(table.providerId, "credential")),
})
if (credential) {
  console.log("Password credential already exists")
} else {
  await db.insert(schema.account).values({
    accountId: userId,
    createdAt: now,
    id: `acc-${userId}`,
    issuer: "local:credential",
    password: await hashPassword(password),
    providerId: "credential",
    updatedAt: now,
    userId,
  })
  console.log(
    "Created password credential (CINZEL_DEV_PASSWORD or the default)",
  )
}

const owned = (await listWorkspacesForUser(db, userId)).find(
  (row) => row.name === workspaceName && row.role === "owner",
)
let workspaceId = owned?.id
if (workspaceId) {
  console.log(`Workspace already exists: ${workspaceName}`)
} else {
  const created = await createWorkspaceWithOwner(db, {
    now,
    teamKey: pilotTeams[0].key,
    teamName: pilotTeams[0].name,
    userId,
    workspaceName,
  })
  workspaceId = created.workspaceId
  console.log(`Created workspace ${workspaceName}`)
}
const actor = await requireActor(db, { userId, workspaceId })

const teams = (await listTeams(db, actor)).map((row) => ({
  id: row.id,
  key: row.key,
}))
for (const pilot of pilotTeams) {
  if (teams.some((row) => row.key === pilot.key)) continue
  const created = await createTeam(db, { actor, now, ...pilot })
  teams.push({ id: created.id, key: created.key })
  console.log(`Created team ${pilot.key} ${pilot.name}`)
}

const labels = await listLabels(db, actor, { includeArchived: true })
for (const pilot of pilotLabels) {
  const taken = labels.some(
    (row) => row.name.toLowerCase() === pilot.name.toLowerCase(),
  )
  if (taken) continue
  await createLabel(db, { actor, now, ...pilot })
  console.log(`Created label ${pilot.name}`)
}

const today = todayIsoDate(now)
for (const row of teams) {
  const cycles = await listCycles(db, { actor, teamId: row.id })
  if (cycles.some((cycle) => cycleState(cycle, today) === "active")) continue
  const created = await createCycle(db, {
    actor,
    now,
    teamId: row.id,
    ...weekOf(today),
  })
  console.log(
    `Created cycle ${row.key} #${created.number} (${created.startDate} → ${created.endDate})`,
  )
}

const platform = teams.find((row) => row.key === pilotTeams[0].key)
if (platform) {
  const issues = await listIssues(
    db,
    actor,
    { team: platform.id },
    { limit: 1 },
  )
  if (issues.length === 0) {
    await createIssue(db, {
      actor,
      now,
      teamId: platform.id,
      title: "Persistir chrome Linear no slice D1",
    })
    console.log("Created the first Platform issue")
  }
}
console.log(`Seed done for ${email}`)
