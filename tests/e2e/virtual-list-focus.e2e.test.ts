import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { test as base, expect, type Page } from "@playwright/test"
import { eq } from "drizzle-orm"
import type { AppDatabase } from "@/server/commands/types"
import * as schema from "@/server/db/schema"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"

const require = createRequire(import.meta.url)
const libsql: {
  createClient: (options: { url: string }) => {
    close: () => void
    execute: (sql: string) => Promise<unknown>
  }
} = require("@libsql/client")
const orm: {
  drizzle: (client: unknown, config: { schema: typeof schema }) => AppDatabase
} = require("drizzle-orm/libsql")
const crypto: { hashPassword: (password: string) => Promise<string> } =
  require("better-auth/crypto")

const ISSUE_COUNT = 130
const test = base.extend<{ issueList: { email: string; password: string } }>({
  issueList: async ({ page }, use) => {
    // Validate the harness's local file URL before opening any connection.
    const client = libsql.createClient({ url: resolveE2eDatabaseUrl() })
    // The page is still open while this fixture tears down, so the dev
    // server can hold the write lock when the cleanup deletes the workspace:
    // wait for it instead of failing with SQLITE_BUSY.
    await client.execute("PRAGMA busy_timeout = 10000")
    const db = orm.drizzle(client, { schema })
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    const userId = `virtual-focus-${suffix}`
    const email = `${userId}@example.com`
    const password = `focus-${suffix}`
    const now = new Date()
    const workspaceId = randomUUID()
    try {
      await db.insert(schema.user).values({
        createdAt: now,
        email,
        emailVerified: true,
        id: userId,
        name: "Virtual focus",
        role: "user",
        updatedAt: now,
      })
      await db.insert(schema.account).values({
        accountId: userId,
        createdAt: now,
        id: `account-${userId}`,
        issuer: "local:credential",
        password: await crypto.hashPassword(password),
        providerId: "credential",
        updatedAt: now,
        userId,
      })
      const teamId = randomUUID()
      // Seed UI data directly: no append-only audit history is needed here,
      // so this dedicated workspace can be removed in the fixture teardown.
      await db.insert(schema.workspace).values({
        createdAt: now,
        id: workspaceId,
        name: `Virtual focus ${suffix}`,
        slug: `virtual-focus-${suffix}`,
        updatedAt: now,
      })
      await db.insert(schema.workspaceMembership).values({
        createdAt: now,
        email,
        id: randomUUID(),
        role: "owner",
        updatedAt: now,
        userId,
        workspaceId,
      })
      await db.insert(schema.team).values({
        createdAt: now,
        id: teamId,
        issueSequence: ISSUE_COUNT,
        key: "VF",
        name: "Virtual focus",
        updatedAt: now,
        workspaceId,
      })
      await db.insert(schema.issue).values(
        Array.from({ length: ISSUE_COUNT }, (_, index) => ({
          createdAt: now,
          createdByUserId: userId,
          id: randomUUID(),
          key: `VF-${index + 1}`,
          number: index + 1,
          priority: "none",
          status: "todo",
          teamId,
          title: `Focus ${String(index + 1).padStart(3, "0")}`,
          updatedAt: now,
          workspaceId,
        })),
      )
      await use({ email, password })
    } finally {
      await page.unrouteAll({ behavior: "wait" })
      try {
        if (workspaceId) {
          await db
            .delete(schema.workspace)
            .where(eq(schema.workspace.id, workspaceId))
        }
        await db.delete(schema.user).where(eq(schema.user.id, userId))
        expect(
          await db.query.workspace.findFirst({
            where: eq(schema.workspace.id, workspaceId),
          }),
        ).toBeUndefined()
        expect(
          await db.query.user.findFirst({ where: eq(schema.user.id, userId) }),
        ).toBeUndefined()
      } finally {
        client.close()
      }
    }
  },
})

