/**
 * Scratch seed for the `/issues` SSR measurement (brief T213149).
 *
 *   rm -f /tmp/issue-list-measure.db*
 *   ENV=local DATABASE_URL=file:/tmp/issue-list-measure.db \
 *     bun scripts/seed-measure-issues.ts
 *
 * Migrates a fresh scratch file database, then creates one owner user, one
 * workspace with one team, four projects, five labels and 200 issues in
 * that single team (deterministic mix of status, priority, assignee, due
 * date, estimate, project and labels). It never touches a real database:
 * the URL must be a local `file:` path, and the user/workspace are
 * find-or-created so a re-run on the same file is idempotent.
 */
import { createRequire } from "node:module"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createIssue, listIssues } from "@/server/commands/issue"
import { createLabel, listLabels } from "@/server/commands/label"
import { createProject, listProjects } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import {
  createWorkspaceWithOwner,
  listTeams,
  listWorkspacesForUser,
} from "@/server/commands/workspace"
import * as schema from "@/server/db/schema"
import { migrateLibsql } from "./migrate-libsql"

interface SqliteModule {
  Database: new (path: string) => unknown
}

interface DrizzleModule {
  drizzle: (client: unknown, config: { schema: typeof schema }) => AppDatabase
}

const require = createRequire(import.meta.url)

if (process.env.ENV !== "local") {
  console.error(
    `Seed refused: ENV must be "local" (got ${JSON.stringify(process.env.ENV ?? "")}).`,
  )
  process.exit(1)
}
const url = process.env.DATABASE_URL ?? ""
if (!url.startsWith("file:")) {
  console.error("Seed refused: DATABASE_URL must be a local file: path.")
  process.exit(1)
}

const counts = await migrateLibsql(process.env)
console.log(`migrate: applied=${counts.applied} skipped=${counts.skipped}`)

// Unchecked cast: bun:sqlite ships no types in this project's tsconfig.
const sqlite = require("bun:sqlite") as SqliteModule
const orm = require("drizzle-orm/bun-sqlite") as DrizzleModule
const db = orm.drizzle(new sqlite.Database(url.replace(/^file:/, "")), {
  schema,
})

// Unchecked cast: better-auth/crypto has no exported types for this entrypoint.
const { hashPassword } = require("better-auth/crypto") as {
  hashPassword: (password: string) => Promise<string>
}

const email = "measure@cinzel.local"
const password = "cinzel-measure-password"
const now = new Date()
const workspaceName = "Measure Workspace"

const existing = await db.query.user.findFirst({
  where: (table, { eq }) => eq(table.email, email),
})
let userId = existing?.id
if (userId) {
  console.log(`User already exists: ${email}`)
} else {
  userId = "measure-owner"
  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name: "Measure",
    role: "user",
    updatedAt: now,
  })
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
  console.log(`Created user ${email}`)
}
const ownerId = userId

const owned = (await listWorkspacesForUser(db, ownerId)).find(
  (row) => row.name === workspaceName && row.role === "owner",
)
const workspaceId =
  owned?.id ??
  (
    await createWorkspaceWithOwner(db, {
      now,
      teamKey: "MSR",
      teamName: "Measure",
      userId: ownerId,
      workspaceName,
    })
  ).workspaceId
const actor: WorkspaceActor = {
  email,
  kind: "human",
  role: "owner",
  userId: ownerId,
  workspaceId,
}
const teamId = (await listTeams(db, actor))[0].id
console.log(`Workspace ${workspaceId} / team ${teamId}`)

const labelNames = ["Bug", "Feature", "Tech debt", "Design", "Docs"]
const labels: string[] = []
for (const name of labelNames) {
  const found = (await listLabels(db, actor)).find((row) => row.name === name)
  labels.push(found?.id ?? (await createLabel(db, { actor, name, now })).id)
}

const projectNames = [
  "Core Project Management",
  "Offline Sync",
  "AI Planning Copilot",
  "Design System",
]
const projects: string[] = []
for (const name of projectNames) {
  const found = (await listProjects(db, actor)).find((row) => row.name === name)
  projects.push(
    found?.id ??
      (
        await createProject(db, {
          actor,
          name,
          now,
          primaryTeamId: teamId,
          targetDate: "2026-12-31",
        })
      ).id,
  )
}

const statuses = ["backlog", "todo", "in_progress", "done", "canceled"]
const priorities = ["none", "low", "medium", "high", "urgent"]
const ISSUE_COUNT = 200

const before = (await listIssues(db, actor, {})).length
if (before >= ISSUE_COUNT) {
  console.log(`Already seeded: ${before} issues`)
  process.exit(0)
}

for (let index = 1; index <= ISSUE_COUNT; index += 1) {
  const created = new Date(now.getTime() - (ISSUE_COUNT - index) * 86_400_000)
  await createIssue(db, {
    actor,
    assigneeUserId: index % 3 === 0 ? null : ownerId,
    dueDate:
      index % 5 < 3
        ? new Date(created.getTime() + (index % 14) * 86_400_000)
            .toISOString()
            .slice(0, 10)
        : null,
    estimate: index % 2 === 0 ? index % 8 || 1 : null,
    labelIds: index % 5 < 2 ? labels.slice(0, (index % 2) + 1) : [],
    now: created,
    priority: priorities[index % priorities.length],
    projectId: index % 10 === 0 ? null : projects[index % projects.length],
    status: statuses[index % statuses.length],
    teamId,
    title: `Measure issue ${String(index).padStart(3, "0")}`,
  })
}

const after = (await listIssues(db, actor, {})).length
console.log(`Seeded: ${after} issues in team ${teamId}`)
