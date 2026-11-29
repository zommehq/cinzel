import { readFileSync } from "node:fs"
import Database from "better-sqlite3"
import { expect, test } from "vitest"
import { loadMigrationSql } from "./memory-db"

const migration = readFileSync(
  "drizzle/0035_remove_seeded_assistant_favorites.sql",
  "utf8",
)

test("0035 removes only timestamp-matching assistant favorites in the same user and workspace, idempotently", () => {
  const db = new Database(":memory:")
  try {
    db.exec(loadMigrationSql("0034"))
    db.pragma("foreign_keys = OFF")
    db.exec(`
      INSERT INTO workspace_membership (id,userId,workspaceId,email,role,createdAt,updatedAt) VALUES
        ('m1','u1','w1','a@example.com','member',1001,1001),
        ('m2','u2','w1','b@example.com','member',1002,1002),
        ('m3','u1','w2','a@example.com','owner',1003,1003),
        ('m4','u3','w3','c@example.com','member',1004,1004);
      INSERT INTO favorite (id,userId,workspaceId,kind,targetId,position,createdAt) VALUES
        ('seed1','u1','w1','page','assistant',0,1001),
        ('seed2','u2','w1','page','assistant',0,1002),
        ('later','u1','w2','page','assistant',0,1004),
        ('other-user','u4','w3','page','assistant',0,1004),
        ('other-workspace','u3','w4','page','assistant',0,1004),
        ('other-page','u3','w3','page','issues',0,1004),
        ('view','u3','w3','view','assistant',1,1004);
      INSERT INTO view_favorite (userId,viewId,createdAt) VALUES ('u3','v1',1004);
    `)
    const remaining = () =>
      db.prepare("SELECT id FROM favorite ORDER BY id").all()
    const before = db.prepare("SELECT * FROM view_favorite").all()
    db.exec(migration)
    expect(remaining()).toEqual(
      ["later", "other-page", "other-user", "other-workspace", "view"].map(
        (id) => ({ id }),
      ),
    )
    expect(db.prepare("SELECT * FROM view_favorite").all()).toEqual(before)
    expect(
      db.prepare("SELECT count(*) AS n FROM workspace_membership").get(),
    ).toEqual({ n: 4 })
    const once = remaining()
    db.exec(migration)
    expect(remaining()).toEqual(once)
  } finally {
    db.close()
  }
})
