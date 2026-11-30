import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { createProject } from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import type { AppDatabase } from "@/server/commands/types"
import { notification } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { handlePendingDecisionsCronRequest } from "./pending-decisions-cron"

const NOW = new Date("2026-10-15T12:00:00.000Z")
const DAY = 86_400_000

/** A project led by `owner` whose last update is 9 days before `NOW`. */
async function seedOverdue(
  db: AppDatabase,
  owner: Awaited<ReturnType<typeof seedOwner>>,
) {
  const created = await createProject(db, {
    actor: owner.actor,
    leadUserId: owner.userId,
    name: "Cron project",
    now: new Date(NOW.getTime() - 9 * DAY),
  })
  await postProjectUpdate(db, {
    actor: owner.actor,
    body: "Kickoff done.",
    health: "on_track",
    now: new Date(NOW.getTime() - 9 * DAY),
    projectId: created.id,
  })
  return created
}

const request = (headers: Record<string, string>, method = "POST") =>
  new Request("https://cinzel.test/_internal/pending-decisions/scan", {
    headers,
    method,
  })

/**
 * The EdgeR-bundle capability, injected locally. The route itself calls the
 * handler without deps, so this only proves the guard's behavior once the
 * bundle (and only the bundle) carries the scheduler identity.
 */
const EDGER_BUNDLE = { edgerBundle: true } as const

describe("POST /_internal/pending-decisions/scan", () => {
  test("refuses any call without the EdgeR internal header", async () => {
    const db = createMemoryDb()
    for (const headers of [
      {} as Record<string, string>,
      { "x-edger-internal": "1" },
      { "x-edger-internal": "TRUE" },
      // Through a proxy: a forged internal header from the public host.
      { "x-edger-internal": "true", "x-forwarded-for": "203.0.113.9" },
      { "x-edger-internal": "true", "x-real-ip": "203.0.113.9" },
      { "x-edger-internal": "true", forwarded: "for=203.0.113.9" },
      { "cf-connecting-ip": "203.0.113.9", "x-edger-internal": "true" },
    ]) {
      const response = await handlePendingDecisionsCronRequest(
        request(headers),
        { db, ...EDGER_BUNDLE },
      )
      expect(response.status).toBe(404)
    }
    expect(
      (
        await handlePendingDecisionsCronRequest(
          request({ "x-edger-internal": "true" }, "GET"),
          { db, ...EDGER_BUNDLE },
        )
      ).status,
    ).toBe(405)
    // Nothing was written by the refused calls.
    expect(await db.select().from(notification)).toEqual([])
  })

  test("refuses the internal header when the runtime is not an EdgeR bundle", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdue(db, owner)

    // The exact request the EdgeR cron sends, and the one the control below
    // accepts inside the bundle. Here no capability is injected and the
    // build marker is absent in this target — on the Bun server, which
    // neither strips nor authenticates the internal header, the header
    // alone must not open the route: 404 like a missing path, every method.
    for (const method of ["POST", "GET"]) {
      const response = await handlePendingDecisionsCronRequest(
        request({ "x-edger-internal": "true" }, method),
        { db, now: NOW },
      )
      expect(response.status, method).toBe(404)
    }
    // The refused calls scheduled nothing.
    expect(await db.select().from(notification)).toEqual([])

    // Control: with the bundle capability, the same headers do pass.
    const control = await handlePendingDecisionsCronRequest(
      request({ "x-edger-internal": "true" }),
      { db, now: NOW, ...EDGER_BUNDLE },
    )
    expect(control.status).toBe(200)
    expect(await db.select().from(notification)).toHaveLength(1)
  })

  test("runs one bounded overdue pass and answers counts only", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdue(db, owner)

    const response = await handlePendingDecisionsCronRequest(
      request({ "x-edger-internal": "true" }),
      { db, now: NOW, ...EDGER_BUNDLE },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    // The body counts: no recipient ids, no record titles.
    expect(await response.json()).toEqual({ emitted: 1, examined: 1 })
    expect(
      await db
        .select({ id: notification.id })
        .from(notification)
        .where(eq(notification.userId, owner.userId)),
    ).toHaveLength(1)
  })

  test("a failing pass answers a constant 500 and leaks nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const failingDb = {
      select: () => {
        throw new Error("db down at libsql://secret-host")
      },
    } as unknown as AppDatabase
    const response = await handlePendingDecisionsCronRequest(
      request({ "x-edger-internal": "true" }),
      { db: failingDb, now: NOW, ...EDGER_BUNDLE },
    )
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('{"status":"error"}')
    expect(warn).toHaveBeenCalledWith("cinzel pending-decisions cron failed")
  })
})
