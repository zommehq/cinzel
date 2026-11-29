import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page, workspace: string) {
  const suffix = uniqueSuffix()
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Teste Cinzel")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`product-gaps-${suffix}@example.com`)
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
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(workspace)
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

async function setProjectTargetDate(page: Page, value: string) {
  await page.getByTestId("project-target-date").click()
  await page.getByTestId("project-target-date-input").fill(value)
  await page.getByRole("button", { name: "Aplicar" }).click()
  await expect(page.getByTestId("project-target-date")).not.toContainText(
    "Sem data",
  )
}

async function createInitiative(page: Page, name: string) {
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill(name)
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
}

async function linkProject(page: Page, name: string) {
  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name }).click()
  await expect(
    page.getByTestId("initiative-project").filter({ hasText: name }),
  ).toBeVisible()
}

test("dashboard vazio e roadmap separam projetos com e sem data", async ({
  page,
}) => {
  const suffix = uniqueSuffix()
  const datedProject = `Projeto com data ${suffix}`
  const undatedProject = `Projeto sem data ${suffix}`
  const initiative = `Iniciativa ${suffix}`
  await signUpWithWorkspace(page, `Workspace ${suffix}`)

  await gotoHydrated(page, "/dashboard")
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible()
  await expect(
    page.getByText("Nenhum intake em aberto.", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText("Nenhum ciclo em andamento hoje.", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText("Nenhum projeto exige atenção agora.", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText("Nenhuma revisão de IA pendente.", { exact: true }),
  ).toBeVisible()
  const activity = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Atividade recente" }) })
  await expect(
    activity
      .getByRole("listitem")
      .filter({ hasText: "Teste Cinzel" })
      .filter({ hasText: "criou o workspace" }),
  ).toBeVisible()

  await gotoHydrated(page, "/roadmap")
  await expect(
    page.getByText("Este workspace ainda não tem projetos.", { exact: true }),
  ).toBeVisible()

  await createProject(page, datedProject)
  const targetDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
  await setProjectTargetDate(page, targetDate)
  await createProject(page, undatedProject)
  await createInitiative(page, initiative)
  await linkProject(page, datedProject)
  await linkProject(page, undatedProject)

  await gotoHydrated(page, "/roadmap")
  await expect(page.getByRole("heading", { name: initiative })).toBeVisible()
  const initiativeGroup = page.locator("section").filter({
    has: page.getByRole("heading", { name: initiative }),
  })
  await expect(
    initiativeGroup.getByTestId("initiative-timeline-bar"),
  ).toHaveCount(1)
  const datedBar = initiativeGroup.getByRole("link", { name: datedProject })
  await expect(datedBar).toHaveCount(1)
  await expect(
    page.getByText("Projetos sem datas", { exact: true }),
  ).toBeVisible()
  const undatedLink = initiativeGroup
    .locator("ul")
    .getByRole("link", { name: undatedProject })
  await expect(undatedLink).toBeVisible()

  await datedBar.click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await expect(page.locator("#project-name")).toHaveValue(datedProject)
  await gotoHydrated(page, "/roadmap")
  await page.getByRole("link", { name: undatedProject }).click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await expect(page.locator("#project-name")).toHaveValue(undatedProject)

  await gotoHydrated(page, "/dashboard")
  const datedProjectLink = activity
    .getByRole("link", { name: datedProject })
    .first()
  await expect(datedProjectLink).toBeVisible()
  await expect(datedProjectLink).toHaveAttribute(
    "href",
    /\/projects\/[0-9a-f-]+$/,
  )
  const undatedProjectLink = activity
    .getByRole("link", { name: undatedProject })
    .first()
  await expect(undatedProjectLink).toBeVisible()
  await expect(undatedProjectLink).toHaveAttribute(
    "href",
    /\/projects\/[0-9a-f-]+$/,
  )
})

test("documento removido pode ser restaurado com conteúdo e versões", async ({
  page,
}) => {
  const suffix = uniqueSuffix()
  const title = `Documento tombstone ${suffix}`
  await signUpWithWorkspace(page, `Workspace documentos ${suffix}`)
  await gotoHydrated(page, "/documents")

  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const createDialog = page.getByRole("dialog", { name: "Novo documento" })
  await createDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  await createDialog.getByRole("textbox", { name: "Título" }).fill(title)
  await createDialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()

  await page.getByRole("button", { name: "Editar", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Escreva em Markdown…" })
    .fill("Conteúdo da versão dois.")
  await page.getByRole("button", { name: "Salvar", exact: true }).click()
  await expect(
    page.getByText("Conteúdo da versão dois.", { exact: true }),
  ).toBeVisible()

  await page.getByRole("button", { name: "Editar", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Escreva em Markdown…" })
    .fill("Conteúdo da versão três.")
  await page.getByRole("button", { name: "Salvar", exact: true }).click()
  await expect(
    page.getByText("Conteúdo da versão três.", { exact: true }),
  ).toBeVisible()

  const trashedDocumentUrl = page.url()
  await page.getByTestId("artifact-trash-start").click()
  await page.getByTestId("artifact-trash-confirm").click()
  await expect(page).toHaveURL(/\/documents$/)
  await expect(
    page.getByText("Nenhum documento ainda", { exact: true }),
  ).toBeVisible()
  const trashedDocumentResponse = await page.request.get(trashedDocumentUrl)
  expect(trashedDocumentResponse.status()).toBe(404)

  await page.getByTestId("documents-trash-tab").click()
  const trashedRow = page.getByTestId("artifact-row").filter({ hasText: title })
  await expect(trashedRow).toBeVisible()
  const restoreButton = trashedRow.getByRole("button", { name: "Restaurar" })
  await restoreButton.click()
  await expect(trashedRow).toHaveCount(0)

  await page.getByRole("tab", { name: "Documentos", exact: true }).click()
  const restoredRow = page
    .getByTestId("artifact-row")
    .filter({ hasText: title })
  await expect(restoredRow).toBeVisible()
  await restoredRow.getByRole("link", { name: title }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(
    page.getByText("Conteúdo da versão três.", { exact: true }),
  ).toBeVisible()

  await page.getByRole("tab", { name: "Histórico" }).click()
  const history = page.getByTestId("artifact-history")
  await expect(history).toContainText("v2")
  await expect(history).toContainText("v3")
  await history.getByRole("button", { name: "Comparar" }).click()
  await expect(history).toContainText("Conteúdo da versão dois.")
  await expect(history).toContainText("Conteúdo da versão três.")
})
