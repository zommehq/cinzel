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
    .fill(`abas-${suffix}@example.com`)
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

/** Creates through the composer from the list; lands on the detail. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** Moves the open detail's status through its picker. */
async function setStatus(page: Page, label: string) {
  await page.getByTestId("picker-status").click()
  await page
    .getByRole("dialog", { name: "Alterar status" })
    .getByRole("option", { name: label })
    .click()
  await expect(page.getByTestId("picker-status")).toContainText(label)
}

function row(page: Page, key: string) {
  return page.locator(`[data-slot="issue-row"]`, {
    has: page.getByText(key, { exact: true }),
  })
}

function tabs(page: Page) {
  return page.getByRole("tablist", { name: "Filtros rápidos" })
}

function selectedTab(page: Page) {
  return tabs(page).getByRole("tab", { selected: true })
}

test("as abas Ativas, Backlog e Todas escrevem o filtro de status na URL e a URL seleciona a aba", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Fica ativa")
  await createIssue(page, "Vai para o backlog")
  await setStatus(page, "Backlog")
  await createIssue(page, "Vai concluir")
  await setStatus(page, "Concluída")

  // Without a status filter "Todas" is the tab, every row shows.
  await gotoHydrated(page, "/issues")
  await expect(selectedTab(page)).toHaveText("Todas")
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(row(page, "PLA-3")).toBeVisible()

  // "Ativas" is the started-or-ready set; backlog and done leave.
  await tabs(page).getByRole("tab", { name: "Ativas" }).click()
  await expect(page).toHaveURL(/status=todo(,|%2C)in_progress/)
  await expect(selectedTab(page)).toHaveText("Ativas")
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)
  await expect(row(page, "PLA-3")).toHaveCount(0)

  await tabs(page).getByRole("tab", { name: "Backlog" }).click()
  await expect(page).toHaveURL(/status=backlog/)
  await expect(page).not.toHaveURL(/in_progress/)
  await expect(selectedTab(page)).toHaveText("Backlog")
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(row(page, "PLA-1")).toHaveCount(0)

  // "Todas" drops the status filter; the rest of the query is untouched.
  await tabs(page).getByRole("tab", { name: "Todas" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(selectedTab(page)).toHaveText("Todas")
  await expect(row(page, "PLA-3")).toBeVisible()

  // The URL alone selects the tab, and a status set that is no tab's
  // selects none.
  await gotoHydrated(page, "/issues?status=backlog")
  await expect(selectedTab(page)).toHaveText("Backlog")
  await gotoHydrated(page, "/issues?status=done")
  await expect(tabs(page).getByRole("tab")).toHaveCount(3)
  await expect(selectedTab(page)).toHaveCount(0)
})

test("status negado não seleciona aba e escolher uma aba limpa a negação", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Fica ativa")
  await createIssue(page, "Vai concluir")
  await setStatus(page, "Concluída")

  // "Status is not done": the opposite of any tab, so none reads selected.
  await gotoHydrated(page, "/issues?status=done&not=status")
  await expect(page).toHaveURL(/not=status/)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)
  await expect(tabs(page).getByRole("tab")).toHaveCount(3)
  await expect(selectedTab(page)).toHaveCount(0)

  // Picking "Ativas" states the statuses positively: the negation goes.
  await tabs(page).getByRole("tab", { name: "Ativas" }).click()
  await expect(page).toHaveURL(/status=todo(,|%2C)in_progress/)
  await expect(page).not.toHaveURL(/not=/)
  await expect(selectedTab(page)).toHaveText("Ativas")
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)
})
