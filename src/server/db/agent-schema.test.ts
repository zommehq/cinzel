import { sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import * as schema from "@/server/db/schema"
import { createMemoryDb } from "@/server/test/memory-db"

const NOW = new Date("2026-09-25T12:00:00.000Z")
const WORKSPACE_ID = "workspace_agent_schema"
const USER_ID = "user_agent_schema"

async function expectUniqueViolation(operation: () => Promise<unknown>) {
  try {
    await operation()
  } catch (error) {
    const messages: string[] = []
    let current: unknown = error
    while (typeof current === "object" && current !== null) {
      if ("message" in current && typeof current.message === "string") {
        messages.push(current.message)
      }
      current = "cause" in current ? current.cause : undefined
    }
    expect(messages.join("\n")).toMatch(/UNIQUE constraint failed/i)
    return
  }
  throw new Error("Expected a unique constraint violation")
}

async function createBaseRows() {
  const db = createMemoryDb()
  await db.insert(schema.user).values({
    createdAt: NOW,
    email: "agent-schema@example.com",
    id: USER_ID,
    name: "Agent Schema",
    updatedAt: NOW,
  })
  await db.insert(schema.workspace).values({
    createdAt: NOW,
    id: WORKSPACE_ID,
    name: "Agent Schema",
    updatedAt: NOW,
  })
  return db
}

describe("agent schema migration", () => {
  test("creates all six agent and skill tables", async () => {
    const db = await createBaseRows()
    // Mutation captured: omitting any table from migration 0019 reduces this set.
    const tables = await db.all(sql`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN (
        'agent_run', 'agent_run_event', 'agent_draft', 'skill',
        'skill_version', 'agent_run_skill'
      )
    `)

    expect(tables).toHaveLength(6)
  })

  test("rejects skill names that differ only by case in the same scope", async () => {
    const db = await createBaseRows()
    // Mutation captured: dropping lower(name) from the unique index permits this duplicate.
    const insertSkill = async (id: string, name: string) => {
      await db.run(sql`
        INSERT INTO skill (
          id, workspaceId, scope, teamId, ownerUserId, name, description,
          status, currentVersion, createdByUserId, createdAt, updatedAt
        ) VALUES (
          ${id}, ${WORKSPACE_ID}, 'workspace', NULL, NULL, ${name}, '',
          'active', 1, ${USER_ID}, ${NOW.getTime()}, ${NOW.getTime()}
        )
      `)
    }

    await insertSkill("skill_case_one", "Release guide")
    await expectUniqueViolation(() =>
      insertSkill("skill_case_two", "release guide"),
    )
  })

  test("rejects duplicate event sequence numbers for one run", async () => {
    const db = await createBaseRows()
    // Mutation captured: removing UNIQUE(runId, seq) permits two events at the same sequence.
    await db.run(sql`
      INSERT INTO agent_run (
        id, workspaceId, contextType, provider, model, status, reviewStatus,
        prompt, startedAt
      ) VALUES (
        'run_event_seq', ${WORKSPACE_ID}, 'none', 'fake', 'test-model',
        'running', 'pending', 'prompt', ${NOW.getTime()}
      )
    `)

    const insertEvent = async (id: string) => {
      await db.run(sql`
        INSERT INTO agent_run_event (
          id, runId, workspaceId, seq, type, payload, createdAt
        ) VALUES (
          ${id}, 'run_event_seq', ${WORKSPACE_ID}, 1, 'text', '{}', ${NOW.getTime()}
        )
      `)
    }

    await insertEvent("event_seq_one")
    await expectUniqueViolation(() => insertEvent("event_seq_two"))
  })
})
