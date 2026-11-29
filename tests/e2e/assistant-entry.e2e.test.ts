import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-entry-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page
    .getByRole("textbox", { exact: true, name: "Nome" })
    .fill("Autora IA")
  await page
    .getByRole("textbox", { exact: true, name: "E-mail" })
    .fill(uniqueEmail())
  await page.getByRole("textbox", { exact: true, name: "Senha" }).fill(password)
  await page.getByRole("button", { exact: true, name: "Criar conta" }).click()

  await expect(page).toHaveURL(/\/verify-email$/)
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await page
    .getByRole("textbox", { exact: true, name: "Código de verificação" })
    .fill(code)
  await page.getByRole("button", { exact: true, name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { exact: true, name: "Nome do workspace" })
    .fill("Workspace IA E2E")
  await page.getByRole("button", { exact: true, name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createDocumentContext(page: Page) {
  await gotoHydrated(page, "/documents")
  await page
    .getByRole("button", { exact: true, name: "Novo documento" })
    .first()
    .click()
  const dialog = page.getByRole("dialog", {
    exact: true,
    name: "Novo documento",
  })
  await dialog.getByRole("button", { exact: true, name: "Tipo" }).click()
  await page.getByRole("option", { exact: true, name: "Especificação" }).click()
  const title = `Contexto IA ${Date.now()}`
  await dialog.getByRole("textbox", { exact: true, name: "Título" }).fill(title)
  await dialog.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(
    page.getByRole("heading", { level: 1, name: title }),
  ).toBeVisible()
  return title
}

test("pede um draft no documento, aplica e abre a execução pela atividade", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const documentTitle = await createDocumentContext(page)

  await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
  const panel = page.getByRole("dialog", { name: "Assistente de IA" })
  await expect(panel).toBeVisible()
  await expect(
    panel
      .getByTestId("assistant-context-chip")
      .filter({ hasText: documentTitle }),
  ).toBeVisible()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)

  await page
    .getByRole("textbox", { exact: true, name: "O que você precisa?" })
    .fill(`Resuma o documento ${documentTitle}`)
  await page.getByRole("button", { exact: true, name: "Enviar" }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  const draft = page.getByTestId("assistant-draft").first()
  await expect(draft).toBeVisible()
  await draft.getByRole("button", { exact: true, name: "Aplicar" }).click()
  await expect(
    draft.getByRole("link", { exact: true, name: "Abrir registro" }),
  ).toBeVisible()

  await gotoHydrated(page, "/activity")
  await expect(
    page.getByText("aprovou um rascunho da IA", { exact: true }),
  ).toBeVisible()
  const viewRun = page
    .getByRole("link", { exact: true, name: "Ver execução" })
    .first()
  await expect(viewRun).toBeVisible()
  await viewRun.click()
  await expect(page).toHaveURL(/\/assistant\/runs\/[0-9a-f-]+$/)
})
