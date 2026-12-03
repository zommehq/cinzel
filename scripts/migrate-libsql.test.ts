import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { afterEach, describe, expect, test } from "vitest"
import {
  applyMigrations,
  baselineLibsql,
  baselineMigrations,
  defaultMigrationsDir,
  formatBaseline,
  formatCounts,
  migrateLibsql,
  migrationTags,
  parseMigrateArgs,
  redactSecrets,
} from "./migrate-libsql"

/** Columns of `issue` once the journal has been applied through 0016. */
const ISSUE_COLUMNS = [
  "archivedAt",
  "assigneeUserId",
  "createdAt",
  "createdByUserId",
  "cycleId",
  "deletedAt",
  "deletedByUserId",
  "description",
  "dueDate",
  "estimate",
  "id",
  "key",
  "kind",
  "milestoneId",
  "number",
  "parentId",
  "priority",
  "projectId",
  "status",
  "teamId",
  "title",
  "updatedAt",
  "workspaceId",
]

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-libsql-"))
  dirs.push(dir)
  return dir
}

function fileUrl(dir: string, name = "cinzel.db"): string {
  return `file:${join(dir, name)}`
}

function writeFixture(
  dir: string,
  files: Record<string, string>,
  tags: string[],
) {
  mkdirSync(join(dir, "meta"), { recursive: true })
  writeFileSync(
    join(dir, "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "sqlite",
      entries: tags.map((tag, idx) => ({
        idx,
        version: "6",
        when: idx,
        tag,
        breakpoints: true,
      })),
    }),
  )
  for (const [name, sql] of Object.entries(files)) {
    writeFileSync(join(dir, name), sql)
  }
}

function column(row: { [key: string]: unknown }, key: string): string {
  const value = row[key]
  if (typeof value !== "string") throw new Error(`${key} is not text`)
  return value
}

