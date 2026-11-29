import { expect, type Page, test } from "@playwright/test"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
  workspaceMenuItem,
} from "./helpers/user-menu"

const endpoint = "/_app-build"
const notice = (page: Page) => page.getByTestId("stale-tab-notice")

test.use({ locale: "pt-BR" })
test.setTimeout(120_000)

async function hydrated(page: Page) {
  await page.locator("html[data-hydrated]").waitFor()
}

async function account(page: Page) {
  await page.goto("/sign-up")
  await hydrated(page)
  await page
    .getByRole("textbox", { name: "Nome", exact: true })
    .fill("Stale Tab")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`stale-${crypto.randomUUID()}@example.com`)
  await page
    .getByRole("textbox", { name: "Senha", exact: true })
    .fill("Cinzel#2026!")
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  await hydrated(page)
  const code = (
    await page.locator("[data-dev-verification-code]").textContent()
  )?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Missing synthetic verification code")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await hydrated(page)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Stale Tab Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await hydrated(page)
  // Start from an already-open document, after the app shell's effects mount.
  await page.reload()
  await hydrated(page)
  await page.evaluate(() => {
    Object.assign(window, { staleTabMarker: "kept" })
  })
}

async function marker(page: Page) {
  return page.evaluate(() => Reflect.get(window, "staleTabMarker"))
}

async function visible(page: Page, state: "visible" | "hidden" = "visible") {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value,
    })
    document.dispatchEvent(new Event("visibilitychange"))
  }, state)
}

async function changed(page: Page) {
  await page.route(`**${endpoint}`, (route) =>
    route.fulfill({ json: { build: "another-build" } }),
  )
  const response = page.waitForResponse(`**${endpoint}`)
  await visible(page)
  await response
  await expect(notice(page)).toBeVisible()
}

test("real public build endpoint needs no session", async ({ request }) => {
  const response = await request.get(endpoint)
  expect(response.status()).toBe(200)
  expect(response.headers()["cache-control"]).toBe("no-store")
  expect(await response.json()).toEqual({ build: "development" })
})

test("same build preserves window across sidebar navigation", async ({
  page,
}) => {
  await account(page)
  await page.route(`**${endpoint}`, (route) =>
    route.fulfill({ json: { build: "development" } }),
  )
  const response = page.waitForResponse(`**${endpoint}`)
  await visible(page)
  await response
  await expect(notice(page)).toHaveCount(0)
  await page
    .getByRole("link", { name: "Projetos", exact: true })
    .first()
    .click()
  await expect(page).toHaveURL(/\/projects$/)
  expect(await marker(page)).toBe("kept")
})

test("different build preserves comment draft and offers a reload at 390px", async ({
  page,
}, info) => {
  await account(page)
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page
    .getByRole("textbox", { name: "Título", exact: true })
    .fill("Draft stays open")
  await page.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const editor = page.locator('[contenteditable="true"]').last()
  await editor.fill("Rascunho de comentário mantido")
  await changed(page)
  expect(await marker(page)).toBe("kept")
  await expect(editor).toHaveText("Rascunho de comentário mantido")
  await page.setViewportSize({ width: 390, height: 844 })
  const box = await notice(page).boundingBox()
  expect(box).not.toBeNull()
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true)
  await expect(
    notice(page).getByRole("button", { name: "Recarregar" }),
  ).toBeInViewport()
  await page.screenshot({ path: info.outputPath("notice-390.png") })
  await notice(page).getByRole("button", { name: "Recarregar" }).click()
  await hydrated(page)
  await expect.poll(() => marker(page)).toBeUndefined()
})

test("stale sidebar navigation fully loads the public destination and its search", async ({
  page,
}) => {
  await account(page)
  await changed(page)
  const link = page.getByRole("link", { name: "Projetos", exact: true }).last()
  const href = await link.getAttribute("href")
  if (!href?.includes("?team=")) throw new Error("Missing team sidebar search")
  await link.click()
  await expect(page).toHaveURL((url) => `${url.pathname}${url.search}` === href)
  await hydrated(page)
  expect(await marker(page)).toBeUndefined()
})

test("stale back and forward stay with the app", async ({ page }) => {
  await account(page)
  await page
    .getByRole("link", { name: "Projetos", exact: true })
    .first()
    .click()
  await expect(page).toHaveURL(/\/projects$/)
  await page.goBack()
  await expect(page).toHaveURL(/\/issues$/)
  await changed(page)
  await page.goForward()
  await expect(page).toHaveURL(/\/projects$/)
  await page.goBack()
  await expect(page).toHaveURL(/\/issues$/)
  expect(await marker(page)).toBe("kept")
  await expect(notice(page)).toBeVisible()
})

test("stale tab finishes every write of the composer", async ({ page }) => {
  await account(page)
  await changed(page)
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("cinzel:compose", { detail: { status: "in_progress" } }),
    )
  })
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill("Com aviso")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  expect(await marker(page)).toBe("kept")
  await page.reload()
  await hydrated(page)
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
})

