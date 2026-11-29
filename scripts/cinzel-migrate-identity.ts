import { type Client, createClient, type Row } from "@libsql/client"
import { ensurePrivateSqliteFile } from "./lib/private-sqlite"

export const LEGACY_ROOT_EMAIL = "root@planner.local"
export const CINZEL_ROOT_EMAIL = "root@cinzel.local"

export interface IdentityMigrationResult {
  action: "already-new" | "renamed"
  userId: string
}

interface UserIdentity {
  email: string
  id: string
}

function parseIdentities(rows: readonly Row[]): UserIdentity[] {
  const identities: UserIdentity[] = []
  for (const row of rows) {
    const id = row.id
    const email = row.email
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      typeof email !== "string"
    ) {
      throw new Error("root identity row is invalid")
    }
    identities.push({ email, id })
  }
  return identities
}

export async function migrateRootIdentity(
  client: Client,
): Promise<IdentityMigrationResult> {
  const transaction = await client.transaction("write")
  try {
    const found = await transaction.execute({
      sql: "SELECT id, email FROM user WHERE lower(email) IN (lower(?), lower(?))",
      args: [LEGACY_ROOT_EMAIL, CINZEL_ROOT_EMAIL],
    })
    const rows = parseIdentities(found.rows)
    const legacyRows = rows.filter(
      (row) => row.email.toLowerCase() === LEGACY_ROOT_EMAIL,
    )
    const cinzelRows = rows.filter(
      (row) => row.email.toLowerCase() === CINZEL_ROOT_EMAIL,
    )

    if (rows.length > 1 || legacyRows.length > 1 || cinzelRows.length > 1) {
      throw new Error("root identity collision; no changes were made")
    }
    if (legacyRows.length === 1 && cinzelRows.length === 1) {
      throw new Error("root identity collision; no changes were made")
    }
    if (legacyRows.length === 0 && cinzelRows.length === 0) {
      throw new Error("root identity is missing; no changes were made")
    }

    if (cinzelRows.length === 1) {
      const user = cinzelRows[0]
      if (!user) throw new Error("root identity row is invalid")
      if (user.email !== CINZEL_ROOT_EMAIL) {
        throw new Error(
          "root identity email is non-canonical; no changes were made",
        )
      }
      await transaction.commit()
      return { action: "already-new", userId: user.id }
    }

    const user = legacyRows[0]
    if (!user) throw new Error("root identity row is invalid")
    const updated = await transaction.execute({
      sql: "UPDATE user SET email = ? WHERE id = ? AND email = ?",
      args: [CINZEL_ROOT_EMAIL, user.id, user.email],
    })
    if (updated.rowsAffected !== 1) {
      throw new Error(
        "root identity update was not singular; no changes were made",
      )
    }
    const verified = await transaction.execute({
      sql: "SELECT id, email FROM user WHERE lower(email) IN (lower(?), lower(?))",
      args: [LEGACY_ROOT_EMAIL, CINZEL_ROOT_EMAIL],
    })
    const result = parseIdentities(verified.rows)
    if (
      result.length !== 1 ||
      result[0]?.id !== user.id ||
      result[0]?.email !== CINZEL_ROOT_EMAIL
    ) {
      throw new Error(
        "root identity verification failed; transaction rolled back",
      )
    }
    await transaction.commit()
    return { action: "renamed", userId: user.id }
  } catch (error) {
    await transaction.rollback()
    throw error
  }
}

function requireDatabaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL is required")
  if (!/^(file|https?|libsql):/iu.test(url)) {
    throw new Error("DATABASE_URL has an unsupported scheme")
  }
  return url
}

async function main(): Promise<void> {
  const url = requireDatabaseUrl(process.env)
  ensurePrivateSqliteFile(url)
  const authToken = process.env.DATABASE_AUTH_TOKEN?.trim()
  const client = createClient({ url, ...(authToken ? { authToken } : {}) })
  try {
    const result = await migrateRootIdentity(client)
    console.log(
      `root identity ${result.action}; user id preserved: ${result.userId}`,
    )
  } finally {
    client.close()
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : "identity migration failed"
    console.error(message)
    process.exitCode = 1
  })
}
