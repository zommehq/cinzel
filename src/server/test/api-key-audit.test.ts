import { randomUUID } from "node:crypto"
import { sql } from "drizzle-orm"
import { beforeAll, describe, expect, test } from "vitest"
import type { AppDatabase } from "@/server/commands/types"
import { createMemoryDb } from "./memory-db"

/**
 * The 0026 migration's agent-key audit triggers, proved on the real node
 * driver. The D1 harness also asserted that a failed migration statement
 * rolls back inside D1's per-migration transaction; that is D1 plumbing
 * removed with the workerd pool, not a property of the 0026 SQL itself.
 */
const id = (label: string) => `${label}-${randomUUID()}`

let db: AppDatabase

beforeAll(() => {
  db = createMemoryDb()
})

const insertAgentKey = (keyId: string, ownerId: string, metadata: unknown) => {
  // Every interpolated value is a test-generated UUID or a quoted JSON
  // literal under this test's control; no single quotes occur.
  const meta = metadata === null ? "NULL" : `'${String(metadata)}'`
  return db.run(
    sql.raw(
      `INSERT INTO apikey (id, configId, key, referenceId, createdAt, updatedAt, enabled, metadata) VALUES ('${keyId}', 'agent', 'fake-hash-${keyId}', '${ownerId}', 10, 10, 1, ${meta})`,
    ),
  )
}