test("stale search-only filter navigation preserves window", async ({
  page,
}) => {
  await account(page)
  await changed(page)
  const link = page
    .getByTestId("sidebar-team")
    .getByRole("link", { name: "Issues", exact: true })
    .first()
  const href = await link.getAttribute("href")
  if (!href) throw new Error("Missing filter href")
  await link.click()
  await expect(page).toHaveURL((url) => `${url.pathname}${url.search}` === href)
  expect(await marker(page)).toBe("kept")
  await expect(notice(page)).toBeVisible()
})

test("stale notice survives a workspace switch and the next link loads the new build", async ({
  page,
}) => {
  await account(page)
  // A second synthetic workspace, through the settings modal.
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Workspaces", exact: true }).click()
  await settings
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Stale Tab Second")
  await settings
    .getByRole("button", { name: "Criar workspace", exact: true })
    .click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  await closeSettings(page)
  // A fresh document and marker, then the new-build answer.
  await page.reload()
  await hydrated(page)
  await page.evaluate(() => {
    Object.assign(window, { staleTabMarker: "kept" })
  })
  await changed(page)
  // The switcher's real menu: the switch is programmatic, so the open
  // document (and its marker) survives it.
  const switcher = page.getByTestId("workspace-switcher").first()
  await switcher.click()
  await workspaceMenuItem(page, "Stale Tab Second").click()
  await expect(page).toHaveURL(/\/stale-tab-second(?:-\d+)?\/issues$/)
  await expect(switcher).toContainText("Stale Tab Second")
  // The detection belongs to the tab, not the workspace: the notice
  // outlives the switch.
  await expect(notice(page)).toBeVisible()
  expect(await marker(page)).toBe("kept")
  // The next click on a link to another pathname takes the tab to the new
  // build with a full load.
  await page
    .getByRole("link", { name: "Projetos", exact: true })
    .first()
    .click()
  await expect(page).toHaveURL(/\/stale-tab-second(?:-\d+)?\/projects$/)
  expect(await marker(page)).toBeUndefined()
})

for (const invalid of [
  {
    name: "500",
    status: 500,
    contentType: "application/json",
    body: '{"build":"other"}',
  },
  {
    name: "HTML",
    status: 200,
    contentType: "text/html",
    body: "<html>proxy</html>",
  },
  {
    name: "invalid JSON",
    status: 200,
    contentType: "application/json",
    body: "{",
  },
  {
    name: "invalid shape",
    status: 200,
    contentType: "application/json",
    body: '{"build":null}',
  },
]) {
  test(`${invalid.name} is never a new build`, async ({ page }) => {
    await account(page)
    await page.route(`**${endpoint}`, (route) => route.fulfill(invalid))
    const response = page.waitForResponse(`**${endpoint}`)
    await visible(page)
    await response
    // Let JSON parsing and the state update settle before checking the refusal.
    await page.waitForTimeout(200)
    await expect(notice(page)).toHaveCount(0)
    await page
      .getByRole("link", { name: "Projetos", exact: true })
      .first()
      .click()
    await expect(page).toHaveURL(/\/projects$/)
    expect(await marker(page)).toBe("kept")
  })
}

test("visibility throttle and ten minute visible poll", async ({ page }) => {
  await page.clock.install()
  await account(page)
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
  let calls = 0
  await page.route(`**${endpoint}`, (route) => {
    calls++
    return route.fulfill({ json: { build: "development" } })
  })
  await visible(page, "hidden")
  await page.clock.fastForward(600_000)
  expect(calls).toBe(0)
  await visible(page)
  await expect.poll(() => calls).toBe(1)
  await visible(page)
  await page.clock.fastForward(59_000)
  await visible(page)
  expect(calls).toBe(1)
  await page.clock.fastForward(1_000)
  await visible(page)
  await expect.poll(() => calls).toBe(2)
  await page.clock.fastForward(600_000)
  await expect.poll(() => calls).toBe(3)
})

test("aborted route chunk reloads once then exposes the error", async ({
  page,
}) => {
  await account(page)
  let documents = 0
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      documents++
  })
  await page.route(/_app\/projects\.tsx\?tsr-split=component/, (route) =>
    route.abort(),
  )
  await page
    .getByRole("link", { name: "Projetos", exact: true })
    .first()
    .click()
  await expect.poll(() => documents).toBe(1)
  await hydrated(page)
  // The failed navigation can reload the old location. Retry that same chunk.
  if (!new URL(page.url()).pathname.endsWith("/projects")) {
    await page
      .getByRole("link", { name: "Projetos", exact: true })
      .first()
      .click()
  }
  await expect(page.getByRole("alert")).toBeVisible()
  await page.waitForTimeout(500)
  expect(documents).toBe(1)
  expect(
    await page.evaluate(() =>
      Object.keys(sessionStorage).filter((key) =>
        key.startsWith("tanstack_router_reload:"),
      ),
    ),
  ).toHaveLength(1)
})
