/**
 * Scratch seed for the `/views` pixel-diff measurement (brief T005817):
 * two saved views for the measure user of the measurement database from
 * `scripts/seed-measure-issues.ts` — one favourited, one plain — so the
 * views index renders the favourite star in both states.
 *
 *   ENV=local DATABASE_URL=file:/tmp/issue-list-measure.db \
 *     bun scripts/seed-measure-views.ts
 *
 * Idempotent: finds the views by name and reuses them, and only ensures
 * the favourite flag. It never touches a real database: the URL must be a
 * local `file:` path.
 */
import { createRequire } from "node:module"
import type { AppDatabase } from "@/server/commands/types"
import { favoriteView, listViews, unfavoriteView } from "@/server/commands/view"
import { listWorkspacesForUser } from "@/server/commands/workspace"
import * as schema from "@/server/db/schema"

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

// Unchecked cast: bun:sqlite ships no types in this project's tsconfig.
const sqlite = require("bun:sqlite") as SqliteModule
const orm = require("drizzle-orm/bun-sqlite") as DrizzleModule
const db = orm.drizzle(new sqlite.Database(url.replace(/^file:/, "")), {
  schema,
})

const email = "measure@cinzel.local"
const user = await db.query.user.findFirst({
  where: (table, { eq }) => eq(table.email, email),
})
if (!user) {
  console.error(
    "Measure user not found: run scripts/seed-measure-issues.ts first.",
  )
  process.exit(1)
}
const workspaces = await listWorkspacesForUser(db, user.id)
const workspace = workspaces[0]
if (!workspace) {
  console.error("Measure workspace not found.")
  process.exit(1)
}

const existing = await db.query.view.findMany({
  where: (table, { and, eq, inArray }) =>
    and(
      eq(table.workspaceId, workspace.id),
      inArray(table.name, ["Favorita da Medida", "Ordinária da Medida"]),
    ),
})

const wanted: Array<{ favorite: boolean; name: string }> = [
  { favorite: true, name: "Favorita da Medida" },
  { favorite: false, name: "Ordinária da Medida" },
]
for (const view of wanted) {
  let id = existing.find((row) => row.name === view.name)?.id
  if (!id) {
    const created = await db
      .insert(schema.view)
      .values({
        createdAt: new Date(),
        description: "",
        id: `measure-view-${view.name === "Favorita da Medida" ? "fav" : "plain"}`,
        name: view.name,
        ownerUserId: user.id,
        query: "{}",
        teamId: null,
        updatedAt: new Date(),
        visibility: "personal",
        workspaceId: workspace.id,
      })
      .returning({ id: schema.view.id })
    id = created[0].id
  }
  const actor = {
    email,
    kind: "human" as const,
    role: "owner" as const,
    userId: user.id,
    workspaceId: workspace.id,
  }
  if (view.favorite) {
    await favoriteView(db, { actor, viewId: id })
    console.log(`favoured: ${view.name} (${id})`)
  } else {
    await unfavoriteView(db, { actor, viewId: id })
    console.log(`plain: ${view.name} (${id})`)
  }
}
const all = await listViews(db, {
  email,
  kind: "human",
  role: "owner",
  userId: user.id,
  workspaceId: workspace.id,
})
console.log(
  `views now: ${all.map((v) => `${v.name} favorite=${v.favorite}`).join(" | ")}`,
)
