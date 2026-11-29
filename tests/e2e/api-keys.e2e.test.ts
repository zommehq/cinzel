import { expect, type Locator, type Page, test } from "@playwright/test"
import { chooseOption } from "./helpers/select"
import { openSettingsFromUserMenu, settingsDialog } from "./helpers/user-menu"

const password = "Cinzel#2026!"

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `chaves-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function submitSignUp(page: Page, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
}

async function developmentCode(page: Page) {
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  return code
}

async function enterCode(page: Page, code: string) {
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
}

async function activateAccount(page: Page, email: string) {
  await submitSignUp(page, email)
  await enterCode(page, await developmentCode(page))
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
}

async function createWorkspace(page: Page, name: string) {
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

test("emite uma chave de API uma única vez e a revoga", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, "Acme Chaves Workspace")

  await gotoHydrated(page, "/settings/api-keys")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  const history = page.getByTestId("api-key-audit-history")
  await expect(panel.getByText("Nenhuma chave de API ainda.")).toBeVisible()
  await expect(
    history.getByText("Nenhum evento de chave neste workspace."),
  ).toBeVisible()
  // One workspace per key, defaulting to the active one.
  await expect(panel.getByRole("combobox", { name: "Workspace" })).toHaveText(
    "Acme Chaves Workspace",
  )

  // The button gates on the form: a name and at least one scope.
  const createButton = panel.getByRole("button", { name: "Criar chave" })
  await expect(createButton).toBeDisabled()
  await panel.getByRole("textbox", { name: "Nome" }).fill("Claude Code")
  await expect(createButton).toBeDisabled()
  await panel.getByRole("checkbox", { name: "Ler issues" }).check()
  await panel.getByRole("checkbox", { name: "Criar e editar issues" }).check()
  const projectsWrite = panel.getByRole("checkbox", {
    name: "Criar e editar projetos",
  })
  await expect(projectsWrite).not.toBeChecked()
  await projectsWrite.check()
  await chooseOption(
    panel.getByRole("combobox", { name: "Expira em" }),
    "30 dias",
  )
  await createButton.click()

  // The clear key shows exactly once, next to a copy action.
  const secret = page.getByTestId("api-key-secret")
  await expect(secret).toBeVisible()
  const key = await secret.inputValue()
  expect(key.startsWith("cnz_agent_")).toBe(true)
  await expect(
    page.getByText("Copie agora: a chave não será mostrada de novo."),
  ).toBeVisible()
  await panel.getByRole("button", { name: "Copiar" }).click()
  await expect(panel.getByRole("button", { name: "Copiada." })).toBeVisible()
  const clipboard = await page.evaluate(() => navigator.clipboard.readText())
  expect(clipboard).toBe(key)

  // The list carries the start only; the row is already there after invalidate.
  const row = page.getByTestId("api-key-row")
  await expect(row).toHaveCount(1)
  await expect(row).toContainText("Claude Code")
  await expect(row).toContainText(key.slice(0, 14))
  await expect(row).toContainText("Ler issues · Criar e editar issues")
  await expect(row).toContainText("Criar e editar projetos")
  await expect(row).toContainText("Ativa")
  await expect(row.getByTestId("api-key-workspace")).toHaveText(
    "Workspace: Acme Chaves Workspace",
  )
  await expect(row).toContainText("Último uso: Nunca")
  await expect(history.getByTestId("api-key-audit-row")).toHaveCount(1)
  await expect(history.getByTestId("api-key-audit-row").first()).toContainText(
    "Chave criada",
  )

  // After a reload the secret is gone for good and only the start remains.
  await gotoHydrated(page, "/settings/api-keys")
  await expect(page.getByTestId("api-key-secret")).toHaveCount(0)
  await expect(page.getByTestId("api-key-row")).toHaveCount(1)
  await expect(page.getByTestId("api-key-row")).toContainText(key.slice(0, 14))
  await expect(page.getByText(key, { exact: true })).toHaveCount(0)
  await expect(history.getByTestId("api-key-audit-row")).toHaveCount(1)

  await page.getByRole("button", { name: "Revogar" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Chave revogada." }),
  ).toHaveText("Chave revogada.")
  await expect(page.getByTestId("api-key-row")).toHaveCount(0)
  await expect(page.getByText("Nenhuma chave de API ainda.")).toBeVisible()
  const historyRows = history.getByTestId("api-key-audit-row")
  await expect(historyRows).toHaveCount(2)
  await expect(historyRows.first()).toContainText("Chave revogada")
  await expect(historyRows.nth(1)).toContainText("Chave criada")
  const auditedKeyIds = await history
    .getByTestId("api-key-audit-key-id")
    .allTextContents()
  expect(auditedKeyIds).toHaveLength(2)
  expect(auditedKeyIds[0]).toBe(auditedKeyIds[1])
  const historyText = await history.innerText()
  expect(historyText).not.toContain(key)
  expect(historyText).not.toContain(key.slice(0, 14))
  expect(historyText).not.toContain("Claude Code")
  expect(historyText).not.toContain("Ler issues")
  expect(historyText).not.toContain("Criar e editar issues")
  expect(historyText).not.toContain("Criar e editar projetos")
})

test("emite a chave em outro workspace do usuário e mostra o nome na linha", async ({
  page,
}) => {
  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, "Acme Chaves Casa")

  // A second workspace the user owns.
  await gotoHydrated(page, "/issues?settings=workspace")
  const dialog = settingsDialog(page)
  await dialog
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Design Ops")
  await dialog.getByRole("button", { name: "Criar workspace" }).click()
  await expect(dialog.getByText("Workspace criado.")).toBeVisible()

  await dialog.getByRole("link", { name: "Chaves de API", exact: true }).click()
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  const workspace = panel.getByRole("combobox", { name: "Workspace" })
  await expect(workspace).toBeVisible({ timeout: 15_000 })
  await chooseOption(workspace, "Design Ops")
  await expect(workspace).toHaveText("Design Ops")

  await panel.getByRole("textbox", { name: "Nome" }).fill("Agente Ops")
  await panel.getByRole("checkbox", { name: "Ler issues" }).check()
  await panel.getByRole("button", { name: "Criar chave" }).click()
  await expect(page.getByTestId("api-key-secret")).toBeVisible()

  const row = page.getByTestId("api-key-row")
  await expect(row).toHaveCount(1)
  await expect(row).toContainText("Agente Ops")
  await expect(row.getByTestId("api-key-workspace")).toHaveText(
    "Workspace: Design Ops",
  )
  // The form goes back to the active workspace for the next key.
  await expect(workspace).toHaveText("Acme Chaves Casa")
})

test("marcar o último escopo não desloca o modal de Settings", async ({
  page,
}) => {
  await activateAccount(page, uniqueEmail())
  await createWorkspace(page, "Acme Chaves Scroll")

  await gotoHydrated(page, "/issues?settings=api-keys")
  const dialog = settingsDialog(page)
  const lastScope = dialog.getByRole("checkbox", {
    name: "Gerenciar webhooks",
  })
  await expect(lastScope).toBeVisible({ timeout: 15_000 })

  const top = (locator: Locator) =>
    locator.evaluate((element) => element.getBoundingClientRect().top)
  const nav = dialog.getByRole("navigation").first()
  const [popupTop, navTop] = await Promise.all([top(dialog), top(nav)])

  // A click on the label forwards focus to the checkbox's hidden input.
  await dialog.getByText("Gerenciar webhooks", { exact: true }).click()
  await expect(lastScope).toBeChecked()

  // The modal is a fixed frame: only the section's own ScrollArea scrolls.
  // A focus on the visually hidden checkbox input must not scroll the popup
  // (`overflow-hidden` is still programmatically scrollable).
  expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0)
  expect(await top(dialog)).toBe(popupTop)
  expect(await top(nav)).toBe(navTop)
})

/**
 * The listing runs on the server during SSR, so the only place a failure can
 * be injected from the browser is the client-side loader: navigate through
 * the sidebar and answer the `listApiKeysFn` call with a 500.
 */
function isListApiKeysCall(url: URL) {
  if (!url.pathname.startsWith("/_serverFn/")) return false
  const id = url.pathname.split("/")[2] ?? ""
  const decoded = Buffer.from(
    id.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  )
  return decoded.toString("utf8").includes("listApiKeysFn")
}

function isListApiKeyAuditEventsCall(url: URL) {
  if (!url.pathname.startsWith("/_serverFn/")) return false
  const id = url.pathname.split("/")[2] ?? ""
  const decoded = Buffer.from(
    id.replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  )
  return decoded.toString("utf8").includes("listApiKeyAuditEventsFn")
}

test("mantém Settings de pé quando a listagem de chaves falha", async ({
  page,
}) => {
  const email = uniqueEmail()
  await activateAccount(page, email)
  await createWorkspace(page, "Acme Chaves Falha")

  await page.route(isListApiKeysCall, (route) =>
    route.fulfill({
      body: JSON.stringify({ message: "errors.common.unknown" }),
      contentType: "application/json",
      status: 500,
    }),
  )
  await openSettingsFromUserMenu(page)
  await settingsDialog(page)
    .getByRole("link", { name: "Chaves de API", exact: true })
    .click()
  await expect(page).toHaveURL(/\/issues\?settings=api-keys$/)

  // The panel surfaces the failure and keeps its form usable.
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  const history = page.getByTestId("api-key-audit-history")
  await expect(panel.getByRole("alert")).toHaveText("Algo deu errado")
  await expect(panel.getByRole("textbox", { name: "Nome" })).toBeVisible()
  await expect(
    panel.getByRole("checkbox", { name: "Ler issues" }),
  ).toBeVisible()
  await expect(panel.getByRole("button", { name: "Criar chave" })).toBeVisible()
  await expect(panel.getByText("Nenhuma chave de API ainda.")).toHaveCount(0)
  await expect(
    history.getByText("Nenhum evento de chave neste workspace."),
  ).toBeVisible()

  // The settings modal stays up; the other sections were not part of this load.
  const settings = settingsDialog(page)
  await expect(
    settings.getByRole("heading", { name: "Configurações" }),
  ).toBeVisible()
  await expect(
    settings.getByRole("link", { name: "Perfil", exact: true }),
  ).toBeVisible()
  await settings.getByRole("link", { name: "Perfil", exact: true }).click()
  // The profile section shows the e-mail; the sidebar's user menu has it
  // too (sidebar-07), so scope to the settings content.
  await expect(
    page.getByTestId("settings-content").getByText(email, { exact: true }),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "Trocar senha" })).toBeVisible()
})

test("mantém a lista de chaves quando o histórico falha", async ({ page }) => {
  const email = uniqueEmail()
  await activateAccount(page, email)
  await createWorkspace(page, "Acme Histórico Falha")

  await page.route(isListApiKeyAuditEventsCall, (route) =>
    route.fulfill({
      body: JSON.stringify({ message: "errors.common.unknown" }),
      contentType: "application/json",
      status: 500,
    }),
  )
  await openSettingsFromUserMenu(page)
  await settingsDialog(page)
    .getByRole("link", { name: "Chaves de API", exact: true })
    .click()
  await expect(page).toHaveURL(/\/issues\?settings=api-keys$/)

  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  const history = page.getByTestId("api-key-audit-history")
  // The section loads its own data inside the modal; a cold dev server on a
  // CI runner took longer than the default 5 s to paint it.
  await expect(panel.getByRole("textbox", { name: "Nome" })).toBeVisible({
    timeout: 15_000,
  })
  await expect(panel.getByText("Nenhuma chave de API ainda.")).toBeVisible()
  await expect(history.getByRole("alert")).toHaveText("Algo deu errado")
  await expect(
    history.getByText("Nenhum evento de chave neste workspace."),
  ).toHaveCount(0)
})
