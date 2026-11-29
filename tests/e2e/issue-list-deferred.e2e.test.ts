/**
 * Option (c) of the `/issues` SSR slice: the server renders at most
 * `SSR_ROW_LIMIT` (50) rows; the rest mount client-side right after
 * hydration from the same loader data. This spec proves, with a real list
 * above the limit (55 issues, seeded straight into the e2e database
 * through the domain commands), that:
 *   1. the raw SSR HTML carries exactly 50 issue rows;
 *   2. after hydration the DOM carries all 55;
 *   3. select-all still spans every row, including the deferred ones
 *      (the selection bar reports 55 after "Selecionar todas").
 */

import { createRequire } from "node:module"
import { expect, type Page, test } from "@playwright/test"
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

const SEED_ISSUE_COUNT = 55

/**
 * Seeds one dedicated user/workspace/team with `SEED_ISSUE_COUNT` issues
 * into the e2e database (`E2E_DATABASE_URL` when set — a local `file:`
 * only — else the suite's `file:.data/cinzel-e2e.db`, the same file the
 * dev server runs against; an inherited `DATABASE_URL` is ignored by the
 * helper), so the list crosses the SSR budget without touching the suite
 * fixtures. Returns the e-mail/password so the browser signs in as that
 * user.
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
  const userId = `deferred-${suffix.replace(/[^a-z0-9]/gi, "")}`
  const email = `deferred-${suffix}@example.com`
  const password = `deferred-${suffix}`
  const now = new Date()

  await db.insert(schema.user).values({
    createdAt: now,
    email,
    emailVerified: true,
    id: userId,
    name: "Deferred",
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

  const teamKey = `DF${suffix.slice(0, 2).toUpperCase()}`
  const workspace = await createWorkspaceWithOwner(db, {
    now,
    teamKey,
    teamName: "Deferred",
    userId,
    workspaceName: `Deferred ${suffix}`,
  })
  const actor: WorkspaceActor = {
    email,
    kind: "human",
    role: "owner",
    userId,
    workspaceId: workspace.workspaceId,
  }
  const teamId = (await listTeams(db, actor))[0].id

  // 5 status groups of 11, all five statuses exercised: with the 50-row
  // budget the last group keeps 6 rows in the SSR head and 5 in the
  // client-rendered tail. Rows 1–5 span the five statuses.
  const statuses = [
    "backlog",
    "todo",
    "in_progress",
    "done",
    "canceled",
  ] as const
  for (let index = 1; index <= SEED_ISSUE_COUNT; index += 1) {
    await createIssue(db, {
      actor,
      now,
      priority: "none",
      status: statuses[(index - 1) % statuses.length],
      teamId,
      title: `Deferred ${String(index).padStart(2, "0")}`,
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

function row(page: Page, title: string) {
  return page.locator('[data-slot="issue-row"]', {
    has: page.getByText(title, { exact: true }),
  })
}

test("the issue list defers rows beyond the SSR budget to hydration", async ({
  page,
}) => {
  test.setTimeout(90_000)
  const { email, password } = await seedIssueList()
  await signIn(page, email, password)

  // 1. Raw SSR HTML (no client JS): exactly the SSR budget of rows.
  const response = await page.request.get("/issues")
  const html = await response.text()
  const ssrRowCount = (html.match(/data-slot="issue-row"/g) ?? []).length
  expect(ssrRowCount).toBe(50)

  // 2. After hydration the DOM carries every seeded row.
  await gotoHydrated(page, "/issues")
  await expect(row(page, "Deferred 01")).toBeVisible()
  await expect(page.locator('[data-slot="issue-row"]')).toHaveCount(55)

  // 3. Status icons render inline: every row's single status icon (a 16px
  //    svg carrying a circle) has geometry and a non-zero rendered box,
  //    including the deferred tail rows. `toHaveCount(1)` counts every
  //    matching svg, so a duplicated icon breaks this.
  for (let index = 1; index <= SEED_ISSUE_COUNT; index += 1) {
    const title = `Deferred ${String(index).padStart(2, "0")}`
    const statusIcon = row(page, title)
      .locator('svg[viewBox="0 0 14 14"]')
      .filter({ has: page.locator("circle") })
    await expect(statusIcon, `${title}: status icon`).toHaveCount(1)
    await expect(
      statusIcon.locator("circle, path"),
      `${title}: status icon geometry`,
    ).not.toHaveCount(0)
    if (index <= 5 || index > SEED_ISSUE_COUNT - 2) {
      const box = await statusIcon.boundingBox()
      expect(box, `${title}: status icon box`).not.toBeNull()
      expect(box?.width, `${title}: status icon width`).toBeGreaterThan(0)
      expect(box?.height, `${title}: status icon height`).toBeGreaterThan(0)
    }
  }

  // 4. The group header carries the same status mark, inline.
  const headerIcon = page
    .locator('[data-testid="issue-group"]')
    .first()
    .locator('[data-slot="group-header"]')
    .locator('svg[viewBox="0 0 14 14"]')
    .filter({ has: page.locator("circle") })
  await expect(headerIcon, "group header status icon").toHaveCount(1)
  await expect(
    headerIcon.locator("circle, path"),
    "group header status icon geometry",
  ).not.toHaveCount(0)

  // 5. Select-all spans the deferred rows too: a partial selection shows
  //    the bar, "Selecionar todas" reaches every row of the same query.
  await row(page, "Deferred 05").getByRole("checkbox").click()
  const bar = page.getByTestId("selection-bar")
  await expect(bar).toContainText("1 selecionadas")
  await bar.getByRole("button", { name: "Selecionar todas" }).click()
  await expect(bar).toContainText(`${SEED_ISSUE_COUNT} selecionadas`)

  // 6. The height reserved for the deferred rows follows the open groups:
  //    collapsing every group leaves no blank band below the headers.
  const expanded = page.locator(
    '[data-slot="group-header"] [aria-expanded="true"]',
  )
  while ((await expanded.count()) > 0) await expanded.first().click()
  await expect(page.locator('[data-slot="issue-row"]')).toHaveCount(0)
  // The list is `flex-1` and may grow to fill the viewport, so compare the
  // reserved `min-height` (on the nearest ancestor that sets it) with the
  // content, not the box height.
  const excess = await page
    .locator('[data-testid="issue-group"]')
    .first()
    .evaluate((group) => {
      let list = group.parentElement as HTMLElement
      while (!list.style.minHeight && list.parentElement) {
        list = list.parentElement
      }
      const content = [...list.children].reduce(
        (sum, child) => sum + child.getBoundingClientRect().height,
        0,
      )
      return Number.parseFloat(list.style.minHeight || "0") - content
    })
  expect(excess).toBeLessThan(2)
})
