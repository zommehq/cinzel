import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql"
import * as schema from "@/server/db/schema"
import {
  applyMigrations,
  defaultMigrationsDir,
} from "../../../scripts/migrate-libsql"

/**
 * A libsql database on a temporary file: the real async driver (with
 * `batch`), full migrations applied. `close` closes the client and removes
 * the directory; call it in `finally`.
 */
export async function createLocalLibsqlDb() {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-test-libsql-"))
  const client = createClient({ url: `file:${join(directory, "test.db")}` })
  try {
    await applyMigrations(client, defaultMigrationsDir())
    return {
      close() {
        client.close()
        rmSync(directory, { force: true, recursive: true })
      },
      db: drizzleLibsql(client, { schema }),
    }
  } catch (error) {
    client.close()
    rmSync(directory, { force: true, recursive: true })
    throw error
  }
}
