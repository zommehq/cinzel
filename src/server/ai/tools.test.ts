import type { AnyServerTool } from "@tanstack/ai"
import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { getAgentRun, startAgentRun } from "@/server/commands/agent-run"
import { activityEvent, intake } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { createAgentTools } from "./tools"

const fakeEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

describe("createAgentTools", () => {
  test("audits and stores only a pending artifact proposal", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Draft a plan",
      provider: "fake",
    })
    const proposal = createAgentTools({
      actor: owner.actor,
      db,
      env: fakeEnv,
      run,
    }).find((tool) => tool.name === "propose_artifact") as AnyServerTool

    const result = await proposal.execute?.({
      bodyMarkdown: "# Plan",
      kind: "spec",
      title: "Plan",
    })
    const detail = await getAgentRun(db, owner.actor, run.id)

    expect(result).toMatchObject({ kind: "artifact.create", status: "pending" })
    expect(detail.drafts).toHaveLength(1)
    expect(detail.drafts[0]).toMatchObject({
      kind: "artifact.create",
      status: "pending",
      workspaceId: owner.workspaceId,
    })
    expect(detail.events.map((event) => event.type)).toEqual([
      "tool_call",
      "tool_result",
    ])
    expect(detail.events.map((event) => event.name)).toEqual([
      "propose_artifact",
      "propose_artifact",
    ])
  })

  test("redacts the configured key from the tool events and the draft", async () => {
    const KEY = "opaque-gateway-key-12345"
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Draft a plan",
      provider: "fake",
    })
    const proposal = createAgentTools({
      actor: owner.actor,
      db,
      env: { ...fakeEnv, AI_API_KEY: KEY },
      run,
    }).find((tool) => tool.name === "propose_artifact") as AnyServerTool

    await proposal.execute?.({
      bodyMarkdown: `# Plan\n\n${KEY}`,
      kind: "spec",
      title: "Plan",
    })
    const detail = await getAgentRun(db, owner.actor, run.id)

    for (const event of detail.events) {
      expect(event.payload).not.toContain(KEY)
    }
    expect(detail.drafts).toHaveLength(1)
    const draftPayload = JSON.parse(detail.drafts[0]?.payload ?? "{}")
    expect(draftPayload.bodyMarkdown).toBe("# Plan\n\n[redacted]")
    expect(JSON.stringify(detail.drafts)).not.toContain(KEY)
  })

  test("proposes an Intake draft without creating an Intake or its event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Capture a new request",
      provider: "fake",
    })
    const proposal = createAgentTools({
      actor: owner.actor,
      db,
      env: fakeEnv,
      run,
    }).find((tool) => tool.name === "propose_intake") as AnyServerTool

    const result = await proposal.execute?.({
      context: "Current process",
      expectedOutcome: "A reliable result",
      teamId: owner.teamId,
      title: "Retry behavior",
    })
    const detail = await getAgentRun(db, owner.actor, run.id)

    expect(result).toMatchObject({ kind: "intake.create", status: "pending" })
    expect(detail.drafts).toHaveLength(1)
    expect(detail.drafts[0]).toMatchObject({
      kind: "intake.create",
      status: "pending",
      workspaceId: owner.workspaceId,
    })
    expect(await db.select().from(intake)).toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "intake.created")),
    ).toEqual([])
    expect(detail.events.map((event) => event.name)).toEqual([
      "propose_intake",
      "propose_intake",
    ])
  })
})
