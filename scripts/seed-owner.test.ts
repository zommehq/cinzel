import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { verifyPassword } from "better-auth/crypto"
import { drizzle } from "drizzle-orm/libsql"
import { afterEach, describe, expect, test } from "vitest"
import type { AppDatabase } from "@/server/commands/types"
import * as schema from "@/server/db/schema"
import { migrateLibsql } from "./migrate-libsql"
import { parseSeedOwnerArgs, seedOwnerAccount } from "./seed-owner"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function openSeededDb(): Promise<AppDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-seed-owner-"))
  dirs.push(dir)
  const url = `file:${join(dir, "owner.db")}`
  await migrateLibsql({ DATABASE_URL: url })
  return drizzle(createClient({ url }), { schema })
}

describe("parseSeedOwnerArgs", () => {
  test("reads --email and --name in both flag forms", () => {
    expect(
      parseSeedOwnerArgs(["bun", "seed-owner.ts", "--email", "A@Example.com"]),
    ).toEqual({ email: "a@example.com", name: undefined })
    expect(
      parseSeedOwnerArgs([
        "bun",
        "seed-owner.ts",
        "--email=a@example.com",
        "--name=Owner Name",
      ]),
    ).toEqual({ email: "a@example.com", name: "Owner Name" })
  })

  test("refuses a missing or invalid e-mail", () => {
    expect(() => parseSeedOwnerArgs(["bun", "seed-owner.ts"])).toThrow(
      "--email",
    )
    expect(() =>
      parseSeedOwnerArgs(["bun", "seed-owner.ts", "--email", "not-an-email"]),
    ).toThrow("--email")
  })

  test("refuses unknown flags", () => {
    expect(() =>
      parseSeedOwnerArgs([
        "bun",
        "seed-owner.ts",
        "--email",
        "a@example.com",
        "--admin",
      ]),
    ).toThrow("unknown argument")
  })
})

describe("seedOwnerAccount", () => {
  test("creates a verified user with a credential account", async () => {
    const db = await openSeededDb()
    const { userId } = await seedOwnerAccount(db, {
      email: "owner@cinzel.local",
      name: "Owner",
    })

    const user = await db.query.user.findFirst({
      where: (table, { eq }) => eq(table.id, userId),
    })
    expect(user).toMatchObject({
      email: "owner@cinzel.local",
      emailVerified: true,
      name: "Owner",
    })

    const credential = await db.query.account.findFirst({
      where: (table, { and, eq }) =>
        and(eq(table.userId, userId), eq(table.providerId, "credential")),
    })
    expect(credential?.password?.length ?? 0).toBeGreaterThan(0)
    // The password is random and discarded: no guess verifies against it.
    await expect(
      verifyPassword({
        hash: credential?.password ?? "",
        password: "cinzel-dev-password",
      }),
    ).resolves.toBe(false)
  })

  test("refuses an e-mail that already exists, case-free", async () => {
    const db = await openSeededDb()
    await seedOwnerAccount(db, { email: "owner@cinzel.local" })
    await expect(
      seedOwnerAccount(db, { email: "Owner@cinzel.local" }),
    ).rejects.toThrow("already exists")
  })

  test("creates no workspace for the owner", async () => {
    const db = await openSeededDb()
    const { userId } = await seedOwnerAccount(db, {
      email: "owner@cinzel.local",
    })
    const memberships = await db.query.workspaceMembership.findMany({
      where: (table, { eq }) => eq(table.userId, userId),
    })
    expect(memberships).toEqual([])
  })
})
