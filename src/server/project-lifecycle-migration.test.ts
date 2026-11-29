import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { expect, test } from "vitest"
import {
  applyMigrations,
  defaultMigrationsDir,
  migrationStatements,
  migrationTags,
} from "../../scripts/migrate-libsql"

test("0041 migrates a populated 0040 file once without changing domain counts", async () => {
  const directory = mkdtempSync("/tmp/cin102-migration-")
  const client = createClient({
    url: `file:${join(directory, "migration.db")}`,
  })
  try {
    const dir = defaultMigrationsDir()
    await client.execute("pragma foreign_keys=on")
    await client.execute(
      "create table __migrations (name text primary key, applied_at text)",
    )
    for (const tag of migrationTags(dir).filter(
      (tag) => tag !== "0041_project_lifecycle",
    ))
      await client.batch(
        [
          ...migrationStatements(readFileSync(join(dir, `${tag}.sql`), "utf8")),
          {
            sql: "insert into __migrations values (?,?)",
            args: [tag, "fixture"],
          },
        ],
        "write",
      )
    await client.execute(
      "insert into user (id,name,email,emailVerified,createdAt,updatedAt) values ('owner','Owner','migration@example.test',1,1,1)",
    )
    await client.execute(
      "insert into workspace (id,name,createdAt,updatedAt) values ('workspace','Fixture',1,1)",
    )
    await client.execute(
      "insert into project (id,name,workspaceId,createdAt,updatedAt) values ('project','Fixture','workspace',1,1)",
    )
    const tables = (
      await client.execute(
        "select name from sqlite_master where type='table' and name not like 'sqlite_%' and name<>'__migrations' order by name",
      )
    ).rows.map((r) => String(r.name))
    const counts = async () =>
      Promise.all(
        tables.map(async (name) => [
          name,
          (await client.execute(`select count(*) as n from "${name}"`)).rows[0]
            .n,
        ]),
      )
    const before = await counts()
    const first = await applyMigrations(client, dir)
    const second = await applyMigrations(client, dir)
    const integrity = await client.execute("pragma integrity_check")
    const fk = await client.execute("pragma foreign_key_check")
    expect(first.applied).toBe(1)
    expect(second.applied).toBe(0)
    expect(await counts()).toEqual(before)
    expect(integrity.rows[0].integrity_check).toBe("ok")
    expect(fk.rows).toEqual([])
    expect(
      (
        await client.execute(
          "select archivedAt, deletedAt, deletedByUserId from project",
        )
      ).rows[0],
    ).toMatchObject({
      archivedAt: null,
      deletedAt: null,
      deletedByUserId: null,
    })
    console.info(
      `0041 first applied=${first.applied} second applied=${second.applied} integrity_check=${integrity.rows[0].integrity_check} foreign_key_check=${fk.rows.length} unchangedTables=${tables.length}`,
    )
  } finally {
    client.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
