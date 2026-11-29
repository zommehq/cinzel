/**
 * Scroll restoration beyond the SSR budget (open review item of
 * cinzel-review-sol-20261003T001655): the router has
 * `scrollRestoration: true`, and the list defers the rows past
 * `SSR_ROW_LIMIT` (50) to hydration. This spec proves, with a real list of
 * 130 issues (seeded straight into the e2e database through the domain
 * commands), that after scrolling down to row 120, opening it and coming
 * back, the list lands at row 120 again — the tail's height is reserved
 * (SSR `min-height`, then the virtual window's spacers) when the scroll is
 * restored, so the position is not clamped to the 50-row head. The list is
 * virtualized, so the spec scrolls row 120 into the DOM before using it.
 */
import { createRequire } from "node:module"
import { expect, type Locator, type Page, test } from "@playwright/test"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createIssue, listIssues } from "@/server/commands/issue"
import type { AppDatabase } from "@/server/commands/types"
import {
  createWorkspaceWithOwner,
  listTeams,
} from "@/server/commands/workspace"
import * as schema from "@/server/db/schema"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"

const require = createRequire(import.meta.url)

interface LibsqlModule {
  createClient: (options: { url: string }) => { close: () => void }
}

interface DrizzleModule {
  drizzle: (client: unknown, config: { schema: typeof schema }) => AppDatabase
}

interface BetterAuthCrypto {
  hashPassword: (password: string) => Promise<string>
}

/** 130 rows: row 120 sits 70 rows below the 50-row SSR budget. */
const SEED_ISSUE_COUNT = 130
/** Rows are `h-10` (40px); two rows of tolerance for the restored scroll. */
const ROW_HEIGHT_PX = 40
const TOLERANCE_PX = 2 * ROW_HEIGHT_PX

/**
 * Seeds one dedicated user/workspace/team with `SEED_ISSUE_COUNT` issues
 * into the e2e database (`E2E_DATABASE_URL` when set — a local `file:`
 * only — else the suite's `file:.data/cinzel-e2e.db`, the same file the
 * dev server runs against; an inherited `DATABASE_URL` is ignored by the
 * helper), so the list runs well past the SSR budget without touching the
 * suite fixtures. Returns the e-mail/password so the browser signs in as
 * that user.
 */
async function seedIssueList(): Promise<{ email: string; password: string }> {
  // Unchecked casts: the libsql client ships no types under this spec's
  // tsconfig. `@libsql/client` + `drizzle-orm/libsql` are the project's
  // node-provider driver pair and run under Node (the Playwright test
  // runner), where `bun:sqlite` does not exist.
  const { createClient } = require("@libsql/client") as LibsqlModule
  const orm = require("drizzle-orm/libsql") as DrizzleModule
  // Refuses a non-local `E2E_DATABASE_URL` before the first connection.
  const databaseUrl = resolveE2eDatabaseUrl()
  const client = createClient({ url: databaseUrl })
  const db = orm.drizzle(client, {
    schema,
  })

  // Unchecked cast: better-auth/crypto has no exported types here.
  const { hashPassword } = require("better-auth/crypto") as BetterAuthCrypto

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const userId = `scroll-${suffix.replace(/[^a-z0-9]/gi, "")}`
  const email = `scroll-${suffix}@example.com`
  const password = `scroll-${suffix}`
  const now = new Date()

  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name: "Scroll",
    role: "user",
    updatedAt: now,
  })
  await db.insert(schema.account).values({
    accountId: userId,
    createdAt: now,
    id: `acc-${userId}`,
    issuer: "local:credential",
    password: await hashPassword(password),
    providerId: "credential",
    updatedAt: now,
    userId,
  })

  const teamKey = `SC${suffix.slice(0, 2).toUpperCase()}`
  const workspace = await createWorkspaceWithOwner(db, {
    now,
    teamKey,
    teamName: "Scroll",
    userId,
    workspaceName: `Scroll ${suffix}`,
  })
  const actor: WorkspaceActor = {
    email,
    kind: "human",
    role: "owner",
    userId,
    workspaceId: workspace.workspaceId,
  }
  const teamId = (await listTeams(db, actor))[0].id

  // One status, so the 130 rows form a single group: past the virtual
  // list's 50-row minimum, the window takes over and row 120 only mounts
  // once the page scrolls near it.
  for (let index = 1; index <= SEED_ISSUE_COUNT; index += 1) {
    await createIssue(db, {
      actor,
      now,
      priority: "none",
      status: "todo",
      teamId,
      title: `Scroll ${String(index).padStart(3, "0")}`,
    })
  }
  const total = (await listIssues(db, actor, {})).length
  if (total < SEED_ISSUE_COUNT) {
    throw new Error(`Seed incomplete: ${total} < ${SEED_ISSUE_COUNT}`)
  }
  client.close()
  return { email, password }
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signIn(page: Page, email: string, password: string) {
  await gotoHydrated(page, "/sign-in")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).not.toHaveURL(/\/sign-in/)
}

function row(page: Page, title: string): Locator {
  return page.locator('[data-slot="issue-row"]', {
    has: page.getByText(title, { exact: true }),
  })
}

/**
 * The CSS selector of the nearest ancestor of the row that actually
 * scrolls the list ("window" when the document element scrolls). Built
 * from tag + id/testid/nth-child, so it still resolves after the page is
 * re-rendered.
 */