async function signIn(
  page: Page,
  credentials: { email: string; password: string },
) {
  await page.goto("/sign-in")
  await page.locator("html[data-hydrated]").waitFor()
  await page.getByRole("textbox", { name: "E-mail" }).fill(credentials.email)
  await page.getByRole("textbox", { name: "Senha" }).fill(credentials.password)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).not.toHaveURL(/\/sign-in/)
}

for (const method of ["Tab", "click"]) {
  test(`keeps the same ${method}-focused issue mounted outside the virtual window`, async ({
    page,
    issueList,
  }, testInfo) => {
    test.setTimeout(120_000)
    await signIn(page, issueList)
    await page.goto("/issues")
    await page.locator("html[data-hydrated]").waitFor()
    const rows = page.locator('[data-slot="issue-row"]')
    await expect(rows.first()).toBeVisible()
    await expect.poll(() => rows.count()).toBeLessThan(ISSUE_COUNT)
    const row = rows.first()
    const issueId = await row.getAttribute("data-issue-id")
    if (!issueId) throw new Error("The seeded issue row has no id")
    const retained = page.locator(
      `[data-slot="issue-row"][data-issue-id="${issueId}"]`,
    )
    const checkbox = retained.getByRole("checkbox")
    if (method === "Tab") {
      await checkbox.focus()
      await page.keyboard.press("Tab")
    } else {
      await checkbox.click()
    }
    const focused = await page.evaluateHandle(() => document.activeElement)
    const focusedTag = await focused.evaluate((element) => element?.tagName)
    expect(
      await focused.evaluate((element) =>
        element
          ?.closest('[data-slot="issue-row"]')
          ?.getAttribute("data-issue-id"),
      ),
    ).toBe(issueId)
    const viewport = page.locator('[data-slot="scroll-area-viewport"]').first()
    const total = await viewport.evaluate((element) => element.scrollHeight)
    await viewport.evaluate((element) => {
      element.scrollTop = 3600
    })
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(3000)
    // Wait for the virtual window to move, then inspect the original node.
    await expect
      .poll(async () =>
        Number(
          await rows
            .last()
            .evaluate((element) =>
              element.closest("[data-index]")?.getAttribute("data-index"),
            ),
        ),
      )
      .toBeGreaterThan(70)
    await expect
      .poll(() =>
        focused.evaluate((element) => ({
          active: element === document.activeElement,
          connected: element?.isConnected,
          tag: document.activeElement?.tagName,
        })),
      )
      .toEqual({
        active: true,
        connected: true,
        tag: focusedTag,
      })
    expect(await viewport.evaluate((element) => element.scrollHeight)).toBe(
      total,
    )
    const bounds = await retained.boundingBox()
    const visibleBounds = await viewport.boundingBox()
    if (!bounds || !visibleBounds) throw new Error("Missing list geometry")
    expect(bounds.y + bounds.height).toBeLessThan(visibleBounds.y)
    const mounted = await rows.evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect()
        return { top: rect.top, bottom: rect.bottom, height: rect.height }
      }),
    )
    for (let index = 0; index < mounted.length; index += 1) {
      expect(mounted[index]?.height).toBe(40)
      if (index > 0)
        expect(mounted[index]?.top).toBeGreaterThanOrEqual(
          mounted[index - 1]?.bottom ?? 0,
        )
    }
    if (method === "click") {
      const originalViewport = page.viewportSize()
      await page.screenshot({
        path: testInfo.outputPath("focus-wide-light.png"),
      })
      await page.emulateMedia({ colorScheme: "dark" })
      await page.screenshot({
        path: testInfo.outputPath("focus-wide-dark.png"),
      })
      await page.setViewportSize({ width: 390, height: 844 })
      await page.screenshot({
        path: testInfo.outputPath("focus-narrow-dark.png"),
      })
      await page.emulateMedia({ colorScheme: "light" })
      await page.screenshot({
        path: testInfo.outputPath("focus-narrow-light.png"),
      })
      if (originalViewport) await page.setViewportSize(originalViewport)
    }
    await viewport.evaluate((element) => {
      element.scrollTop = 0
    })
    await expect(retained).toBeInViewport()
    expect(
      await focused.evaluate((element) => element === document.activeElement),
    ).toBe(true)
    await page.getByRole("link", { name: "Minhas issues", exact: true }).focus()
    await viewport.evaluate((element) => {
      element.scrollTop = 3600
    })
    await expect(retained).toHaveCount(0)
    await focused.dispose()
  })
}