describe("migrateLibsql", () => {
  test("applies the journal through 0049, then applies nothing", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    expect(tags.at(-1)).toBe("0049_github_pr_refresh")
    expect(tags).toHaveLength(49)
    expect(tags).toContain("0014_project_initiative_priority_dates")
    expect(tags).not.toContain("0015_missing")
    expect(tags.indexOf("0014_project_initiative_priority_dates")).toBeLessThan(
      tags.indexOf("0019_agent_runs_skills"),
    )

    const first = await migrateLibsql({ DATABASE_URL: url }, migrationsDir)
    expect(first).toEqual({ applied: tags.length, skipped: 0 })
    expect(formatCounts(first)).toBe(`applied=${tags.length} skipped=0`)

    const second = await migrateLibsql({ DATABASE_URL: url }, migrationsDir)
    expect(second).toEqual({ applied: 0, skipped: tags.length })
    expect(formatCounts(second)).toBe(`applied=0 skipped=${tags.length}`)

    const client = createClient({ url })
    try {
      const info = await client.execute("PRAGMA table_info(issue)")
      const columns = info.rows.map((row) => column(row, "name")).sort()
      expect(columns).toEqual([...ISSUE_COLUMNS].sort())

      const applied = await client.execute(
        "SELECT name FROM __migrations ORDER BY rowid",
      )
      expect(applied.rows.map((row) => column(row, "name"))).toEqual(tags)

      const index = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["agent_run_skill_run_idx"],
      )
      expect(index.rows).toHaveLength(1)

      const contextColumns = await client.execute(
        "PRAGMA table_info(agent_run_context)",
      )
      expect(
        contextColumns.rows.map((row) => column(row, "name")).sort(),
      ).toEqual(["contextId", "contextType", "position", "runId"])
      const contextIndex = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["agent_run_context_type_id_idx"],
      )
      expect(contextIndex.rows).toHaveLength(1)
      expect(
        (await client.execute("PRAGMA table_info(page_presence)")).rows.map(
          (row) => column(row, "name"),
        ),
      ).toEqual(["workspaceId", "userId", "scopeType", "scopeId", "lastSeenAt"])
      expect(
        (
          await client.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('page_presence_user_idx', 'activity_event_workspace_idx')",
          )
        ).rows,
      ).toHaveLength(2)

      // 0039: the webhook's backlog reason and the two partial pending
      // indexes behind the per-webhook cap.
      expect(
        (await client.execute("PRAGMA table_info(webhook)")).rows.map((row) =>
          column(row, "name"),
        ),
      ).toContain("disabledReason")
      expect(
        (
          await client.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('webhook_delivery_pending_head_idx', 'webhook_delivery_pending_lease_idx')",
          )
        ).rows,
      ).toHaveLength(2)

      // 0040: the permanent alias of a moved issue's old key, unique per
      // workspace and key (the journal sentinel), plus the lookup index.
      expect(
        (await client.execute("PRAGMA table_info(issue_key_alias)")).rows.map(
          (row) => column(row, "name"),
        ),
      ).toEqual(["workspaceId", "key", "issueId", "createdAt"])
      expect(
        (
          await client.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('issue_key_alias_workspace_key_unique', 'issue_key_alias_issue_idx')",
          )
        ).rows,
      ).toHaveLength(2)

      // 0047: the per-bot delivery gate. Empty on creation, one row per bot,
      // and the limits check refuses an out-of-scale opaque lease owner.
      expect(
        (
          await client.execute(
            "SELECT count(*) AS n FROM telegram_delivery_gate",
          )
        ).rows,
      ).toEqual([{ n: 0 }])
      expect(
        (
          await client.execute("PRAGMA table_info(telegram_delivery_gate)")
        ).rows.map((row) => column(row, "name")),
      ).toEqual(["botId", "leaseOwner", "leaseUntil", "nextBatchAt"])
      await client.execute({
        sql: "INSERT INTO telegram_delivery_gate (botId, leaseOwner, leaseUntil, nextBatchAt) VALUES (?, ?, ?, ?)",
        args: ["7123456789", null, null, 0],
      })
      await expect(
        client.execute({
          sql: "INSERT INTO telegram_delivery_gate (botId, leaseOwner, leaseUntil, nextBatchAt) VALUES (?, ?, ?, ?)",
          args: ["1", "x".repeat(65), null, 0],
        }),
      ).rejects.toThrow()

      // 0048: the GitHub PR link table. Empty on creation, one row per issue
      // at most, and the limits check refuses a non-numeric installation id.
      expect(
        (await client.execute("SELECT count(*) AS n FROM issue_github_pr"))
          .rows,
      ).toEqual([{ n: 0 }])
      expect(
        (await client.execute("PRAGMA table_info(issue_github_pr)")).rows.map(
          (row) => column(row, "name"),
        ),
      ).toEqual([
        "availability",
        "checkState",
        "createdAt",
        "headSha",
        "id",
        "installationId",
        "issueId",
        "lastReadAt",
        "nextReadAt",
        "prNumber",
        "prState",
        "prUrl",
        "repositoryId",
        "workspaceId",
        // 0049 added the failure counter last (ALTER TABLE append order).
        "failStreak",
      ])
      expect(
        (
          await client.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('issue_github_pr_issue_uq', 'issue_github_pr_workspace_id_idx', 'issue_github_pr_due_idx')",
          )
        ).rows,
      ).toHaveLength(3)
      for (const [id, name] of [
        ["w1", "W"],
        ["t1", "T"],
        ["i1", "I one"],
        ["i2", "I two"],
      ] as const) {
        if (id === "w1") {
          await client.execute({
            sql: "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, 1, 1)",
            args: [id, name],
          })
        } else if (id === "t1") {
          await client.execute({
            sql: "INSERT INTO team (id, workspaceId, [key], name, createdAt, updatedAt) VALUES (?, ?, ?, ?, 1, 1)",
            args: [id, "w1", "TEA", name],
          })
        } else {
          await client.execute({
            sql: "INSERT INTO issue (id, workspaceId, teamId, number, [key], title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
            args: [id, "w1", "t1", 1, `TEA-1-${id}`, name],
          })
        }
      }
      await client.execute({
        sql: "INSERT INTO issue_github_pr (availability, createdAt, id, installationId, issueId, prNumber, prUrl, repositoryId, workspaceId) VALUES ('available', 1, 'l1', '550112', 'i1', 42, 'https://github.com/zomme/cinzel/pull/42', 'R_kgDOcanary', 'w1')",
        args: [],
      })
      await expect(
        client.execute({
          sql: "INSERT INTO issue_github_pr (availability, createdAt, id, installationId, issueId, prNumber, prUrl, repositoryId, workspaceId) VALUES ('available', 1, 'l2', '0x2f', 'i2', 42, 'https://github.com/zomme/cinzel/pull/42', 'R_kgDOcanary', 'w1')",
          args: [],
        }),
      ).rejects.toThrow()
      // One active link per issue: the unique index is the second line.
      await expect(
        client.execute({
          sql: "INSERT INTO issue_github_pr (availability, createdAt, id, installationId, issueId, prNumber, prUrl, repositoryId, workspaceId) VALUES ('available', 1, 'l3', '550112', 'i1', 43, 'https://github.com/zomme/cinzel/pull/43', 'R_kgDOcanary', 'w1')",
          args: [],
        }),
      ).rejects.toThrow()

      // 0049: the durable per-installation refresh state and the failed-read
      // counter. Empty on creation, the failStreak column defaults to 0 on
      // the link row above, and the limits check wants a 32-hex lease token
      // with an expiry paired to it.
      expect(
        (
          await client.execute("PRAGMA table_info(github_pr_installation)")
        ).rows.map((row) => column(row, "name")),
      ).toEqual([
        "cooldownUntil",
        "installationId",
        "leaseExpiresAt",
        "leaseToken",
      ])
      expect(
        (
          await client.execute(
            "SELECT count(*) AS n FROM github_pr_installation",
          )
        ).rows,
      ).toEqual([{ n: 0 }])
      expect(
        (
          await client.execute(
            "SELECT failStreak FROM issue_github_pr WHERE id = 'l1'",
          )
        ).rows,
      ).toEqual([{ failStreak: 0 }])
      await expect(
        client.execute({
          sql: "INSERT INTO github_pr_installation (cooldownUntil, installationId, leaseExpiresAt, leaseToken) VALUES (NULL, '7', NULL, ?)",
          args: ["a".repeat(34)],
        }),
      ).rejects.toThrow()
      await expect(
        client.execute({
          sql: "INSERT INTO github_pr_installation (cooldownUntil, installationId, leaseExpiresAt, leaseToken) VALUES (NULL, '7', NULL, ?)",
          args: ["f".repeat(32)],
        }),
      ).rejects.toThrow()
      // The replay is idempotent over the new table and keeps the link row.
      expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual(
        { applied: 0, skipped: tags.length },
      )
      expect(
        (
          await client.execute(
            "SELECT failStreak FROM issue_github_pr WHERE id = 'l1'",
          )
        ).rows,
      ).toEqual([{ failStreak: 0 }])

      const artifactLinkColumns = await client.execute(
        "PRAGMA table_info(artifact_link)",
      )
      expect(
        artifactLinkColumns.rows.map((row) => column(row, "name")),
      ).toContain("targetKey")

      const intakeColumns = await client.execute("PRAGMA table_info(intake)")
      expect(intakeColumns.rows.map((row) => column(row, "name"))).toContain(
        "sourceAgentDraftId",
      )
      const intakeForeignKeys = await client.execute(
        "PRAGMA foreign_key_list(intake)",
      )
      expect(
        intakeForeignKeys.rows.some(
          (row) =>
            column(row, "table") === "agent_draft" &&
            column(row, "from") === "sourceAgentDraftId" &&
            column(row, "on_delete") === "NO ACTION",
        ),
      ).toBe(true)

      const artifactColumns = await client.execute(
        "PRAGMA table_info(artifact)",
      )
      expect(artifactColumns.rows.map((row) => column(row, "name"))).toEqual(
        expect.arrayContaining(["deletedAt", "deletedByUserId"]),
      )
      const artifactSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["artifact_workspace_deleted_updated_idx"],
      )
      expect(artifactSentinel.rows).toHaveLength(1)

      const guards = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?, ?) ORDER BY name",
        [
          "activity_event_no_delete",
          "activity_event_no_reinsert",
          "activity_event_no_update",
        ],
      )
      expect(guards.rows.map((row) => column(row, "name"))).toEqual([
        "activity_event_no_delete",
        "activity_event_no_reinsert",
        "activity_event_no_update",
      ])
      const apiKeyGuards = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'api_key_audit_event_%' ORDER BY name",
      )
      expect(apiKeyGuards.rows.map((row) => column(row, "name"))).toEqual([
        "api_key_audit_event_no_delete",
        "api_key_audit_event_no_reinsert",
        "api_key_audit_event_no_update",
      ])
    } finally {
      client.close()
    }
  })

  test("audits agent key creation and revocation atomically and privately", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    await migrateLibsql({ DATABASE_URL: url })
    const client = createClient({ url })
    try {
      await client.execute(
        "INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
        ["owner", "Owner", "owner@example.com", 1, 1],
      )
      await client.execute(
        "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        ["ws-owner", "Workspace", 1, 1],
      )
      await client.execute(
        "INSERT INTO workspace_membership (id, workspaceId, userId, email, role, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ["membership", "ws-owner", "owner", "owner@example.com", "owner", 1, 1],
      )

      const insertKey = async (
        id: string,
        metadata: string | null,
        configId = "agent",
      ) =>
        client.execute(
          "INSERT INTO apikey (id, configId, key, referenceId, createdAt, updatedAt, enabled, metadata) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
          [id, configId, `fake-hash-${id}`, "owner", 10, 10, metadata],
        )

      await insertKey("key-created", '{"workspaceId":"ws-owner"}')
      const created = await client.execute(
        "SELECT id, ownerUserId, workspaceId, keyId, action, createdAt FROM api_key_audit_event",
      )
      expect(created.rows).toHaveLength(1)
      expect(created.rows[0]).toMatchObject({
        ownerUserId: "owner",
        workspaceId: "ws-owner",
        keyId: "key-created",
        action: "created",
        createdAt: 10,
      })
      expect(Object.keys(created.rows[0] ?? {}).sort()).toEqual([
        "action",
        "createdAt",
        "id",
        "keyId",
        "ownerUserId",
        "workspaceId",
      ])

      const invalidMetadata: Array<[string, string | null]> = [
        ["key-null-metadata", null],
        ["key-invalid-json", "not-json"],
        ["key-array-metadata", "[]"],
        ["key-missing-workspace", "{}"],
        ["key-nonstring-workspace", '{"workspaceId":7}'],
        ["key-no-membership", '{"workspaceId":"ws-other"}'],
      ]
      for (const [id, metadata] of invalidMetadata) {
        await expect(insertKey(id, metadata)).rejects.toThrow()
      }
      await insertKey("key-default", null, "default")

      await client.execute("UPDATE apikey SET updatedAt = ? WHERE id = ?", [
        11,
        "key-created",
      ])
      const afterNoop = await client.execute(
        "SELECT COUNT(*) AS n FROM api_key_audit_event",
      )
      expect(afterNoop.rows[0]?.n).toBe(1)

      await client.execute(
        "UPDATE apikey SET enabled = 0, updatedAt = ? WHERE id = ?",
        [12, "key-created"],
      )
      const revoked = await client.execute(
        "SELECT ownerUserId, workspaceId, keyId, action, createdAt FROM api_key_audit_event WHERE action = 'revoked'",
      )
      expect(revoked.rows).toEqual([
        {
          ownerUserId: "owner",
          workspaceId: "ws-owner",
          keyId: "key-created",
          action: "revoked",
          createdAt: 12,
        },
      ])
      await client.execute(
        "UPDATE apikey SET enabled = 0, updatedAt = ? WHERE id = ?",
        [13, "key-created"],
      )
      const afterRepeatedRevoke = await client.execute(
        "SELECT COUNT(*) AS n FROM api_key_audit_event",
      )
      expect(afterRepeatedRevoke.rows[0]?.n).toBe(2)

      await client.execute(
        "CREATE TRIGGER force_audit_create_failure BEFORE INSERT ON api_key_audit_event WHEN NEW.action = 'created' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END",
      )
      await expect(
        insertKey("key-create-rollback", '{"workspaceId":"ws-owner"}'),
      ).rejects.toThrow("forced audit failure")
      const rolledBackCreate = await client.execute(
        "SELECT COUNT(*) AS n FROM apikey WHERE id = 'key-create-rollback'",
      )
      expect(rolledBackCreate.rows[0]?.n).toBe(0)
      await client.execute("DROP TRIGGER force_audit_create_failure")

      await insertKey("key-revoke-rollback", '{"workspaceId":"ws-owner"}')
      await client.execute(
        "CREATE TRIGGER force_audit_revoke_failure BEFORE INSERT ON api_key_audit_event WHEN NEW.action = 'revoked' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END",
      )
      await expect(
        client.execute(
          "UPDATE apikey SET enabled = 0, updatedAt = 20 WHERE id = 'key-revoke-rollback'",
        ),
      ).rejects.toThrow("forced audit failure")
      const rolledBackRevoke = await client.execute(
        "SELECT enabled FROM apikey WHERE id = 'key-revoke-rollback'",
      )
      expect(rolledBackRevoke.rows[0]?.enabled).toBe(1)
      await client.execute("DROP TRIGGER force_audit_revoke_failure")

      const event = created.rows[0]
      const eventId = event?.id
      await expect(
        client.execute(
          "UPDATE api_key_audit_event SET createdAt = 0 WHERE id = ?",
          [eventId],
        ),
      ).rejects.toThrow("api_key_audit_event is append-only")
      await expect(
        client.execute("DELETE FROM api_key_audit_event WHERE id = ?", [
          eventId,
        ]),
      ).rejects.toThrow("api_key_audit_event is append-only")
      await expect(
        client.execute(
          "INSERT OR REPLACE INTO api_key_audit_event (id, ownerUserId, workspaceId, keyId, action, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
          [eventId, "owner", "ws-owner", "key-created", "created", 0],
        ),
      ).rejects.toThrow("api_key_audit_event is append-only")

      const unrelated = await client.execute(
        "SELECT (SELECT COUNT(*) FROM activity_event) AS activity, (SELECT COUNT(*) FROM notification) AS notifications",
      )
      expect(unrelated.rows[0]).toEqual({ activity: 0, notifications: 0 })
    } finally {
      client.close()
    }
  })

  test("rolls back 0026 objects when a later statement in the migration fails", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const fullMigrationsDir = defaultMigrationsDir()
    const tags = migrationTags(fullMigrationsDir)
    const tagsThrough0025 = tags.slice(
      0,
      tags.indexOf("0026_api_key_audit_event"),
    )
    const baseDir = join(dir, "base-migrations")
    writeFixture(baseDir, {}, tagsThrough0025)
    for (const tag of tagsThrough0025) {
      copyFileSync(
        join(fullMigrationsDir, `${tag}.sql`),
        join(baseDir, `${tag}.sql`),
      )
    }
    await migrateLibsql({ DATABASE_URL: url }, baseDir)

    const failedDir = join(dir, "failed-migration")
    const migrationSql = readFileSync(
      join(fullMigrationsDir, "0026_api_key_audit_event.sql"),
      "utf8",
    )
    writeFixture(
      failedDir,
      {
        "0026_api_key_audit_event.sql": `${migrationSql}\n--> statement-breakpoint\nINSERT INTO missing_table (id) VALUES (1);`,
      },
      ["0026_api_key_audit_event"],
    )
    const client = createClient({ url })
    try {
      await expect(applyMigrations(client, failedDir)).rejects.toThrow()
      const objects = await client.execute(
        "SELECT name FROM sqlite_master WHERE name LIKE 'api_key_audit_event%' OR name LIKE 'apikey_agent_audit_%' ORDER BY name",
      )
      expect(objects.rows).toHaveLength(0)
      const applied = await client.execute(
        "SELECT name FROM __migrations WHERE name = '0026_api_key_audit_event'",
      )
      expect(applied.rows).toHaveLength(0)
    } finally {
      client.close()
    }
  })

  test("allows an owner key to be revoked after workspace membership is removed", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    await migrateLibsql({ DATABASE_URL: url })
    const client = createClient({ url })
    try {
      await client.execute(
        "INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
        ["departed-owner", "Owner", "departed@example.com", 1, 1],
      )
      await client.execute(
        "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        ["departed-workspace", "Workspace", 1, 1],
      )
      await client.execute(
        "INSERT INTO workspace_membership (id, workspaceId, userId, email, role, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          "departed-membership",
          "departed-workspace",
          "departed-owner",
          "departed@example.com",
          "member",
          1,
          1,
        ],
      )
      await client.execute(
        "INSERT INTO apikey (id, configId, key, referenceId, createdAt, updatedAt, enabled, metadata) VALUES (?, 'agent', ?, ?, 10, 10, 1, ?)",
        [
          "departed-key",
          "fake-hash-departed-key",
          "departed-owner",
          '{"workspaceId":"departed-workspace"}',
        ],
      )
      await client.execute("DELETE FROM workspace_membership WHERE id = ?", [
        "departed-membership",
      ])

      await client.execute(
        "UPDATE apikey SET enabled = 0, updatedAt = ?, metadata = ? WHERE id = ? AND referenceId = ?",
        [
          20,
          '{"workspaceId":"changed-workspace"}',
          "departed-key",
          "departed-owner",
        ],
      )

      const event = await client.execute(
        "SELECT ownerUserId, workspaceId, keyId, action, createdAt FROM api_key_audit_event WHERE keyId = ?",
        ["departed-key"],
      )
      expect(event.rows).toEqual([
        {
          ownerUserId: "departed-owner",
          workspaceId: "departed-workspace",
          keyId: "departed-key",
          action: "created",
          createdAt: 10,
        },
        {
          ownerUserId: "departed-owner",
          workspaceId: "departed-workspace",
          keyId: "departed-key",
          action: "revoked",
          createdAt: 20,
        },
      ])
      const membership = await client.execute(
        "SELECT COUNT(*) AS n FROM workspace_membership WHERE userId = ?",
        ["departed-owner"],
      )
      expect(membership.rows[0]?.n).toBe(0)
    } finally {
      client.close()
    }
  })

  test("applies 0025 through 0049 after an imported 0024 schema and preserves audit data", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const fullMigrationsDir = defaultMigrationsDir()
    const fullTags = migrationTags(fullMigrationsDir)
    const oldTags = fullTags.slice(
      0,
      fullTags.indexOf("0025_activity_event_append_only"),
    )
    expect(oldTags.at(-1)).toBe("0024_artifact_tombstone")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(
        join(fullMigrationsDir, `${tag}.sql`),
        join(dir, `${tag}.sql`),
      )
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const before = createClient({ url })
    try {
      await before.execute({
        sql: "INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
        args: ["actor", "Ada", "ada@example.com", 1, 1],
      })
      await before.execute({
        sql: "INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
        args: ["recipient", "Lin", "lin@example.com", 1, 1],
      })
      for (const [workspaceId, teamId, issueId] of [
        ["workspace-issue", "team-issue", "issue-issue"],
        ["workspace-team", "team-team", "issue-team"],
        ["workspace-root", "team-root", "issue-root"],
      ]) {
        await before.execute({
          sql: "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
          args: [workspaceId, workspaceId, 1, 1],
        })
        await before.execute({
          sql: "INSERT INTO team (id, workspaceId, `key`, name, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
          args: [teamId, workspaceId, teamId, teamId, 1, 1],
        })
        await before.execute({
          sql: "INSERT INTO issue (id, workspaceId, teamId, `key`, number, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          args: [issueId, workspaceId, teamId, issueId, 1, issueId, 1, 1],
        })
        const eventId = `event-${workspaceId}`
        await before.execute({
          sql: "INSERT INTO activity_event (id, workspaceId, issueId, actorUserId, type, payload, createdAt, actorKind, targetType, targetId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          args: [
            eventId,
            workspaceId,
            issueId,
            "actor",
            "issue.updated",
            "{}",
            1,
            "human",
            "issue",
            issueId,
          ],
        })
        await before.execute({
          sql: "INSERT INTO notification (id, workspaceId, userId, activityEventId, issueId, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
          args: [
            `notification-${workspaceId}`,
            workspaceId,
            "recipient",
            eventId,
            issueId,
            1,
          ],
        })
      }
      await before.execute(
        "INSERT INTO activity_event (id, workspaceId, issueId, actorUserId, type, payload, createdAt, actorKind, targetType, targetId) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
        [
          "workspace-event",
          "workspace-root",
          "actor",
          "workspace.updated",
          "{}",
          2,
          "human",
          "workspace",
          "workspace-root",
        ],
      )
      await before.execute({
        sql: "INSERT INTO notification (id, workspaceId, userId, activityEventId, issueId, createdAt) VALUES (?, ?, ?, ?, NULL, ?)",
        args: [
          "notification-workspace",
          "workspace-root",
          "recipient",
          "workspace-event",
          2,
        ],
      })
    } finally {
      before.close()
    }

    const upgraded = await migrateLibsql(
      { DATABASE_URL: url },
      fullMigrationsDir,
    )
    expect(upgraded).toEqual({ applied: 25, skipped: 24 })
    const replay = await migrateLibsql({ DATABASE_URL: url }, fullMigrationsDir)
    expect(replay).toEqual({ applied: 0, skipped: 49 })

    const client = createClient({ url })
    try {
      const eventsBefore = await client.execute(
        "SELECT COUNT(*) AS n FROM activity_event",
      )
      const notificationsBefore = await client.execute(
        "SELECT COUNT(*) AS n FROM notification",
      )
      expect(eventsBefore.rows[0]?.n).toBe(4)
      expect(notificationsBefore.rows[0]?.n).toBe(4)

      await expect(
        client.execute("DELETE FROM activity_event WHERE id = ?", [
          "event-workspace-issue",
        ]),
      ).rejects.toThrow("activity_event is append-only")
      await expect(
        client.execute("UPDATE activity_event SET payload = ? WHERE id = ?", [
          '{"changed":true}',
          "event-workspace-issue",
        ]),
      ).rejects.toThrow("activity_event is append-only")
      await client.execute(
        "UPDATE activity_event SET payload = payload WHERE id = ?",
        ["event-workspace-issue"],
      )

      // Mutation captured: removing the INSERT guard lets either REPLACE form rewrite this event and cascade its notification.
      const eventInsert =
        "(id, workspaceId, issueId, actorUserId, type, payload, createdAt, actorKind, targetType, targetId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      await expect(
        client.execute({
          sql: `INSERT OR REPLACE INTO activity_event ${eventInsert}`,
          args: [
            "event-workspace-issue",
            "workspace-issue",
            "issue-issue",
            "actor",
            "issue.created",
            '{"changed":1}',
            2,
            "human",
            "issue",
            "issue-issue",
          ],
        }),
      ).rejects.toThrow("activity_event is append-only")
      await expect(
        client.execute({
          sql: `REPLACE INTO activity_event ${eventInsert}`,
          args: [
            "event-workspace-issue",
            "workspace-issue",
            "issue-issue",
            "actor",
            "issue.created",
            '{"changed":2}',
            3,
            "human",
            "issue",
            "issue-issue",
          ],
        }),
      ).rejects.toThrow("activity_event is append-only")
      await expect(
        client.execute({
          sql: `INSERT OR IGNORE INTO activity_event ${eventInsert}`,
          args: [
            "event-workspace-issue",
            "workspace-issue",
            "issue-issue",
            "actor",
            "issue.created",
            '{"changed":3}',
            4,
            "human",
            "issue",
            "issue-issue",
          ],
        }),
      ).rejects.toThrow("activity_event is append-only")
      await client.execute({
        sql: `INSERT INTO activity_event ${eventInsert}`,
        args: [
          "event-new",
          "workspace-issue",
          "issue-issue",
          "actor",
          "issue.created",
          '{"new":true}',
          5,
          "human",
          "issue",
          "issue-issue",
        ],
      })
      const afterReplaceAttempts = await client.execute({
        sql: "SELECT (SELECT type FROM activity_event WHERE id = ?) AS type, (SELECT payload FROM activity_event WHERE id = ?) AS payload, (SELECT COUNT(*) FROM notification WHERE activityEventId = ?) AS notifications",
        args: [
          "event-workspace-issue",
          "event-workspace-issue",
          "event-workspace-issue",
        ],
      })
      expect(afterReplaceAttempts.rows[0]).toEqual({
        type: "issue.updated",
        payload: "{}",
        notifications: 1,
      })

      // Mutation captured: allowing issueId to become NULL lets the following issue delete orphan the event and cascade its notification.
      await expect(
        client.execute(
          "UPDATE activity_event SET issueId = NULL WHERE id = ?",
          ["event-workspace-issue"],
        ),
      ).rejects.toThrow("activity_event is append-only")
      await expect(
        client.execute("DELETE FROM issue WHERE id = ?", ["issue-issue"]),
      ).rejects.toThrow("activity_event is append-only")
      const afterIssueDeleteAttempt = await client.execute({
        sql: "SELECT (SELECT COUNT(*) FROM issue WHERE id = ?) AS issues, (SELECT COUNT(*) FROM activity_event WHERE id = ? AND issueId = ?) AS events, (SELECT COUNT(*) FROM notification WHERE activityEventId = ?) AS notifications",
        args: [
          "issue-issue",
          "event-workspace-issue",
          "issue-issue",
          "event-workspace-issue",
        ],
      })
      expect(afterIssueDeleteAttempt.rows[0]).toEqual({
        issues: 1,
        events: 1,
        notifications: 1,
      })

      await expect(
        client.execute("DELETE FROM issue WHERE id = ?", ["issue-issue"]),
      ).rejects.toThrow("activity_event is append-only")
      await expect(
        client.execute("DELETE FROM team WHERE id = ?", ["team-team"]),
      ).rejects.toThrow("activity_event is append-only")
      await expect(
        client.execute("DELETE FROM workspace WHERE id = ?", [
          "workspace-root",
        ]),
      ).rejects.toThrow("activity_event is append-only")

      const preserved = await client.execute(
        "SELECT (SELECT COUNT(*) FROM activity_event) AS events, (SELECT COUNT(*) FROM notification) AS notifications, (SELECT COUNT(*) FROM issue) AS issues, (SELECT COUNT(*) FROM team) AS teams, (SELECT COUNT(*) FROM workspace) AS workspaces",
      )
      expect(preserved.rows[0]).toMatchObject({
        events: 5,
        notifications: 4,
        issues: 3,
        teams: 3,
        workspaces: 3,
      })

      await client.execute("DELETE FROM user WHERE id = ?", ["actor"])
      const author = await client.execute(
        "SELECT actorUserId FROM activity_event WHERE id = ?",
        ["event-workspace-issue"],
      )
      expect(author.rows[0]?.actorUserId).toBeNull()
      const afterActorDelete = await client.execute(
        "SELECT (SELECT COUNT(*) FROM activity_event) AS events, (SELECT COUNT(*) FROM notification) AS notifications",
      )
      expect(afterActorDelete.rows[0]).toMatchObject({
        events: 5,
        notifications: 4,
      })
    } finally {
      client.close()
    }
  })

  test("creates a file database at mode 0600 under umask 022", async () => {
    const dir = tempDir()
    writeFixture(dir, { "0001_t.sql": "CREATE TABLE t (id integer);" }, [
      "0001_t",
    ])
    const url = fileUrl(dir, "mode.db")
    const previous = process.umask(0o022)
    try {
      await migrateLibsql({ DATABASE_URL: url }, dir)
      expect(statSync(join(dir, "mode.db")).mode & 0o777).toBe(0o600)
    } finally {
      process.umask(previous)
    }
  })

  test("follows journal idx order, not filename order", async () => {
    const dir = tempDir()
    writeFixture(
      dir,
      {
        "0001_first.sql": "CREATE TABLE first_table (id integer);",
        "0002_second.sql": "CREATE TABLE second_table (id integer);",
      },
      ["0002_second", "0001_first"],
    )
    const url = fileUrl(dir)
    const counts = await migrateLibsql({ DATABASE_URL: url }, dir)
    expect(counts).toEqual({ applied: 2, skipped: 0 })

    const client = createClient({ url })
    try {
      const applied = await client.execute(
        "SELECT name FROM __migrations ORDER BY rowid",
      )
      expect(applied.rows.map((row) => column(row, "name"))).toEqual([
        "0002_second",
        "0001_first",
      ])
    } finally {
      client.close()
    }
  })

  test("rolls a failed migration back and does not record it", async () => {
    const dir = tempDir()
    writeFixture(
      dir,
      {
        "0001_bad.sql": [
          "CREATE TABLE kept (id integer);",
          "--> statement-breakpoint",
          "INSERT INTO missing_table (id) VALUES (1);",
        ].join("\n"),
      },
      ["0001_bad"],
    )
    const client = createClient({ url: fileUrl(dir) })
    try {
      await expect(applyMigrations(client, dir)).rejects.toThrow()
      const tables = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      const names = tables.rows.map((row) => column(row, "name"))
      expect(names).not.toContain("kept")
      const count = await client.execute(
        "SELECT COUNT(*) AS n FROM __migrations",
      )
      expect(count.rows[0]?.n).toBe(0)
    } finally {
      client.close()
    }
  })

  test("fails clearly when DATABASE_URL is missing and does not print a token", async () => {
    await expect(migrateLibsql({})).rejects.toThrow("DATABASE_URL is required")
    await expect(migrateLibsql({ DATABASE_URL: "   " })).rejects.toThrow(
      "DATABASE_URL is required",
    )

    const url = "libsql://db.example?authToken=super-secret-token"
    expect(
      redactSecrets(`connect ${url} with super-secret-token`, {
        DATABASE_URL: url,
        DATABASE_AUTH_TOKEN: "super-secret-token",
      }),
    ).toBe("connect [redacted] with [redacted]")

    const dir = tempDir()
    const env = { ...process.env }
    delete env.DATABASE_URL
    env.DATABASE_AUTH_TOKEN = "super-secret-token"
    // Bun refills an unset DATABASE_URL from `.env`, which would migrate
    // the dev database instead of failing closed.
    const missing = spawnSync(
      "bun",
      ["--no-env-file", "scripts/migrate-libsql.ts"],
      {
        cwd: process.cwd(),
        env,
        encoding: "utf8",
      },
    )
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toContain("DATABASE_URL is required")
    expect(`${missing.stdout}${missing.stderr}`).not.toContain(
      "super-secret-token",
    )

    const dbUrl = fileUrl(dir, "cli.db")
    const successEnv = { ...process.env, DATABASE_URL: dbUrl }
    Reflect.deleteProperty(successEnv, "DATABASE_AUTH_TOKEN")
    const applied = spawnSync("bun", ["scripts/migrate-libsql.ts"], {
      cwd: process.cwd(),
      env: successEnv,
      encoding: "utf8",
    })
    expect(applied.status).toBe(0)
    const tags = migrationTags(defaultMigrationsDir())
    expect(applied.stdout).toBe(`applied=${tags.length} skipped=0\n`)
    expect(applied.stdout).not.toContain(dbUrl)
    expect(`${applied.stdout}${applied.stderr}`).not.toContain(
      "super-secret-token",
    )
  })

  test("upgrades schema 0035 through 0049 and replays idempotently", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const schemaTags = migrationTags(migrationsDir).filter(
      (tag) => tag < "0036",
    )
    writeFixture(dir, {}, schemaTags)
    for (const tag of schemaTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: 35,
      skipped: 0,
    })
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 14,
      skipped: 35,
    })
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: 49,
    })
    const client = createClient({ url })
    try {
      expect(
        (
          await client.execute("SELECT name FROM __migrations ORDER BY rowid")
        ).rows.map((row) => column(row, "name")),
      ).toEqual(migrationTags(migrationsDir))
      expect(
        (await client.execute("PRAGMA table_info(agent_run_context)")).rows,
      ).toHaveLength(4)
    } finally {
      client.close()
    }
  })

  test("applies 0035 cleanup before 0036 through 0049 and replays idempotently", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const schemaTags = migrationTags(migrationsDir).filter(
      (tag) => tag < "0035",
    )
    writeFixture(dir, {}, schemaTags)
    for (const tag of schemaTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)
    const client = createClient({ url })
    try {
      await client.execute(
        "INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('u','User','u@example.com',1,1000,1000)",
      )
      for (const id of ["w1", "w2"]) {
        await client.execute({
          sql: "INSERT INTO workspace (id,name,slug,createdAt,updatedAt) VALUES (?,?,?,1000,1000)",
          args: [id, id, id],
        })
        await client.execute({
          sql: "INSERT INTO workspace_membership (id,userId,workspaceId,email,role,createdAt,updatedAt) VALUES (?,'u',?,'u@example.com','member',1000,1000)",
          args: [`m-${id}`, id],
        })
      }
      await client.execute(
        "INSERT INTO favorite (id,userId,workspaceId,kind,targetId,position,createdAt) VALUES ('seed','u','w1','page','assistant',0,1000),('manual','u','w2','page','assistant',0,2000)",
      )
    } finally {
      client.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 15,
      skipped: 34,
    })
    const after = createClient({ url })
    try {
      expect((await after.execute("SELECT id FROM favorite")).rows).toEqual([
        { id: "manual" },
      ])
      expect(
        (await after.execute("PRAGMA table_info(agent_run_context)")).rows,
      ).toHaveLength(4)
    } finally {
      after.close()
    }
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: 49,
    })
  })

  test("upgrades 0040 through 0049 once and refuses the old baseline sentinel", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir).filter((tag) => tag < "0041")
    writeFixture(dir, {}, tags)
    for (const tag of tags)
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: 40,
      skipped: 0,
    })
    const client = createClient({ url })
    try {
      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
    } finally {
      client.close()
    }
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 9,
      skipped: 40,
    })
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: 49,
    })
  })

  test("0049 upgrades a populated 0048 database and replays preserving rows", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.filter((tag) => tag < "0049")
    expect(oldTags.at(-1)).toBe("0048_issue_github_pr")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags)
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: 48,
      skipped: 0,
    })
    const before = createClient({ url })
    try {
      await before.execute(
        "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES ('w', 'W', 1, 1)",
      )
      await before.execute(
        "INSERT INTO team (id, workspaceId, `key`, name, createdAt, updatedAt) VALUES ('t', 'w', 'TEA', 'T', 1, 1)",
      )
      await before.execute(
        "INSERT INTO issue (id, workspaceId, teamId, number, `key`, title, createdAt, updatedAt) VALUES ('i', 'w', 't', 1, 'TEA-1', 'I', 1, 1)",
      )
      // A link row in the pre-0049 shape (no cache columns written).
      await before.execute(
        "INSERT INTO issue_github_pr (availability, createdAt, id, installationId, issueId, prNumber, prUrl, repositoryId, workspaceId) VALUES ('available', 1, 'l1', '550112', 'i', 42, 'https://github.com/zomme/cinzel/pull/42', 'R_kgDOcanary', 'w')",
      )
      // No refresh-state table yet: the pragma over a missing table is empty.
      expect(
        (await before.execute("PRAGMA table_info(github_pr_installation)"))
          .rows,
      ).toHaveLength(0)
    } finally {
      before.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 1,
      skipped: 48,
    })
    const after = createClient({ url })
    try {
      // The old row survives with the default failure counter; the new
      // table stands empty and enforces the paired token/expiry shape.
      expect(
        (
          await after.execute(
            "SELECT id, failStreak, nextReadAt FROM issue_github_pr",
          )
        ).rows,
      ).toEqual([{ failStreak: 0, id: "l1", nextReadAt: null }])
      expect(
        (await after.execute("PRAGMA table_info(github_pr_installation)")).rows,
      ).toHaveLength(4)
      expect(
        (
          await after.execute(
            "SELECT count(*) AS n FROM github_pr_installation",
          )
        ).rows,
      ).toEqual([{ n: 0 }])
      await expect(
        after.execute(
          "INSERT INTO github_pr_installation (cooldownUntil, installationId, leaseExpiresAt, leaseToken) VALUES (NULL, '7', NULL, '0123456789abcdef0123456789abcdef')",
        ),
      ).rejects.toThrow()
      await after.execute(
        "INSERT INTO github_pr_installation (cooldownUntil, installationId, leaseExpiresAt, leaseToken) VALUES (NULL, '550112', 2, '0123456789abcdef0123456789abcdef')",
      )
    } finally {
      after.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: 49,
    })
    const kept = createClient({ url })
    try {
      expect(
        (
          await kept.execute(
            "SELECT id, failStreak FROM issue_github_pr WHERE id = 'l1'",
          )
        ).rows,
      ).toEqual([{ failStreak: 0, id: "l1" }])
      expect(
        (await kept.execute("SELECT count(*) AS n FROM github_pr_installation"))
          .rows,
      ).toEqual([{ n: 1 }])
    } finally {
      kept.close()
    }
  })

  test("0043 gives in-flight uploads a fresh grace and never moves a marker back", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.filter((tag) => tag < "0043")
    expect(oldTags.at(-1)).toBe("0042_attachment_blob_chunk")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags)
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: oldTags.length,
      skipped: 0,
    })

    const old = 1_600_000_000_000
    const refAt = 1_700_000_000_000
    const future = 4_102_444_800_000
    const before = createClient({ url })
    try {
      await before.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u', 'U', 'u@x', 1, 1, 1)",
      )
      await before.execute(
        "INSERT INTO workspace (id, name, slug, createdAt, updatedAt) VALUES ('w', 'W', 'w', 1, 1)",
      )
      const attach = (id: string, status: string, updatedAt: number) =>
        before.execute({
          sql: `INSERT INTO attachment (
            byteSize, createdAt, createdByUserId, filename, id, idempotencyKey,
            mediaType, sha256, status, targetId, targetType, updatedAt, workspaceId
          ) VALUES (13, ?, 'u', ?, ?, NULL, 'application/octet-stream', ?, ?, 'i', 'issue', ?, 'w')`,
          args: [updatedAt, `${id}.bin`, id, "0".repeat(64), status, updatedAt],
        })
      await attach("a-legacy", "uploading", old)
      await attach("a-future", "uploading", future)
      await attach("a-nochunk", "uploading", old)
      await attach("a-ready", "ready", old)
      await attach("a-ref", "uploading", old)
      await attach("a-ref-old", "uploading", 1_800_000_000_000)
      for (const id of ["a-legacy", "a-future", "a-ready"])
        await before.execute({
          sql: "INSERT INTO attachment_chunk (attachmentId, byteSize, data, `index`) VALUES (?, 1, x'00', 0)",
          args: [id],
        })
      for (const id of ["a-ref", "a-ref-old"])
        await before.execute({
          sql: "INSERT INTO attachment_blob_chunk (attachmentId, chunkIndex, byteSize, createdAt) VALUES (?, 0, 1, ?)",
          args: [id, refAt],
        })
    } finally {
      before.close()
    }

    // The upgrade run is isolated to a journal through 0043 (a later
    // migration joins the real journal and would ride along on this
    // statement-level proof of 0043 itself).
    const upgradeDir = tempDir()
    const graceTags = tags.filter((tag) => tag < "0044")
    writeFixture(upgradeDir, {}, graceTags)
    for (const tag of graceTags)
      copyFileSync(
        join(migrationsDir, `${tag}.sql`),
        join(upgradeDir, `${tag}.sql`),
      )
    const t0 = Date.now()
    expect(await migrateLibsql({ DATABASE_URL: url }, upgradeDir)).toEqual({
      applied: 1,
      skipped: oldTags.length,
    })
    const t1 = Date.now()

    const client = createClient({ url })
    try {
      const marker = async (id: string) => {
        const rows = await client.execute(
          "SELECT updatedAt, status FROM attachment WHERE id = ?",
          [id],
        )
        const row = rows.rows[0]
        if (!row) throw new Error(`missing ${id}`)
        return {
          updatedAt: Number(row.updatedAt),
          status: String(row.status),
        }
      }
      // Undatable legacy progress gets the fresh full grace, never a step back.
      const legacy = await marker("a-legacy")
      expect(legacy.status).toBe("uploading")
      expect(legacy.updatedAt).toBeGreaterThanOrEqual(t0 - 1000)
      expect(legacy.updatedAt).toBeLessThanOrEqual(t1)
      // A marker ahead of the migration clock is already in the grace: untouched.
      expect(await marker("a-future")).toEqual({
        updatedAt: future,
        status: "uploading",
      })
      // No chunks means the creation marker is truthful: untouched.
      expect(await marker("a-nochunk")).toEqual({
        updatedAt: old,
        status: "uploading",
      })
      // Ready rows never move.
      expect(await marker("a-ready")).toEqual({
        updatedAt: old,
        status: "ready",
      })
      // Datable blob progress moves exactly to the newest reference, and a
      // row already past it stays put.
      expect(await marker("a-ref")).toEqual({
        updatedAt: refAt,
        status: "uploading",
      })
      expect(await marker("a-ref-old")).toEqual({
        updatedAt: 1_800_000_000_000,
        status: "uploading",
      })
    } finally {
      client.close()
    }
    // One time per database: the replay of the isolated journal is a no-op.
    expect(await migrateLibsql({ DATABASE_URL: url }, upgradeDir)).toEqual({
      applied: 0,
      skipped: graceTags.length,
    })
  })

  test("0044 adds telegram_connection on a database at 0043, keeps rows, cascades and replays as a no-op", async () => {
    // Apply the full journal from the fixture at 0043, including the
    // link, queue, cursor, and per-bot delivery gate migrations.
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const baseTags = tags.filter((tag) => tag < "0044")
    expect(baseTags.at(-1)).toBe("0043_preserve_inflight_attachment_uploads")
    writeFixture(dir, {}, baseTags)
    for (const tag of baseTags)
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: baseTags.length,
      skipped: 0,
    })

    const before = createClient({ url })
    try {
      await before.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u', 'U', 'u@x', 1, 1, 1)",
      )
      await before.execute(
        "INSERT INTO workspace (id, name, slug, createdAt, updatedAt) VALUES ('w', 'W', 'w', 1, 1)",
      )
      await before.execute(
        "INSERT INTO workspace_membership (createdAt, email, id, role, updatedAt, userId, workspaceId) VALUES (1, 'u@x', 'm-1', 'member', 1, 'u', 'w')",
      )
      await before.execute(
        "INSERT INTO user_preference (key, updatedAt, userId, value, workspaceId) VALUES ('notification.commented', 1, 'u', 'off', 'w')",
      )
      const absent = await before.execute(
        "SELECT name FROM sqlite_master WHERE name = 'telegram_connection'",
      )
      expect(absent.rows).toHaveLength(0)
    } finally {
      before.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 6,
      skipped: baseTags.length,
    })
    const client = createClient({ url })
    try {
      await client.execute("PRAGMA foreign_keys = ON")
      // 0045 and 0047 registered the queue and the per-bot gate as empty
      // tables on the same run.
      expect(
        (await client.execute("SELECT count(*) AS n FROM telegram_delivery"))
          .rows,
      ).toEqual([{ n: 0 }])
      expect(
        (
          await client.execute(
            "SELECT count(*) AS n FROM telegram_delivery_gate",
          )
        ).rows,
      ).toEqual([{ n: 0 }])
      const table = await client.execute(
        "SELECT sql FROM sqlite_master WHERE name = 'telegram_connection'",
      )
      expect(table.rows).toHaveLength(1)
      // The membership is the cascade anchor of the link (CIN-76).
      expect(String(table.rows[0]?.sql)).toContain(
        "`membershipId` text NOT NULL REFERENCES `workspace_membership`(`id`) ON DELETE CASCADE",
      )
      const indexNames = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'telegram_connection' ORDER BY name",
      )
      expect(indexNames.rows.map((row) => String(row.name))).toEqual([
        "sqlite_autoindex_telegram_connection_1",
        "telegram_connection_start_code_digest_uq",
        "telegram_connection_user_workspace_uq",
        "telegram_connection_workspace_id_idx",
      ])
      await client.execute(
        "INSERT INTO telegram_connection (chatIdCipher, createdAt, id, membershipId, startCodeDigest, startCodeExpiresAt, updatedAt, userId, workspaceId) VALUES ('v1.iv.sealed', 1, 'tc-1', 'm-1', NULL, NULL, 1, 'u', 'w')",
      )
      await client.execute("DELETE FROM workspace_membership WHERE id = 'm-1'")
      expect(
        (await client.execute("SELECT count(*) AS n FROM telegram_connection"))
          .rows,
      ).toEqual([{ n: 0 }])
      expect(
        (
          await client.execute(
            "SELECT value FROM user_preference WHERE key = 'notification.commented'",
          )
        ).rows,
      ).toEqual([{ value: "off" }])
      expect((await client.execute("PRAGMA integrity_check")).rows).toEqual([
        { integrity_check: "ok" },
      ])
      expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual(
        [],
      )
    } finally {
      client.close()
    }
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: tags.length,
    })
  })

  test("0046 adds telegram_poll_cursor on a database at 0045, keeps links and constraints, and replays as a no-op", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const baseTags = tags.filter((tag) => tag < "0046")
    expect(baseTags.at(-1)).toBe("0045_telegram_delivery")
    writeFixture(dir, {}, baseTags)
    for (const tag of baseTags)
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: baseTags.length,
      skipped: 0,
    })

    const before = createClient({ url })
    try {
      await before.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u', 'U', 'u@x', 1, 1, 1)",
      )
      await before.execute(
        "INSERT INTO workspace (id, name, slug, createdAt, updatedAt) VALUES ('w', 'W', 'w', 1, 1)",
      )
      await before.execute(
        "INSERT INTO workspace_membership (createdAt, email, id, role, updatedAt, userId, workspaceId) VALUES (1, 'u@x', 'm-1', 'member', 1, 'u', 'w')",
      )
      await before.execute(
        "INSERT INTO telegram_connection (authVersion, chatIdCipher, createdAt, id, membershipId, startCodeDigest, startCodeExpiresAt, updatedAt, userId, workspaceId) VALUES ('av-1', 'v1.iv.sealed', 1, 'tc-1', 'm-1', NULL, NULL, 1, 'u', 'w')",
      )
      const absent = await before.execute(
        "SELECT name FROM sqlite_master WHERE name = 'telegram_poll_cursor'",
      )
      expect(absent.rows).toHaveLength(0)
    } finally {
      before.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: tags.length - baseTags.length,
      skipped: baseTags.length,
    })
    const client = createClient({ url })
    try {
      await client.execute("PRAGMA foreign_keys = ON")
      // The cursor starts empty: the first poll seeds its own row.
      expect(
        (await client.execute("SELECT count(*) AS n FROM telegram_poll_cursor"))
          .rows,
      ).toEqual([{ n: 0 }])
      const table = await client.execute(
        "SELECT sql FROM sqlite_master WHERE name = 'telegram_poll_cursor'",
      )
      expect(table.rows).toHaveLength(1)
      expect(String(table.rows[0]?.sql)).toContain(
        "telegram_poll_cursor_limits_check",
      )
      // The link survives the upgrade exactly as it was: the delivery
      // authorization is untouched by an operational cursor.
      expect(
        (
          await client.execute(
            "SELECT authVersion, chatIdCipher FROM telegram_connection WHERE id = 'tc-1'",
          )
        ).rows,
      ).toEqual([{ authVersion: "av-1", chatIdCipher: "v1.iv.sealed" }])
      expect((await client.execute("PRAGMA integrity_check")).rows).toEqual([
        { integrity_check: "ok" },
      ])
      expect((await client.execute("PRAGMA foreign_key_check")).rows).toEqual(
        [],
      )

      // Mutation captured: without the CHECK, any of these rewrites the
      // operational state into something the consumer cannot trust.
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('007', 1, 0, NULL, NULL)",
        ),
      ).rejects.toThrow("CHECK constraint failed")
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('bot789', 1, 0, NULL, NULL)",
        ),
      ).rejects.toThrow("CHECK constraint failed")
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES (?, 1, 0, NULL, NULL)",
          ["1".repeat(21)],
        ),
      ).rejects.toThrow("CHECK constraint failed")
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('789', 1, -1, NULL, NULL)",
        ),
      ).rejects.toThrow("CHECK constraint failed")
      // A claim is a pair: an owner without an expiry (or the reverse) is a
      // lease that can never be retaken or never released.
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('789', 1, 0, 'op-1', NULL)",
        ),
      ).rejects.toThrow("CHECK constraint failed")
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('789', 1, 0, NULL, 99)",
        ),
      ).rejects.toThrow("CHECK constraint failed")
      await client.execute(
        "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('789', 1, 0, 'op-1', 99)",
      )
      await expect(
        client.execute(
          "INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES ('789', 1, 0, NULL, NULL)",
        ),
      ).rejects.toThrow("UNIQUE constraint failed")
    } finally {
      client.close()
    }
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: tags.length,
    })
  })

  test("baselines an imported schema and preserves user", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    expect(tags.at(-1)).toBe("0049_github_pr_refresh")
    expect(tags).toHaveLength(49)
    // The baseline runner intentionally remains pinned at 0041; apply adds 0042 through 0049.
    const baselineTags = tags.filter((tag) => tag <= "0041_project_lifecycle")
    expect(baselineTags).toHaveLength(41)

    await migrateLibsql({ DATABASE_URL: url }, migrationsDir)
    const prep = createClient({ url })
    try {
      await prep.execute({
        sql: `INSERT INTO user (
          id, name, email, emailVerified, createdAt, updatedAt, role, banned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: ["user-1", "Ada", "ada@example.com", 0, 1, 1, "user", 0],
      })
      await prep.execute("DELETE FROM __migrations")
    } finally {
      prep.close()
    }

    const env = { ...process.env, DATABASE_URL: url }
    Reflect.deleteProperty(env, "DATABASE_AUTH_TOKEN")
    const result = spawnSync(
      "bun",
      ["scripts/migrate-libsql.ts", "--baseline"],
      { cwd: process.cwd(), env, encoding: "utf8" },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(`baselined=${baselineTags.length}\n`)
    expect(result.stdout).not.toContain(url)
    expect(formatBaseline({ baselined: baselineTags.length })).toBe(
      `baselined=${baselineTags.length}`,
    )

    const client = createClient({ url })
    try {
      const user = await client.execute("SELECT name FROM user WHERE id = ?", [
        "user-1",
      ])
      expect(user.rows.map((row) => column(row, "name"))).toEqual(["Ada"])
      const applied = await client.execute(
        "SELECT name FROM __migrations ORDER BY rowid",
      )
      expect(applied.rows.map((row) => column(row, "name"))).toEqual(
        baselineTags,
      )
    } finally {
      client.close()
    }
  })

  test("refuses to baseline an empty database and inserts nothing", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    await expect(
      baselineLibsql({ DATABASE_URL: url }, defaultMigrationsDir()),
    ).rejects.toThrow("schema is missing the journal sentinel")

    const client = createClient({ url })
    try {
      const master = await client.execute("SELECT name FROM sqlite_master")
      const names = master.rows.map((row) => column(row, "name"))
      expect(names).not.toContain("__migrations")
      expect(names).not.toContain("user")
    } finally {
      client.close()
    }
  })

  test("refuses to baseline an imported schema migrated through 0025", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0026_api_key_audit_event"))
    expect(oldTags.at(-1)).toBe("0025_activity_event_append_only")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      const priorSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["artifact_workspace_deleted_updated_idx"],
      )
      expect(priorSentinel.rows).toHaveLength(1)
      const currentSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["api_key_audit_event_no_delete"],
      )
      expect(currentSentinel.rows).toHaveLength(0)
    } finally {
      client.close()
    }

    await expect(
      baselineLibsql({ DATABASE_URL: url }, migrationsDir),
    ).rejects.toThrow("schema is missing the journal sentinel")

    const check = createClient({ url })
    try {
      const recorded = await check.execute("SELECT name FROM __migrations")
      expect(recorded.rows).toHaveLength(0)
      const table = await check.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'artifact'",
      )
      expect(table.rows).toHaveLength(1)
      const intake = await check.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'intake'",
      )
      expect(intake.rows).toHaveLength(1)
      const applied = await check.execute("SELECT name FROM __migrations")
      expect(applied.rows).toHaveLength(0)
    } finally {
      check.close()
    }
  })

  test("refuses to baseline when __migrations already has a row", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    await migrateLibsql({ DATABASE_URL: url }, migrationsDir)

    await expect(
      baselineLibsql({ DATABASE_URL: url }, migrationsDir),
    ).rejects.toThrow("__migrations is not empty")

    const client = createClient({ url })
    try {
      const count = await client.execute(
        "SELECT COUNT(*) AS n FROM __migrations",
      )
      expect(count.rows[0]?.n).toBe(tags.length)
    } finally {
      client.close()
    }
  })

  test("refuses to baseline a 0026 schema the journal has outgrown", async () => {
    // An imported database at 0026 lacks the 0027 columns: recording 0027 as
    // applied would make the next apply skip it for good.
    const dir = tempDir()
    const url = fileUrl(dir)
    const client = createClient({ url })
    try {
      await client.execute("CREATE TABLE api_key_audit_event (id text)")
      await client.execute(
        "CREATE TRIGGER api_key_audit_event_no_delete BEFORE DELETE ON api_key_audit_event BEGIN SELECT RAISE(ABORT, 'api_key_audit_event is append-only'); END",
      )
    } finally {
      client.close()
    }
    await expect(
      baselineLibsql({ DATABASE_URL: url }, defaultMigrationsDir()),
    ).rejects.toThrow("schema is missing the journal sentinel")
  })

  test("refuses to baseline a 0028 schema without attachment storage", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0029_attachment"))
    expect(oldTags.at(-1)).toBe("0028_embedding")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      const priorSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["embedding_workspace_target_idx"],
      )
      expect(priorSentinel.rows).toHaveLength(1)

      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
      const recorded = await client.execute("SELECT name FROM __migrations")
      expect(recorded.rows).toHaveLength(0)
      const storage = await client.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('attachment', 'attachment_chunk')",
      )
      expect(storage.rows).toHaveLength(0)
    } finally {
      client.close()
    }
  })

  test("refuses to baseline a 0029 schema without workspace slugs", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0030_workspace_slug"))
    expect(oldTags.at(-1)).toBe("0029_attachment")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      const priorSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["attachment_chunk"],
      )
      expect(priorSentinel.rows).toHaveLength(1)

      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
      const recorded = await client.execute("SELECT name FROM __migrations")
      expect(recorded.rows).toHaveLength(0)
      const slug = await client.execute(
        "SELECT name FROM pragma_table_info('workspace') WHERE name = 'slug'",
      )
      expect(slug.rows).toHaveLength(0)
    } finally {
      client.close()
    }
  })

  test("refuses to baseline a 0030 schema without webhooks", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0031_webhooks"))
    expect(oldTags.at(-1)).toBe("0030_workspace_slug")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      const priorSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["workspace_slug_unique"],
      )
      expect(priorSentinel.rows).toHaveLength(1)

      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
      const recorded = await client.execute("SELECT name FROM __migrations")
      expect(recorded.rows).toHaveLength(0)
      const storage = await client.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('webhook', 'webhook_delivery')",
      )
      expect(storage.rows).toHaveLength(0)
    } finally {
      client.close()
    }
  })

  test("applies 0031 through 0049 on a database at 0030 and keeps its rows", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0031_webhooks"))
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)
    const before = createClient({ url })
    try {
      await before.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'U', 'u@x', 1, 1, 1)",
      )
    } finally {
      before.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 19,
      skipped: tags.length - 19,
    })
    const after = createClient({ url })
    try {
      const users = await after.execute("SELECT id FROM user")
      expect(users.rows).toHaveLength(1)
      const objects = await after.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('webhook', 'webhook_delivery', 'webhook_delivery_due_idx', 'webhook_delivery_webhook_event_uq', 'webhook_delivery_pending_head_idx', 'webhook_delivery_pending_lease_idx', 'issue_key_alias', 'issue_key_alias_workspace_key_unique')",
      )
      expect(objects.rows).toHaveLength(8)
    } finally {
      after.close()
    }
  })

  test("refuses to baseline a 0031 schema without favorites", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0032_favorites"))
    expect(oldTags.at(-1)).toBe("0031_webhooks")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      const priorSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["webhook_delivery_due_idx"],
      )
      expect(priorSentinel.rows).toHaveLength(1)

      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
      const recorded = await client.execute("SELECT name FROM __migrations")
      expect(recorded.rows).toHaveLength(0)
      const storage = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = 'favorite'",
      )
      expect(storage.rows).toHaveLength(0)
    } finally {
      client.close()
    }
  })

  test("refuses to baseline a 0032 schema without issue subscriptions", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0033_issue_subscription"))
    expect(oldTags.at(-1)).toBe("0032_favorites")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)

    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      const priorSentinel = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = ?",
        ["favorite_user_workspace_position_idx"],
      )
      expect(priorSentinel.rows).toHaveLength(1)

      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
      const recorded = await client.execute("SELECT name FROM __migrations")
      expect(recorded.rows).toHaveLength(0)
      const storage = await client.execute(
        "SELECT name FROM sqlite_master WHERE name = 'issue_subscription'",
      )
      expect(storage.rows).toHaveLength(0)
    } finally {
      client.close()
    }
  })

  test("0032 seeds the assistant per membership and copies view favorites in order", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0032_favorites"))
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)
    const before = createClient({ url })
    try {
      for (const id of ["u1", "u2"]) {
        await before.execute({
          sql: "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1, 1)",
          args: [id, id, `${id}@x`],
        })
      }
      for (const id of ["w1", "w2"]) {
        await before.execute({
          sql: "INSERT INTO workspace (id, name, slug, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1)",
          args: [id, id, id],
        })
      }
      // u1 is in both workspaces, u2 only in w1.
      for (const [id, workspaceId, userId] of [
        ["m1", "w1", "u1"],
        ["m2", "w2", "u1"],
        ["m3", "w1", "u2"],
      ]) {
        await before.execute({
          sql: "INSERT INTO workspace_membership (id, workspaceId, userId, email, role, createdAt, updatedAt) VALUES (?, ?, ?, ?, 'member', 1, 1)",
          args: [id, workspaceId, userId, `${userId}@x`],
        })
      }
      for (const [id, workspaceId] of [
        ["va", "w1"],
        ["vb", "w1"],
        ["vc", "w1"],
        ["vd", "w2"],
      ]) {
        await before.execute({
          sql: "INSERT INTO view (id, workspaceId, name, visibility, ownerUserId, createdAt, updatedAt) VALUES (?, ?, ?, 'workspace', 'u1', 1, 1)",
          args: [id, workspaceId, id],
        })
      }
      // u1 favorited vb first, then va, then vd (other workspace), then vc;
      // u2 favorited va.
      for (const [userId, viewId, createdAt] of [
        ["u1", "vb", 10],
        ["u1", "va", 20],
        ["u1", "vd", 30],
        ["u1", "vc", 40],
        ["u2", "va", 15],
      ]) {
        await before.execute({
          sql: "INSERT INTO view_favorite (userId, viewId, createdAt) VALUES (?, ?, ?)",
          args: [userId, viewId, createdAt],
        })
      }
    } finally {
      before.close()
    }

    const throughFavorites = tags.slice(0, tags.indexOf("0032_favorites") + 1)
    writeFixture(dir, {}, throughFavorites)
    copyFileSync(
      join(migrationsDir, "0032_favorites.sql"),
      join(dir, "0032_favorites.sql"),
    )
    expect(await migrateLibsql({ DATABASE_URL: url }, dir)).toEqual({
      applied: 1,
      skipped: 31,
    })
    const after = createClient({ url })
    try {
      const rows = await after.execute(
        "SELECT userId, workspaceId, kind, targetId, position FROM favorite ORDER BY userId, workspaceId, position",
      )
      expect(
        rows.rows.map((row) =>
          [
            column(row, "userId"),
            column(row, "workspaceId"),
            column(row, "kind"),
            column(row, "targetId"),
            String(row.position),
          ].join(":"),
        ),
      ).toEqual([
        "u1:w1:page:assistant:0",
        "u1:w1:view:vb:1",
        "u1:w1:view:va:2",
        "u1:w1:view:vc:3",
        "u1:w2:page:assistant:0",
        "u1:w2:view:vd:1",
        "u2:w1:page:assistant:0",
        "u2:w1:view:va:1",
      ])
      // The old table stays whole for the rollback version.
      const old = await after.execute("SELECT count(*) AS n FROM view_favorite")
      expect(Number(old.rows[0]?.n)).toBe(5)
      const ids = await after.execute(
        "SELECT count(DISTINCT id) AS n FROM favorite",
      )
      expect(Number(ids.rows[0]?.n)).toBe(8)
    } finally {
      after.close()
    }
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 17,
      skipped: 32,
    })
    const cleaned = createClient({ url })
    try {
      expect(
        (await cleaned.execute("SELECT kind FROM favorite ORDER BY id")).rows,
      ).toEqual(Array.from({ length: 5 }, () => ({ kind: "view" })))
      expect(
        (await cleaned.execute("SELECT count(*) AS n FROM view_favorite")).rows,
      ).toEqual([{ n: 5 }])
    } finally {
      cleaned.close()
    }
  })

  test("0033 adds issue_subscription on a database at 0032, keeps its rows and replays as a no-op", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.slice(0, tags.indexOf("0033_issue_subscription"))
    expect(oldTags.at(-1)).toBe("0032_favorites")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)
    const before = createClient({ url })
    try {
      await before.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'U', 'u@x', 1, 1, 1)",
      )
      const absent = await before.execute(
        "SELECT name FROM sqlite_master WHERE name = 'issue_subscription'",
      )
      expect(absent.rows).toHaveLength(0)
    } finally {
      before.close()
    }

    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 17,
      skipped: tags.length - 17,
    })
    expect(await migrateLibsql({ DATABASE_URL: url }, migrationsDir)).toEqual({
      applied: 0,
      skipped: tags.length,
    })
    const after = createClient({ url })
    try {
      expect((await after.execute("SELECT id FROM user")).rows).toHaveLength(1)
      const objects = await after.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('issue_subscription', 'issue_subscription_user_workspace_state_idx', 'sqlite_autoindex_issue_subscription_1') ORDER BY name",
      )
      expect(objects.rows.map((row) => column(row, "name"))).toEqual([
        "issue_subscription",
        "issue_subscription_user_workspace_state_idx",
        "sqlite_autoindex_issue_subscription_1",
      ])
      const foreignKeys = await after.execute(
        "PRAGMA foreign_key_list(issue_subscription)",
      )
      expect(
        foreignKeys.rows
          .map((row) => `${column(row, "table")}:${column(row, "on_delete")}`)
          .sort(),
      ).toEqual(["issue:CASCADE", "user:CASCADE", "workspace:CASCADE"])
      await expect(
        after.execute(
          "INSERT INTO issue_subscription (issueId, userId, workspaceId, state, createdAt, updatedAt) VALUES ('i', 'u1', 'w', 'muted', 1, 1)",
        ),
      ).rejects.toThrow("CHECK constraint failed")
    } finally {
      after.close()
    }
  })

  // Mutation captured: the 0033 sentinel would baseline a schema without bot columns.
  test("refuses to baseline a 0033 schema without agent users", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const tags = migrationTags(migrationsDir)
    const oldTags = tags.filter((tag) => tag < "0034")
    expect(oldTags.at(-1)).toBe("0033_issue_subscription")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)
    const client = createClient({ url })
    try {
      await client.execute("DELETE FROM __migrations")
      await expect(baselineMigrations(client, migrationsDir)).rejects.toThrow(
        "schema is missing the journal sentinel",
      )
      expect(
        (await client.execute("SELECT name FROM __migrations")).rows,
      ).toEqual([])
      const columns = await client.execute("PRAGMA table_info(user)")
      expect(columns.rows.map((row) => row.name)).not.toContain("kind")
    } finally {
      client.close()
    }
  })

  // Mutations captured: dropping CHECK or changing either FK deletion action breaks persisted state.
  test("0034 upgrades 0033 with human defaults, FK behavior and idempotent CLI replay", async () => {
    const dir = tempDir()
    const url = fileUrl(dir)
    const migrationsDir = defaultMigrationsDir()
    const oldTags = migrationTags(migrationsDir).filter((tag) => tag < "0034")
    writeFixture(dir, {}, oldTags)
    for (const tag of oldTags) {
      copyFileSync(join(migrationsDir, `${tag}.sql`), join(dir, `${tag}.sql`))
    }
    await migrateLibsql({ DATABASE_URL: url }, dir)
    const client = createClient({ url })
    try {
      await client.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('owner', 'Owner', 'owner@x', 1, 1, 1)",
      )
      await client.execute(
        "INSERT INTO workspace (id, name, slug, createdAt, updatedAt) VALUES ('w', 'Workspace', 'w', 1, 1)",
      )
      for (const expected of [
        "applied=16 skipped=33\n",
        "applied=0 skipped=49\n",
      ]) {
        const run = spawnSync("bun", ["run", "db:migrate:libsql"], {
          cwd: process.cwd(),
          encoding: "utf8",
          env: { ...process.env, DATABASE_URL: url, DATABASE_AUTH_TOKEN: "" },
        })
        expect(run.status, run.stderr).toBe(0)
        expect(run.stdout).toBe(expected)
      }
      expect(
        (
          await client.execute(
            "SELECT kind, agentOwnerUserId, agentWorkspaceId FROM user WHERE id = 'owner'",
          )
        ).rows,
      ).toEqual([
        { kind: "human", agentOwnerUserId: null, agentWorkspaceId: null },
      ])
      await expect(
        client.execute("UPDATE user SET kind = 'robot' WHERE id = 'owner'"),
      ).rejects.toThrow("CHECK constraint failed")
      await client.execute(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, kind, agentOwnerUserId, agentWorkspaceId) VALUES ('agent', 'Agent', 'agent@x', 1, 1, 1, 'agent', 'owner', 'w')",
      )
      await client.execute("PRAGMA foreign_keys = ON")
      await client.execute("DELETE FROM user WHERE id = 'owner'")
      expect(
        (
          await client.execute(
            "SELECT agentOwnerUserId FROM user WHERE id = 'agent'",
          )
        ).rows,
      ).toEqual([{ agentOwnerUserId: null }])
      await client.execute("DELETE FROM workspace WHERE id = 'w'")
      expect((await client.execute("SELECT id FROM user")).rows).toEqual([])
    } finally {
      client.close()
    }
  })

  test("baselines from the journal without reading sql files", async () => {
    const dir = tempDir()
    writeFixture(dir, {}, [
      "0002_second",
      "0001_first",
      "0034_agent_user",
      "0035_data",
      "0036_agent_run_context",
      "0037_page_presence",
      "0038_collab_document",
      "0039_webhook_delivery_backlog",
      "0040_issue_key_alias",
      "0041_project_lifecycle",
    ])
    const url = fileUrl(dir)
    const client = createClient({ url })
    try {
      await client.execute("CREATE TABLE intake (sourceAgentDraftId text)")
      await client.execute(
        "CREATE UNIQUE INDEX intake_source_agent_draft_unique ON intake (sourceAgentDraftId)",
      )
      await client.execute(
        "CREATE TABLE artifact (workspaceId text, deletedAt integer, updatedAt integer)",
      )
      await client.execute(
        "CREATE INDEX artifact_workspace_deleted_updated_idx ON artifact (workspaceId, deletedAt, updatedAt)",
      )
      await client.execute("CREATE TABLE api_key_audit_event (id text)")
      await client.execute(
        "CREATE TRIGGER api_key_audit_event_no_delete BEFORE DELETE ON api_key_audit_event BEGIN SELECT RAISE(ABORT, 'api_key_audit_event is append-only'); END",
      )
      await client.execute(
        "CREATE TABLE issue (workspaceId text, deletedAt integer, archivedAt integer)",
      )
      await client.execute(
        "CREATE INDEX issue_workspace_deleted_archived_idx ON issue (workspaceId, deletedAt, archivedAt)",
      )
      // Preserve prior sentinels to prove they no longer identify the current
      // journal. The 0041 project lifecycle index is now the final object.
      await client.execute(
        "CREATE TABLE embedding (id text PRIMARY KEY, workspaceId text, targetType text, targetId text, model text, dimensions integer, contentHash text, vector blob, updatedAt integer)",
      )
      await client.execute(
        "CREATE UNIQUE INDEX embedding_workspace_target_model_uq ON embedding (workspaceId, targetType, targetId, model)",
      )
      await client.execute(
        "CREATE INDEX embedding_workspace_target_idx ON embedding (workspaceId, targetType)",
      )
      await client.execute("CREATE TABLE attachment_chunk (attachmentId text)")
      await client.execute("CREATE TABLE workspace (slug text)")
      await client.execute(
        "CREATE UNIQUE INDEX workspace_slug_unique ON workspace (slug)",
      )
      await client.execute(
        "CREATE TABLE webhook_delivery (status text, nextAttemptAt integer, webhookId text, leaseUntil integer)",
      )
      await client.execute(
        "CREATE INDEX webhook_delivery_due_idx ON webhook_delivery (status, nextAttemptAt)",
      )
      await client.execute(
        "CREATE INDEX webhook_delivery_pending_lease_idx ON webhook_delivery (webhookId, leaseUntil) WHERE status = 'pending'",
      )
      await client.execute(
        "CREATE TABLE favorite (userId text, workspaceId text, position integer)",
      )
      await client.execute(
        "CREATE INDEX favorite_user_workspace_position_idx ON favorite (userId, workspaceId, position)",
      )
      await client.execute(
        "CREATE TABLE issue_subscription (userId text, workspaceId text, state text)",
      )
      await client.execute(
        "CREATE INDEX issue_subscription_user_workspace_state_idx ON issue_subscription (userId, workspaceId, state)",
      )
      await client.execute(
        "CREATE TABLE user (agentWorkspaceId text, kind text)",
      )
      await client.execute(
        "CREATE INDEX user_agent_workspace_idx ON user (agentWorkspaceId, kind)",
      )
      await client.execute(
        "CREATE TABLE agent_run_context (runId text, position integer, contextType text, contextId text)",
      )
      await client.execute(
        "CREATE INDEX agent_run_context_type_id_idx ON agent_run_context (contextType, contextId)",
      )
      await client.execute("CREATE TABLE collab_document (workspaceId text)")
      await client.execute(
        "CREATE INDEX collab_document_workspace_idx ON collab_document (workspaceId)",
      )
      await client.execute("CREATE TABLE page_presence (userId text)")
      await client.execute(
        "CREATE INDEX page_presence_user_idx ON page_presence (userId)",
      )
      await client.execute(
        "CREATE TABLE issue_key_alias (workspaceId text, key text, issueId text, createdAt integer)",
      )
      await client.execute(
        "CREATE UNIQUE INDEX issue_key_alias_workspace_key_unique ON issue_key_alias (workspaceId, key)",
      )
      await client.execute(
        "CREATE INDEX issue_key_alias_issue_idx ON issue_key_alias (issueId)",
      )
      await client.execute(
        "CREATE TABLE project (workspaceId text, deletedAt integer)",
      )
      await client.execute(
        "CREATE INDEX project_workspace_deleted_idx ON project (workspaceId, deletedAt)",
      )
    } finally {
      client.close()
    }

    const counts = await baselineLibsql({ DATABASE_URL: url }, dir)
    expect(counts).toEqual({ baselined: 10 })

    const check = createClient({ url })
    try {
      const applied = await check.execute(
        "SELECT name FROM __migrations ORDER BY rowid",
      )
      expect(applied.rows.map((row) => column(row, "name"))).toEqual([
        "0002_second",
        "0001_first",
        "0034_agent_user",
        "0035_data",
        "0036_agent_run_context",
        "0037_page_presence",
        "0038_collab_document",
        "0039_webhook_delivery_backlog",
        "0040_issue_key_alias",
        "0041_project_lifecycle",
      ])
    } finally {
      check.close()
    }
  })

  test("unknown argument fails without printing the environment", () => {
    expect(parseMigrateArgs(["bun", "scripts/migrate-libsql.ts"])).toBe("apply")
    expect(
      parseMigrateArgs(["bun", "scripts/migrate-libsql.ts", "--baseline"]),
    ).toBe("baseline")
    expect(() =>
      parseMigrateArgs(["bun", "scripts/migrate-libsql.ts", "--nope"]),
    ).toThrow("unknown argument")

    const url = "libsql://db.example?authToken=super-secret-token"
    const env = { ...process.env }
    env.DATABASE_URL = url
    env.DATABASE_AUTH_TOKEN = "super-secret-token"
    const result = spawnSync("bun", ["scripts/migrate-libsql.ts", "--nope"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("unknown argument")
    const output = `${result.stdout}${result.stderr}`
    expect(output).not.toContain("super-secret-token")
    expect(output).not.toContain("libsql://")
    expect(output).not.toContain("baselined=")
    expect(output).not.toContain("applied=")
  })
})
