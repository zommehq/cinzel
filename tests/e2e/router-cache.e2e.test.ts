import { expect, type Page, test } from "@playwright/test"
import { chooseOption } from "./helpers/select"
import { settingsDialog } from "./helpers/user-menu"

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
    .fill(`router-cache-${suffix}@example.com`)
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

test("hovers and quick navigations reuse the shell and the locale", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const count = trackServerFns(page)
  await page.waitForLoadState("networkidle")

  for (const name of ["Projetos", "Minhas issues", "Iniciativas"]) {
    await page.getByRole("link", { name }).first().hover()
    await page.waitForTimeout(300)
  }
  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects/)
  await page.getByRole("link", { name: "Minhas issues" }).first().click()
  await expect(page).toHaveURL(/\/my-issues/)
  await page.waitForLoadState("networkidle")

  // The hovers ran route loaders, so the ids decode to real exports.
  expect(count("_createServerFn_handler")).toBeGreaterThan(0)
  // The client fetches the shell at most once (the SSR copy is not
  // cached on the client) and never asks for the locale again.
  expect(count("loadAppShell")).toBeLessThanOrEqual(1)
  expect(count("loadLocale")).toBe(0)
})

test("language change takes effect on next navigation", async ({ page }) => {
  await signUpWithWorkspace(page)

  // Navigate to preferences
  await page.goto("/settings/preferences")
  await page.locator("html[data-hydrated]").waitFor()

  // Change the language to English through the preset's Select (a combobox
  // button whose options open in a portal); the page re-renders in English
  // once the write lands.
  await chooseOption(
    settingsDialog(page).getByRole("combobox", { name: "Idioma" }),
    "English",
  )
  await expect(page.locator("html")).toHaveAttribute("lang", "en")

  // Close the settings modal (the deep link opened it over /issues): the
  // app behind is inert until then. The close button is translated too.
  await settingsDialog(page)
    .getByRole("button", { exact: true, name: "Close" })
    .last()
    .click()
  await expect(settingsDialog(page)).toHaveCount(0)
  await expect(page).toHaveURL(/\/issues$/)
  // The locale cache was cleared with the language write, so this
  // navigation re-fetches the locale and re-renders the page in English.
  // Navigate to My issues and wait for the page header heading, which
  // is "My issues" in English and "Minhas issues" in pt-BR — a stable
  // translated element without a fixed sleep.
  await page.getByRole("link", { name: "My issues" }).first().click()
  await expect(page).toHaveURL(/\/my-issues$/)
  await expect(page.getByRole("heading", { name: "My issues" })).toBeVisible({
    timeout: 10_000,
  })
})