test("drags a visible board card while another card is pinned outside the column window", async ({
  page,
  issueList,
}) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1800, height: 900 })
  await signIn(page, issueList)
  await page.goto("/board")
  await page.locator("html[data-hydrated]").waitFor()
  const todo = page.locator('[data-slot="board-column"]', {
    has: page.getByRole("heading", { level: 2, name: "A fazer", exact: true }),
  })
  const done = page.locator('[data-slot="board-column"]', {
    has: page.getByRole("heading", {
      level: 2,
      name: "Concluída",
      exact: true,
    }),
  })
  const cards = todo.locator('[data-slot="board-card"]')
  await expect(cards.first()).toBeVisible()
  await expect.poll(() => cards.count()).toBeLessThan(ISSUE_COUNT)
  const first = await cards.first().elementHandle()
  if (!first) throw new Error("Missing first board card")
  await first.focus()
  const scroller = todo.locator("ul")
  await scroller.evaluate((element) => {
    element.scrollTop = 3600
  })
  await expect
    .poll(async () => Number(await cards.last().getAttribute("data-index")))
    .toBeGreaterThan(25)
  await expect
    .poll(() =>
      first.evaluate(
        (element) => element.isConnected && element === document.activeElement,
      ),
    )
    .toBe(true)
  expect(
    await first.evaluate(
      (element) =>
        element.getBoundingClientRect().bottom <
        (element.parentElement?.getBoundingClientRect().top ?? 0),
    ),
  ).toBe(true)
  // DOM visibility includes clipped rows; choose a card intersecting the
  // column without focusing it or scrolling the retained card back in.
  const key = await cards.evaluateAll((elements) => {
    for (const element of elements) {
      const parent = element.parentElement?.getBoundingClientRect()
      const rect = element.getBoundingClientRect()
      if (
        parent &&
        rect.top > parent.top + 20 &&
        rect.bottom < parent.bottom - 20
      ) {
        return element
          .querySelector('[data-slot="issue-card"]')
          ?.getAttribute("data-issue-id")
      }
    }
    return null
  })
  if (!key) throw new Error("No visible drag source in the virtualized column")
  const dragSource = todo.locator('[data-slot="board-card"]', {
    has: page.locator(`[data-issue-id="${key}"]`),
  })
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let posts = 0
  await page.route("**/_serverFn/**", async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postData()?.includes(key)
    ) {
      posts += 1
      await held
      await route.fulfill({ body: "board focus fixture refusal", status: 500 })
    } else await route.continue()
  })
  try {
    const from = await dragSource.boundingBox()
    const to = await done.boundingBox()
    if (!from || !to) throw new Error("Missing drag geometry")
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(
      from.x + from.width / 2 + 4,
      from.y + from.height / 2 + 4,
      { steps: 2 },
    )
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
      steps: 20,
    })
    await page.waitForTimeout(80)
    await page.mouse.up()
    await expect(done.locator(`[data-issue-id="${key}"]`)).toBeVisible()
    expect(posts).toBe(1)
  } finally {
    release()
  }
  await expect(page.getByTestId("board-error")).toBeVisible()
  await expect(done.locator(`[data-issue-id="${key}"]`)).toHaveCount(0)
  await expect(todo.locator(`[data-issue-id="${key}"]`)).toBeVisible()
})