describe("API key private audit migration", () => {
  test("logs agent key writes atomically and rejects invalid ownership metadata", async () => {
    const suffix = randomUUID()
    const ownerId = `audit-owner-${suffix}`
    const workspaceId = `audit-workspace-${suffix}`
    await db.run(
      sql`INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (${ownerId}, 'Owner', ${`${suffix}@example.com`}, 1, 1)`,
    )
    await db.run(
      sql`INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (${workspaceId}, 'Workspace', 1, 1)`,
    )
    await db.run(
      sql`INSERT INTO workspace_membership (id, workspaceId, userId, email, role, createdAt, updatedAt) VALUES (${id("membership")}, ${workspaceId}, ${ownerId}, ${`${suffix}@example.com`}, 'owner', 1, 1)`,
    )

    const validKeyId = id("key-created")
    await db.run(
      sql`INSERT INTO apikey (id, configId, key, referenceId, createdAt, updatedAt, enabled, metadata) VALUES (${validKeyId}, 'agent', ${`fake-hash-${validKeyId}`}, ${ownerId}, 10, 10, 1, ${JSON.stringify({ workspaceId })})`,
    )
    const created = (await db.all(
      sql`SELECT ownerUserId, workspaceId, keyId, action, createdAt FROM api_key_audit_event WHERE keyId = ${validKeyId}`,
    )) as Array<Record<string, unknown>>
    expect(created).toEqual([
      {
        action: "created",
        createdAt: 10,
        keyId: validKeyId,
        ownerUserId: ownerId,
        workspaceId,
      },
    ])

    const invalid: Array<[string, unknown]> = [
      [id("null-metadata"), null],
      [id("invalid-json"), "invalid"],
      [id("array-metadata"), "[]"],
      [id("missing-workspace"), "{}"],
      [id("wrong-workspace-type"), '{"workspaceId":1}'],
      [id("no-membership"), '{"workspaceId":"missing-workspace"}'],
    ]
    for (const [keyId, metadata] of invalid) {
      // `db.run` is synchronous on the node driver: the async wrapper turns
      // the throw into a rejection the `rejects` matcher can see.
      await expect(async () =>
        insertAgentKey(keyId, ownerId, metadata),
      ).rejects.toThrow()
    }

    const beforeNoop = (await db.get(
      sql`SELECT COUNT(*) AS n FROM api_key_audit_event`,
    )) as { n: number }
    await db.run(sql`UPDATE apikey SET updatedAt = 11 WHERE id = ${validKeyId}`)
    const afterNoop = (await db.get(
      sql`SELECT COUNT(*) AS n FROM api_key_audit_event`,
    )) as { n: number }
    expect(afterNoop.n).toBe(beforeNoop.n)

    await db.run(
      sql.raw(
        "CREATE TRIGGER force_audit_failure BEFORE INSERT ON api_key_audit_event WHEN NEW.action = 'created' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END",
      ),
    )
    const failedKeyId = id("key-rollback")
    await expect(async () =>
      insertAgentKey(failedKeyId, ownerId, JSON.stringify({ workspaceId })),
    ).rejects.toThrow()
    const failedCreate = (await db.get(
      sql`SELECT COUNT(*) AS n FROM apikey WHERE id = ${failedKeyId}`,
    )) as { n: number }
    expect(failedCreate.n).toBe(0)
    await db.run(sql.raw("DROP TRIGGER force_audit_failure"))

    const revokeKeyId = id("key-revoke")
    await db.run(
      sql`INSERT INTO apikey (id, configId, key, referenceId, createdAt, updatedAt, enabled, metadata) VALUES (${revokeKeyId}, 'agent', ${`fake-hash-${revokeKeyId}`}, ${ownerId}, 10, 10, 1, ${JSON.stringify({ workspaceId })})`,
    )
    await db.run(
      sql.raw(
        "CREATE TRIGGER force_revoke_audit_failure BEFORE INSERT ON api_key_audit_event WHEN NEW.action = 'revoked' BEGIN SELECT RAISE(ABORT, 'forced revoke failure'); END",
      ),
    )
    await expect(async () =>
      db.run(
        sql`UPDATE apikey SET enabled = 0, updatedAt = 12 WHERE id = ${revokeKeyId}`,
      ),
    ).rejects.toThrow()
    const notRevoked = (await db.get(
      sql`SELECT enabled FROM apikey WHERE id = ${revokeKeyId}`,
    )) as { enabled: number }
    expect(notRevoked.enabled).toBe(1)
    await db.run(sql.raw("DROP TRIGGER force_revoke_audit_failure"))

    await db.run(
      sql`UPDATE apikey SET enabled = 0, updatedAt = 13 WHERE id = ${revokeKeyId}`,
    )
    const revoked = (await db.all(
      sql`SELECT action, createdAt FROM api_key_audit_event WHERE keyId = ${revokeKeyId} ORDER BY action`,
    )) as Array<{ action: string; createdAt: number }>
    expect(revoked).toEqual([
      { action: "created", createdAt: 10 },
      { action: "revoked", createdAt: 13 },
    ])
  })

  test("keeps the audit log append-only, including replacement", async () => {
    const rows = (await db.all(
      sql`SELECT id, ownerUserId, workspaceId, keyId, action, createdAt FROM api_key_audit_event ORDER BY createdAt LIMIT 1`,
    )) as Array<{
      action: string
      createdAt: number
      id: string
      keyId: string
      ownerUserId: string
      workspaceId: string
    }>
    const event = rows[0]
    if (!event) throw new Error("expected an audit event")
    await expect(async () =>
      db.run(
        sql`UPDATE api_key_audit_event SET createdAt = 0 WHERE id = ${event.id}`,
      ),
    ).rejects.toThrow()
    await expect(async () =>
      db.run(sql`DELETE FROM api_key_audit_event WHERE id = ${event.id}`),
    ).rejects.toThrow()
    await expect(async () =>
      db.run(
        sql`INSERT OR REPLACE INTO api_key_audit_event (id, ownerUserId, workspaceId, keyId, action, createdAt) VALUES (${event.id}, ${event.ownerUserId}, ${event.workspaceId}, ${event.keyId}, ${event.action}, 0)`,
      ),
    ).rejects.toThrow()
  })

  test("revokes after membership removal using the original workspace metadata", async () => {
    const suffix = randomUUID()
    const ownerId = `departed-owner-${suffix}`
    const workspaceId = `departed-workspace-${suffix}`
    const membershipId = id("departed-membership")
    const keyId = id("departed-key")
    await db.run(
      sql`INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (${ownerId}, 'Owner', ${`${suffix}@example.com`}, 1, 1)`,
    )
    await db.run(
      sql`INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (${workspaceId}, 'Workspace', 1, 1)`,
    )
    await db.run(
      sql`INSERT INTO workspace_membership (id, workspaceId, userId, email, role, createdAt, updatedAt) VALUES (${membershipId}, ${workspaceId}, ${ownerId}, ${`${suffix}@example.com`}, 'member', 1, 1)`,
    )
    await db.run(
      sql`INSERT INTO apikey (id, configId, key, referenceId, createdAt, updatedAt, enabled, metadata) VALUES (${keyId}, 'agent', ${`fake-hash-${keyId}`}, ${ownerId}, 10, 10, 1, ${JSON.stringify({ workspaceId })})`,
    )
    await db.run(
      sql`DELETE FROM workspace_membership WHERE id = ${membershipId}`,
    )

    await db.run(
      sql`UPDATE apikey SET enabled = 0, updatedAt = 20, metadata = '{"workspaceId":"changed-workspace"}' WHERE id = ${keyId} AND referenceId = ${ownerId}`,
    )

    const events = (await db.all(
      sql`SELECT ownerUserId, workspaceId, keyId, action, createdAt FROM api_key_audit_event WHERE keyId = ${keyId} ORDER BY action`,
    )) as Array<Record<string, unknown>>
    expect(events).toEqual([
      {
        action: "created",
        createdAt: 10,
        keyId,
        ownerUserId: ownerId,
        workspaceId,
      },
      {
        action: "revoked",
        createdAt: 20,
        keyId,
        ownerUserId: ownerId,
        workspaceId,
      },
    ])
  })
})
