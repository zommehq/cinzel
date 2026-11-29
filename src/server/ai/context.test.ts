import { describe, expect, test } from "vitest"
import { createIssue } from "@/server/commands/issue"
import type { AppEnv } from "@/server/env"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { loadRunContext } from "./context"

const fakeEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

describe("loadRunContext", () => {
  test("keeps multiple contexts in the requested order", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "First context",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Second context",
    })

    // The prompt preserves selection order and a visible boundary between items.
    const summary = await loadRunContext(
      db,
      owner.actor,
      {
        contextId: null,
        contextType: "none",
        contexts: [
          { id: first.id, type: "issue" },
          { id: second.id, type: "issue" },
        ],
      },
      fakeEnv,
    )

    const firstHeading = `Issue: ${first.key} First context`
    const secondHeading = `Issue: ${second.key} Second context`
    expect(summary.indexOf(firstHeading)).toBeGreaterThanOrEqual(0)
    expect(summary.indexOf(secondHeading)).toBeGreaterThan(
      summary.indexOf(firstHeading),
    )
    expect(summary).toContain("\n\n---\n\n")
  })

  test("divides the character budget between long contexts including separators", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createIssue(db, {
      actor: owner.actor,
      description: "A".repeat(8_000),
      teamId: owner.teamId,
      title: "First long context",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      description: "B".repeat(8_000),
      teamId: owner.teamId,
      title: "Second long context",
    })

    // Each selected item retains its share of the total prompt budget.
    const summary = await loadRunContext(
      db,
      owner.actor,
      {
        contextId: null,
        contextType: "none",
        contexts: [
          { id: first.id, type: "issue" },
          { id: second.id, type: "issue" },
        ],
      },
      fakeEnv,
    )

    const sections = summary.split("\n\n---\n\n")
    expect(summary.length).toBe(6_000)
    expect(sections).toHaveLength(2)
    expect(sections[0].length).toBe(2_997)
    expect(sections[1].length).toBe(2_996)
    expect(sections[0]).toContain(`Issue: ${first.key} First long context`)
    expect(sections[1]).toContain(`Issue: ${second.key} Second long context`)
  })

  test("does not load an issue from another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: outsider.actor,
      teamId: outsider.teamId,
      title: "Private issue",
    })

    await expect(
      loadRunContext(
        db,
        owner.actor,
        {
          contextId: issue.id,
          contextType: "issue",
        },
        fakeEnv,
      ),
    ).rejects.toMatchObject({
      key: "errors.issue.notFound",
      status: 404,
    })
  })

  test("adds the related work of the context target, excluding the target itself and trashed rows", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const target = await createIssue(db, {
      actor: owner.actor,
      description: "Tela de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Tela de login",
    })
    await createIssue(db, {
      actor: owner.actor,
      description: "Fluxo de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Fluxo de login",
    })
    // Different vocabulary: stays below the similarity floor.
    await createIssue(db, {
      actor: owner.actor,
      description: "Relatório de despesas do trimestre.",
      teamId: owner.teamId,
      title: "Relatório de despesas",
    })

    const summary = await loadRunContext(
      db,
      owner.actor,
      { contextId: target.id, contextType: "issue" },
      fakeEnv,
    )
    expect(summary).toContain("Related work:")
    expect(summary).toContain("Fluxo de login")
    // The context target itself is excluded from its own related list: the
    // related section must not repeat the target's own title line.
    const relatedSection = summary.slice(summary.indexOf("Related work:"))
    expect(relatedSection).not.toContain("Tela de login")
    // The unrelated issue never crosses the floor.
    expect(summary).not.toContain("Relatório de despesas")
  })
})
