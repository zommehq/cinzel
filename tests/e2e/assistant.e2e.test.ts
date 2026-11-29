import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

/**
 * A run streams through the fake provider and then persists its draft; on a
 * loaded CI runner that took longer than the default 5 s.
 */
const DRAFT_TIMEOUT = 20_000

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora IA")
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail())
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
    .fill("Workspace IA E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createDocumentContext(page: Page) {
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const dialog = page.getByRole("dialog", { name: "Novo documento" })
  await dialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  const title = `Contexto IA ${Date.now()}`
  await dialog.getByRole("textbox", { name: "Título" }).fill(title)
  await dialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()
  return title
}

async function createProjectContext(page: Page) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  const title = `Projeto IA ${Date.now()}`
  await page.getByRole("textbox", { name: "Nome" }).fill(title)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  // The list reloads (`invalidate({ sync: true })`) before the detail opens.
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/, { timeout: 15_000 })
  await expect(page.getByRole("heading", { name: title })).toBeVisible()
  return title
}

test("cria, edita, rejeita drafts da IA e aplica issue ao projeto", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const documentTitle = await createDocumentContext(page)
  const projectTitle = await createProjectContext(page)

  await gotoHydrated(page, "/assistant")
  const documentPrompt = page.getByTestId("assistant-prompt")
  await documentPrompt.fill(`@${documentTitle}`)
  await page
    .getByTestId("assistant-context-popup")
    .getByRole("option")
    .filter({ hasText: documentTitle })
    .click()
  await expect(
    page
      .getByTestId("assistant-context-chip")
      .filter({ hasText: documentTitle }),
  ).toBeVisible()

  const requestedTitle = `Rascunho IA ${Date.now()}`
  const composer = page.getByRole("textbox", { name: "O que você precisa?" })
  await composer.fill(requestedTitle)
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible({ timeout: DRAFT_TIMEOUT })
  // DJA-289: an accepted send leaves the composer empty.
  await expect(composer).toHaveValue("")

  const firstDraft = page.getByTestId("assistant-draft").first()
  await expect(firstDraft).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath("assistant-draft.png"),
    fullPage: true,
  })
  await firstDraft.getByRole("button", { name: "Editar e aplicar" }).click()
  const editedTitle = `${requestedTitle} editado`
  await firstDraft.getByRole("textbox", { name: "Título" }).fill(editedTitle)
  await firstDraft.getByRole("button", { name: "Editar e aplicar" }).click()
  const createdRecord = firstDraft.getByRole("link", { name: "Abrir registro" })
  await expect(createdRecord).toBeVisible()
  await createdRecord.click()
  await expect(page.getByRole("heading", { name: editedTitle })).toBeVisible()

  await gotoHydrated(page, "/assistant")
  await page
    .getByRole("textbox", { name: "O que você precisa?" })
    .fill(`Rejeitar ${Date.now()}`)
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible({ timeout: DRAFT_TIMEOUT })
  const rejectedDraft = page.getByTestId("assistant-draft").first()
  await expect(rejectedDraft).toBeVisible()
  await rejectedDraft
    .getByRole("button", { name: "Rejeitar", exact: true })
    .click()
  await rejectedDraft
    .getByRole("button", { name: "Confirmar rejeição" })
    .click()
  await expect(
    rejectedDraft.getByText("Rejeitado", { exact: true }),
  ).toBeVisible()

  const projectPrompt = page.getByTestId("assistant-prompt")
  await projectPrompt.fill(`@${projectTitle}`)
  await page
    .getByTestId("assistant-context-popup")
    .getByRole("option")
    .filter({ hasText: projectTitle })
    .click()
  await page
    .getByRole("textbox", { name: "O que você precisa?" })
    .fill(`issue: Issue IA ${Date.now()}\nDescrição criada pela IA.`)
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible({ timeout: DRAFT_TIMEOUT })
  const issueDraft = page.getByTestId("assistant-draft").first()
  await expect(issueDraft).toBeVisible()
  await issueDraft.getByRole("button", { name: "Aplicar", exact: true }).click()
  const issueLink = issueDraft.getByRole("link", { name: "Abrir registro" })
  await expect(issueLink).toBeVisible()
  await issueLink.click()
  await expect(page.getByRole("heading", { name: /^Issue IA/ })).toBeVisible()
  await expect(page.getByTestId("picker-project")).toContainText(projectTitle)
  await page.screenshot({
    path: testInfo.outputPath("applied-issue.png"),
    fullPage: true,
  })
})

test("revisa e aplica um draft de Intake com autoria humana", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/assistant")

  const title = `Intake da IA ${Date.now()}`
  await page
    .getByRole("textbox", { name: "O que você precisa?" })
    .fill(
      `intake: ${title}\nContexto proposto pela IA.\nResultado esperado pela IA.`,
    )
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible({ timeout: DRAFT_TIMEOUT })

  const draft = page.getByTestId("assistant-draft").first()
  await expect(draft).toContainText(title)
  await expect(draft).toContainText("Contexto proposto pela IA.")
  await expect(draft).toContainText("Resultado esperado pela IA.")
  await draft.getByRole("button", { name: "Editar e aplicar" }).click()
  const editedTitle = `${title} revisado`
  await draft.getByRole("textbox", { name: "Título" }).fill(editedTitle)
  await draft
    .getByRole("textbox", { name: "Resultado esperado" })
    .fill("Resultado aprovado pela pessoa.")
  await draft.getByRole("button", { name: "Editar e aplicar" }).click()

  const link = draft.getByRole("link", { name: "Abrir registro" })
  await expect(link).toHaveAttribute("href", /\/intakes\/[0-9a-f-]+\?team=/)
  await link.click()
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    editedTitle,
  )
  await expect(page.getByTestId("intake-origin")).toHaveText("Agente")
  await expect(page.getByTestId("intake-author")).toContainText("Autora IA")
  await expect(page.getByText("Resultado aprovado pela pessoa.")).toBeVisible()

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByTestId("intake-origin")).toHaveText("Agente")
  await expect(page.getByTestId("intake-author")).toContainText("Autora IA")
})
