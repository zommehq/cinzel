import { createClient } from "@libsql/client"
import { expect } from "@playwright/test"
import { drizzle } from "drizzle-orm/libsql"
import { createIssue } from "@/server/commands/issue"
import * as schema from "@/server/db/schema"
import { resolveE2eDatabaseUrl } from "./local-database"

/** Prepare exact legacy bytes before any browser opens this document. */
export async function createUnsupportedIssue(input: {
  email: string
  workspaceName: string
  title: string
  description: string
}): Promise<string> {
  const client = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    const owners = await client.execute({
      sql: `SELECT m.userId, m.workspaceId, w.slug, t.id AS teamId
        FROM workspace_membership m
        JOIN workspace w ON w.id = m.workspaceId
        JOIN team t ON t.workspaceId = w.id
        WHERE m.email = ? AND w.name = ? AND m.role = 'owner'`,
      args: [input.email, input.workspaceName],
    })
    expect(owners.rows).toHaveLength(1)
    const owner = owners.rows[0]
    if (
      !owner ||
      typeof owner.userId !== "string" ||
      typeof owner.workspaceId !== "string" ||
      typeof owner.slug !== "string" ||
      typeof owner.teamId !== "string"
    )
      throw new Error("Synthetic collaboration owner/team missing")
    const created = await createIssue(drizzle(client, { schema }), {
      actor: {
        email: input.email,
        kind: "human",
        role: "owner",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      },
      teamId: owner.teamId,
      title: input.title,
    })
    // The normal create command trims descriptions. This fixture represents
    // pre-existing unsupported bytes, not the composer's normalized input.
    const updated = await client.execute({
      sql: `UPDATE issue SET description = ? WHERE id = ? AND workspaceId = ?
        AND NOT EXISTS (SELECT 1 FROM collab_document
          WHERE targetType = 'issue' AND targetId = issue.id)`,
      args: [input.description, created.id, owner.workspaceId],
    })
    expect(updated.rowsAffected).toBe(1)
    const persisted = await client.execute({
      sql: "SELECT description FROM issue WHERE id = ? AND workspaceId = ?",
      args: [created.id, owner.workspaceId],
    })
    expect(persisted.rows[0]?.description).toBe(input.description)
    return `/${owner.slug}/issues/${created.id}`
  } finally {
    client.close()
  }
}
