import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { afterEach, describe, expect, test } from "vitest"
import {
  CINZEL_ROOT_EMAIL,
  LEGACY_ROOT_EMAIL,
  migrateRootIdentity,
} from "./cinzel-migrate-identity"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { force: true, recursive: true })
})

async function database() {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-identity-migration-"))
  dirs.push(dir)
  const client = createClient({ url: `file:${join(dir, "identity.db")}` })
  await client.execute(
    "CREATE TABLE user (id text PRIMARY KEY, email text NOT NULL UNIQUE)",
  )
  return client
}

async function emailFor(client: ReturnType<typeof createClient>, id: string) {
  const result = await client.execute({
    sql: "SELECT email FROM user WHERE id = ?",
    args: [id],
  })
  return result.rows[0]?.email
}

describe("Cinzel root identity migration", () => {
  test("renames the legacy row and preserves its user id", async () => {
    const client = await database()
    try {
      await client.execute({
        sql: "INSERT INTO user (id, email) VALUES (?, ?)",
        args: ["root-user-1", LEGACY_ROOT_EMAIL],
      })

      await expect(migrateRootIdentity(client)).resolves.toEqual({
        action: "renamed",
        userId: "root-user-1",
      })
      await expect(emailFor(client, "root-user-1")).resolves.toBe(
        CINZEL_ROOT_EMAIL,
      )
    } finally {
      client.close()
    }
  })

  test("is idempotent when only the canonical row already exists", async () => {
    const client = await database()
    try {
      await client.execute({
        sql: "INSERT INTO user (id, email) VALUES (?, ?)",
        args: ["root-user-2", CINZEL_ROOT_EMAIL],
      })

      await expect(migrateRootIdentity(client)).resolves.toEqual({
        action: "already-new",
        userId: "root-user-2",
      })
      await expect(emailFor(client, "root-user-2")).resolves.toBe(
        CINZEL_ROOT_EMAIL,
      )
    } finally {
      client.close()
    }
  })

  test("fails closed and leaves both rows unchanged on collision", async () => {
    const client = await database()
    try {
      await client.batch(
        [
          {
            sql: "INSERT INTO user (id, email) VALUES (?, ?)",
            args: ["root-user-legacy", LEGACY_ROOT_EMAIL],
          },
          {
            sql: "INSERT INTO user (id, email) VALUES (?, ?)",
            args: ["root-user-cinzel", CINZEL_ROOT_EMAIL],
          },
        ],
        "write",
      )

      await expect(migrateRootIdentity(client)).rejects.toThrow("collision")
      await expect(emailFor(client, "root-user-legacy")).resolves.toBe(
        LEGACY_ROOT_EMAIL,
      )
      await expect(emailFor(client, "root-user-cinzel")).resolves.toBe(
        CINZEL_ROOT_EMAIL,
      )
    } finally {
      client.close()
    }
  })
})
