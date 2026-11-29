/**
 * Seeds the single owner account of a closed production host.
 *
 *   bun run db:seed-owner -- --email <e-mail> [--name <nome>]
 *
 * Reads `DATABASE_URL` and, when set, `DATABASE_AUTH_TOKEN`. Creates one
 * user with `emailVerified = true` and a credential account whose password
 * is 32 random bytes, hashed with the same hasher Better Auth uses, and
 * then discarded — the owner signs in through the "forgot password" flow.
 * No workspace is created; onboarding does that on first sign-in.
 *
 * Refuses when the e-mail already exists. Prints only
 * `created user <e-mail>`; the password is never printed, logged, or stored
 * anywhere but the hash column.
 */
import { randomBytes } from "node:crypto"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createClient } from "@libsql/client"
import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import type { AppDatabase } from "@/server/commands/types"
import { generateId } from "@/server/db/id"
import * as schema from "@/server/db/schema"
import { ensurePrivateSqliteFile } from "./lib/private-sqlite"
import { redactSecrets } from "./lib/redact"

const require = createRequire(import.meta.url)

interface AuthCrypto {
  hashPassword: (password: string) => Promise<string>
}

// Unchecked cast: better-auth/crypto has no exported types for this entrypoint.
const { hashPassword } = require("better-auth/crypto") as AuthCrypto

const usage = "usage: bun run db:seed-owner -- --email <e-mail> [--name <nome>]"

export interface SeedOwnerInput {
  email: string
  name?: string
  now?: Date
}

export function parseSeedOwnerArgs(argv: readonly string[]): SeedOwnerInput {
  const input: SeedOwnerInput = { email: "" }
  const args = argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--") continue
    const eq = arg.indexOf("=")
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    if (flag !== "--email" && flag !== "--name") {
      throw new Error(`unknown argument: ${arg}\n${usage}`)
    }
    if (value === undefined) {
      index += 1
      value = args[index]
    }
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} requires a value\n${usage}`)
    }
    if (flag === "--email") input.email = value.trim().toLowerCase()
    else input.name = value.trim()
  }
  if (
    input.email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)
  ) {
    throw new Error(`--email must be a valid e-mail\n${usage}`)
  }
  if (input.name !== undefined && input.name.length === 0) {
    throw new Error(`--name must not be empty\n${usage}`)
  }
  return input
}

/**
 * Creates the owner user and its credential account. The clear password is
 * generated inside this function and never leaves it except into the hash:
 * callers only learn the user id.
 */
export async function seedOwnerAccount(
  db: AppDatabase,
  input: SeedOwnerInput,
): Promise<{ userId: string }> {
  const now = input.now ?? new Date()
  const email = input.email.trim().toLowerCase()
  const existing = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(sql`lower(${schema.user.email}) = ${email}`)
    .limit(1)
  if (existing.length > 0) {
    throw new Error(`user ${email} already exists`)
  }

  const userId = generateId()
  // 32 random bytes, discarded after hashing: nobody knows this password,
  // so the first sign-in must go through the password-reset flow.
  const password = randomBytes(32).toString("base64url")
  const passwordHash = await hashPassword(password)

  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name:
      input.name && input.name.length > 0
        ? input.name
        : (email.split("@")[0] ?? email),
    role: "user",
    updatedAt: now,
  })
  await db.insert(schema.account).values({
    accountId: userId,
    createdAt: now,
    id: generateId(),
    issuer: "local:credential",
    password: passwordHash,
    providerId: "credential",
    updatedAt: now,
    userId,
  })
  return { userId }
}

function isCliEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL is required")
  ensurePrivateSqliteFile(url)
  const authToken = process.env.DATABASE_AUTH_TOKEN?.trim()
  const client = createClient({
    url,
    ...(authToken ? { authToken } : {}),
  })
  try {
    const input = parseSeedOwnerArgs(process.argv)
    const db = drizzle(client, { schema })
    await seedOwnerAccount(db, input)
    console.log(`created user ${input.email}`)
  } finally {
    client.close()
  }
}

if (isCliEntry()) {
  main().catch((error: unknown) => {
    const message =
      error instanceof Error && error.message.length > 0
        ? error.message
        : "seed-owner failed"
    console.error(redactSecrets(message, process.env))
    process.exitCode = 1
  })
}
