import { expect, type Page, test } from "@playwright/test"
import { openSettingsFromUserMenu, settingsDialog } from "./helpers/user-menu"

const password = "Cinzel#2026!"
// Nothing listens on port 9: a delivery only fails, which this spec ignores.
const endpoint = "http://127.0.0.1:9/hook"

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `webhooks-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function activateAccount(page: Page, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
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
}

async function createWorkspace(page: Page, name: string) {
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

test("registra um webhook, mostra o segredo uma vez, desativa e exclui", async ({
  page,
}) => {
  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, "Acme Webhooks Workspace")

  await openSettingsFromUserMenu(page)
  await settingsDialog(page)
    .getByRole("link", { exact: true, name: "Webhooks" })
    .click()
  await expect(page).toHaveURL(/\/issues\?settings=webhooks$/)

  const panel = settingsDialog(page).locator("section", {
    has: page.getByRole("heading", { name: "Webhooks" }),
  })
  await expect(panel.getByText("Nenhum webhook ainda.")).toBeVisible()
  await expect(
    panel.getByText("Só são aceitos hosts liberados pelo servidor."),
  ).toBeVisible()

  // Every event starts checked; the button waits for a URL.
  for (const name of [
    "Issue atribuída",
    "Issue sem responsável",
    "Labels da issue alteradas",
    "Status da issue alterado",
    "Comentário em issue",
  ]) {
    await expect(panel.getByRole("checkbox", { name })).toBeChecked()
  }
  const createButton = panel.getByRole("button", { name: "Criar webhook" })
  await expect(createButton).toBeDisabled()
  await panel.getByRole("textbox", { name: "URL do endpoint" }).fill(endpoint)
  await expect(createButton).toBeEnabled()
  await createButton.click()

  // The signing secret shows exactly once.
  const secret = page.getByTestId("webhook-secret")
  await expect(secret).toBeVisible()
  expect((await secret.inputValue()).startsWith("whsec_")).toBe(true)
  await expect(
    panel.getByText(
      "Copie agora: o segredo de assinatura não será mostrado de novo.",
    ),
  ).toBeVisible()

  const row = panel.getByTestId("webhook-row")
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(endpoint)
  await expect(row).toContainText("Todos os projetos · Todos os eventos")
  await expect(row.getByText("Ativo", { exact: true })).toBeVisible()

  // After a reload the secret is gone for good and the row stays.
  await gotoHydrated(page, "/issues?settings=webhooks")
  await expect(page.getByTestId("webhook-secret")).toHaveCount(0)
  await expect(panel.getByTestId("webhook-row")).toHaveCount(1)
  await expect(panel.getByTestId("webhook-row")).toContainText(endpoint)

  await row.getByRole("button", { name: "Desativar" }).click()
  await expect(panel.getByRole("status")).toHaveText("Webhook desativado.")
  await expect(row.getByText("Desativado", { exact: true })).toBeVisible()
  await row.getByRole("button", { name: "Ativar" }).click()
  await expect(panel.getByRole("status")).toHaveText("Webhook ativado.")
  await expect(row.getByText("Ativo", { exact: true })).toBeVisible()

  // No issue event happened, so the delivery log is empty.
  await row.getByRole("button", { name: "Entregas" }).click()
  await expect(row.getByTestId("webhook-deliveries")).toBeVisible()
  await expect(row.getByText("Nenhuma entrega ainda.")).toBeVisible()

  await row.getByRole("button", { name: "Excluir" }).click()
  const confirm = page.getByRole("alertdialog")
  await expect(confirm).toContainText("Excluir webhook?")
  await confirm.getByRole("button", { name: "Excluir" }).click()
  await expect(panel.getByRole("status")).toHaveText("Webhook excluído.")
  await expect(panel.getByTestId("webhook-row")).toHaveCount(0)
  await expect(panel.getByText("Nenhum webhook ainda.")).toBeVisible()
})
