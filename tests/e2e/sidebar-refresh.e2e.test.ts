import { expect, type Page, test } from "@playwright/test"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`sidebar-refresh-${suffix}@example.com`)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()

  await expect(page).toHaveURL(/\/verify-email$/)
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Engineering")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  // React drops keys and clicks that land before hydration.
  await page.locator("html[data-hydrated]").waitFor()
}

/**
 * Counts server-function requests by export name. In dev the function id
 * is base64url JSON holding the file and the export name.
 */
function trackServerFns(page: Page) {
  const calls: string[] = []
  page.on("request", (request) => {
    const id = request.url().split("/_serverFn/")[1]?.split("?")[0]
    if (!id) return
    calls.push(Buffer.from(decodeURIComponent(id), "base64url").toString())
  })
  return (name: string) => calls.filter((call) => call.includes(name)).length
}

const SIDEBAR_FNS = ["listViewsFn", "countUnreadFn", "listCyclesFn"]

function totalSidebarCalls(count: (name: string) => number): number {
  return SIDEBAR_FNS.reduce((sum, name) => sum + count(name), 0)
}

test("sidebar does not reload on quick navigations within TTL", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  // Let the initial load settle. The sidebar data (views, unread, cycles)
  // loads after the route; wait for all in-flight requests to drain so
  // the initial load's listViewsFn / countUnreadFn / listCyclesFn calls
  // are fully counted in `before`.
  await page.waitForLoadState("networkidle")
  await page.waitForTimeout(1000)

  const count = trackServerFns(page)
  const before = totalSidebarCalls(count)

  // 4 quick sidebar navigations within the 30 s TTL.
  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects/)
  await page.getByRole("link", { name: "Minhas issues" }).first().click()
  await expect(page).toHaveURL(/\/my-issues/)
  await page.getByRole("link", { name: "Iniciativas" }).first().click()
  await expect(page).toHaveURL(/\/initiatives/)
  await page.getByRole("link", { name: "Documentos" }).first().click()
  await expect(page).toHaveURL(/\/documents/)
  await page.waitForLoadState("networkidle")

  // No extra sidebar calls: the data is still fresh (well within 30 s)
  // and no write happened, so the decision function suppresses the load.
  const after = totalSidebarCalls(count)
  expect(after - before).toBe(0)
})

test("sidebar reloads after a write that invalidates", async ({ page }) => {
  await signUpWithWorkspace(page)
  await page.waitForLoadState("networkidle")

  const count = trackServerFns(page)
  const before = totalSidebarCalls(count)

  // Create an issue through the composer (press C, fill, submit). The
  // onboarding's navigation commits the `/issues` URL before the app shell
  // renders, and the shell registers the `C` shortcut in an effect: wait for
  // the list's own header, then retry the key until the composer opens (a
  // press that lands first is dropped, a later one only types into the
  // title, which `fill` replaces).
  await expect(
    page.getByRole("heading", { level: 1, name: "Todas as issues" }),
  ).toBeVisible()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(async () => {
    await page.keyboard.press("c")
    await expect(composer).toBeVisible({ timeout: 1_000 })
  }).toPass()
  await composer
    .getByRole("textbox", { exact: true, name: "Título" })
    .fill("E2E sidebar refresh test")
  await composer.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await page.waitForLoadState("networkidle")

  // The write calls router.invalidate(), which bumps the generation; the
  // next onResolved sees a generation change and reloads.
  const after = totalSidebarCalls(count)
  expect(after - before).toBeGreaterThan(0)
})
