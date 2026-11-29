import { expect, type Page, test } from "@playwright/test"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`a11y-names-${suffix}@example.com`)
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
    .fill("Acme A11y Names")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createProject(page: Page, name: string) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
}

test("pt-BR: a lista do cmdk e os controles do calendário têm nomes acessíveis em português", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // ⌘K: the command menu listbox is named after the interface language.
  await gotoHydrated(page, "/issues")
  await page.keyboard.press("ControlOrMeta+k")
  await expect(page.getByRole("listbox", { name: "Sugestões" })).toBeVisible()
  await page.keyboard.press("Escape")

  // Date picker: the DayPicker navigation controls carry the pt-BR labels
  // from `react-day-picker/locale`.
  await createProject(page, "Projeto A11y")
  await page.getByTestId("project-target-date").click()
  await expect(
    page.getByRole("button", { name: "Ir para o mês anterior" }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Ir para o próximo mês" }),
  ).toBeVisible()
  await expect(
    page.getByRole("navigation", { name: "Barra de navegação" }),
  ).toBeVisible()
})

test("en: the cmdk list and the calendar controls keep their English accessible names", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // Explicit cookie choice switches the whole interface to English.
  await gotoHydrated(page, "/issues")
  const origin = new URL(page.url()).origin
  await page
    .context()
    .addCookies([{ name: "cinzel_locale", value: "en", url: origin }])
  await gotoHydrated(page, "/issues")

  await page.keyboard.press("ControlOrMeta+k")
  await expect(page.getByRole("listbox", { name: "Suggestions" })).toBeVisible()
  await page.keyboard.press("Escape")

  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Name" }).fill("Project A11y")
  await page
    .locator("form")
    .getByRole("button", { name: "New project" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  await page.getByTestId("project-target-date").click()
  await expect(
    page.getByRole("button", { name: "Go to the Previous Month" }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Go to the Next Month" }),
  ).toBeVisible()
})