async function scrollerSelector(page: Page, title: string): Promise<string> {
  const handle = await row(page, title).elementHandle()
  if (!handle) throw new Error(`Row "${title}" is not in the document`)
  return handle.evaluate((element: Element) => {
    const find = (node: Element | null): Element | null => {
      let current: Element | null = node
      while (current) {
        const style = getComputedStyle(current)
        if (
          (style.overflowY === "auto" || style.overflowY === "scroll") &&
          current.scrollHeight > current.clientHeight
        ) {
          return current
        }
        current = current.parentElement
      }
      return null
    }
    const el = find(element)
    if (!el) return "window"
    const parts: string[] = []
    let current: Element | null = el
    while (current && current !== document.documentElement) {
      let part = current.tagName.toLowerCase()
      if (current.id) part += `#${current.id}`
      else {
        const slot = current.getAttribute("data-slot")
        const testid = current.getAttribute("data-testid")
        if (slot) part += `[data-slot="${slot}"]`
        else if (testid) part += `[data-testid="${testid}"]`
        else {
          let index = 1
          let sibling = current
          while (sibling.previousElementSibling) {
            index += 1
            sibling = sibling.previousElementSibling
          }
          part += `:nth-child(${index})`
        }
      }
      parts.unshift(part)
      current = current.parentElement
    }
    return parts.join(" > ")
  })
}

async function scrollTopOf(page: Page, selector: string): Promise<number> {
  if (selector === "window") return page.evaluate(() => window.scrollY)
  const top = await page.evaluate(
    (sel) => document.querySelector(sel)?.scrollTop ?? -1,
    selector,
  )
  expect(top, `scroller ${selector} resolved`).toBeGreaterThan(-1)
  return top
}

/** True when the row's box intersects the scroller's visible box. */
async function rowVisibleIn(
  page: Page,
  title: string,
  selector: string,
): Promise<boolean> {
  const box = await row(page, title).boundingBox()
  if (!box) return false
  if (selector === "window") {
    const viewport = page.viewportSize()
    if (!viewport) throw new Error("The page has no viewport")
    return box.y < viewport.height - 16 && box.y + box.height > 16
  }
  const frame = await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return null
    const rect = el.getBoundingClientRect()
    return { bottom: rect.bottom, height: el.clientHeight, top: rect.top }
  }, selector)
  if (!frame) return false
  return box.y < frame.bottom - 16 && box.y + box.height > frame.top + 16
}

/** Fewer rows in the DOM than in the list: the window is virtualized. */
async function expectVirtualized(rows: Locator) {
  expect(
    await rows.count(),
    "only the rows near the window are mounted",
  ).toBeLessThan(SEED_ISSUE_COUNT)
}

/** Scrolls the page viewport down in steps until `target` is mounted. */
async function scrollUntilMounted(page: Page, target: Locator) {
  const viewport = page.locator('[data-slot="scroll-area-viewport"]').first()
  for (let step = 0; step < 40; step += 1) {
    if ((await target.count()) > 0) return
    await viewport.evaluate((element) => element.scrollBy(0, 600))
    await page.waitForTimeout(50)
  }
  await expect(target, "row mounted after scrolling").toHaveCount(1)
}

test("opening and leaving row 120 restores the list to row 120 past the SSR budget", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const { email, password } = await seedIssueList()
  await signIn(page, email, password)

  await gotoHydrated(page, "/issues")
  const rows = page.locator('[data-slot="issue-row"]')
  // The list is virtualized: only the rows near the window are mounted.
  await expect(rows.first()).toBeVisible()
  await expectVirtualized(rows)

  const targetTitle = "Scroll 120"
  const target = row(page, targetTitle)

  // Scroll the page until row 120 mounts, then bring it fully into view;
  // remember the scroller and position.
  await scrollUntilMounted(page, target)
  await target.scrollIntoViewIfNeeded()
  const scroller = await scrollerSelector(page, targetTitle)
  const before = await scrollTopOf(page, scroller)
  expect(
    await rowVisibleIn(page, targetTitle, scroller),
    "row 120 visible before leaving",
  ).toBe(true)

  // Open the issue and come back through the history.
  await target.getByRole("link").click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await page.locator("html[data-hydrated]").waitFor()
  await page.goBack()
  await expect(page).toHaveURL(/\/issues$/)
  await page.locator("html[data-hydrated]").waitFor()
  await expect(target, "row 120 mounted again after the back").toHaveCount(1)

  // The router restored the scroll past the 50-row SSR head: row 120 is
  // visible again and the position matches the one captured before.
  const after = await scrollTopOf(page, scroller)
  expect(
    Math.abs(after - before),
    `scroll restored (before=${before}, after=${after}, scroller=${scroller})`,
  ).toBeLessThanOrEqual(TOLERANCE_PX)
  expect(await rowVisibleIn(page, targetTitle, scroller), "row 120 after").toBe(
    true,
  )

  // The SSR page itself (a fresh document load) carries the deferred tail's
  // reserved height: reload at the same position and row 120 must be
  // visible again — the restored position must not be clamped to the
  // 50-row head while the tail mounts.
  const reloadBefore = await scrollTopOf(page, scroller)
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(target, "row 120 mounted again after the reload").toHaveCount(1)
  await expectVirtualized(rows)
  const reloadAfter = await scrollTopOf(page, scroller)
  expect(
    Math.abs(reloadAfter - reloadBefore),
    `scroll restored across the reload (before=${reloadBefore}, after=${reloadAfter}, scroller=${scroller})`,
  ).toBeLessThanOrEqual(TOLERANCE_PX)
  expect(
    await rowVisibleIn(page, targetTitle, scroller),
    "row 120 after reload",
  ).toBe(true)
})
