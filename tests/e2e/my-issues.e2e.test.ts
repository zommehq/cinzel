import { expect, type Page, test } from "@playwright/test"
import { closeSettings } from "./helpers/user-menu"

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `${prefix}-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function developmentCode(page: Page) {
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  return code
}

async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const code = await developmentCode(page)
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
}

async function createWorkspace(page: Page, name: string) {
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function inviteMember(page: Page, email: string) {
  await gotoHydrated(page, "/settings/members")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(email)
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url()
}

async function assignTo(page: Page, name: string) {
  await page.getByTestId("picker-assignee").click()
  await page.getByRole("option", { exact: true, name }).click()
  await expect(page.getByTestId("picker-assignee")).toHaveText(name)
}

test("minhas issues agrupa atribuídas, separa criadas e inscritas e mostra a atividade", async ({
  page,
  browser,
}) => {
  const biaEmail = uniqueEmail("bia")
  await activateAccount(page, "Ana", uniqueEmail("ana"))
  await createWorkspace(page, "Acme My Issues")
  await inviteMember(page, biaEmail)
  // The settings modal makes the app inert: close it before using the sidebar.
  await closeSettings(page)
  await expect(page).toHaveURL(/\/issues/)

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+/)

  await createIssue(page, "Alvo solto")
  await createIssue(page, "Bloqueadora")
  await assignTo(page, "Ana")
  await page.getByTestId("relation-add").click()
  await expect(page.getByTestId("relation-type")).toHaveText("Bloqueia")
  await page.getByRole("combobox", { name: "Buscar issue…" }).fill("Alvo solto")
  await page.getByRole("option", { name: /Alvo solto/ }).click()
  await expect(page.getByTestId("relation-row")).toHaveAttribute(
    "data-type",
    "blocks",
  )

  await createIssue(page, "No ciclo atual")
  await assignTo(page, "Ana")
  await page.getByTestId("picker-cycle").click()
  await page.getByRole("option", { name: /Ciclo 1/ }).click()
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")

  const biaContext = await browser.newContext({ locale: "pt-BR" })
  const bia = await biaContext.newPage()
  await activateAccount(bia, "Bia", biaEmail)
  await expect(bia).toHaveURL(/\/issues$/)
  await createIssue(bia, "Feita pela Bia")
  await assignTo(bia, "Ana")
  const subscribedUrl = await createIssue(bia, "Só da Bia")
  await biaContext.close()

  await gotoHydrated(page, subscribedUrl)
  await page
    .getByRole("textbox", { name: "Escreva um comentário…" })
    .fill("Ana comentou aqui")
  await page.getByRole("button", { name: "Comentar" }).click()
  await expect(page.getByText("Ana comentou aqui")).toBeVisible()

  await gotoHydrated(page, "/issues")
  await page.getByRole("link", { name: "Minhas issues" }).click()
  await expect(page).toHaveURL(/\/my-issues$/)
  await expect(page.getByTestId("my-issues-tab-assigned")).toHaveAttribute(
    "aria-selected",
    "true",
  )

  const blocking = page.locator(
    '[data-testid="my-issues-group"][data-group="blocking"]',
  )
  await expect(blocking).toContainText("Bloqueadora")
  await expect(blocking).not.toContainText("No ciclo atual")
  const current = page.locator(
    '[data-testid="my-issues-group"][data-group="currentCycle"]',
  )
  await expect(current).toContainText("No ciclo atual")
  await expect(page.getByTestId("my-issues")).toContainText("Feita pela Bia")

  await page.getByTestId("my-issues-tab-created").click()
  await expect(page).toHaveURL(/tab=created/)
  await expect(page.getByTestId("my-issues")).toContainText("Bloqueadora")
  await expect(page.getByTestId("my-issues")).not.toContainText(
    "Feita pela Bia",
  )

  await page.getByTestId("my-issues-tab-subscribed").click()
  await expect(page).toHaveURL(/tab=subscribed/)
  await expect(page.getByTestId("my-issues")).toContainText("Só da Bia")

  await page.getByTestId("my-issues-tab-activity").click()
  await expect(page).toHaveURL(/tab=activity/)
  await expect(page.getByTestId("my-issues-day").first()).toHaveText("Hoje")
  await expect(
    page.getByTestId("my-issues-activity").filter({ hasText: "Só da Bia" }),
  ).toContainText("comentou")

  await page.getByTestId("my-issues-tab-assigned").click()
  await page.setViewportSize({ width: 1280, height: 800 })
  const bar = page.locator("[data-slot=page-header] header")
  const group = page.locator("[data-slot=group-header]").first()
  const row = page.locator("[data-slot=issue-row]").first()
  await expect
    .poll(async () => Math.round((await bar.boundingBox())?.height ?? 0))
    .toBe(48)
  await expect
    .poll(async () => Math.round((await group.boundingBox())?.height ?? 0))
    .toBe(36)
  await expect
    .poll(async () => Math.round((await row.boundingBox())?.height ?? 0))
    .toBe(40)

  await page.setViewportSize({ width: 390, height: 800 })
  await expect
    .poll(async () =>
      page
        .getByTestId("my-issues")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
})
