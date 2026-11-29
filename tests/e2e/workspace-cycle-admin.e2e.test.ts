import { expect, type Page, test } from "@playwright/test"
import { closeSettings, settingsDialog } from "./helpers/user-menu"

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
    .fill(`wca-${suffix}@example.com`)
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
  await expect(page).toHaveURL(/\/issues$/, { timeout: 15_000 })
}

test("workspace rename shows the new name in the sidebar", async ({ page }) => {
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Original ${suffix}`)

  // The old deep link opens the settings modal on the workspace section.
  await gotoHydrated(page, "/settings/workspace")
  await expect(page).toHaveURL(/\/issues\?settings=workspace$/)
  const settings = settingsDialog(page)

  const nameInput = settings.getByRole("textbox", {
    name: "Nome",
    exact: true,
  })
  await expect(nameInput).toBeVisible()
  await nameInput.fill(`Renomeado ${suffix}`)
  await settings
    .getByRole("button", { name: "Salvar alterações", exact: true })
    .click()

  await expect(settings.getByRole("status")).toHaveText("Workspace atualizado.")

  // Close the modal: the sidebar workspace switcher shows the new name.
  await closeSettings(page)
  await page.locator('[data-slot="sidebar"]').waitFor()
  // Open the workspace switcher dropdown and verify the new name.
  const trigger = page
    .locator('[data-slot="sidebar"]')
    .getByRole("button")
    .first()
  await trigger.click()
  await expect(
    page.getByRole("menuitem", { name: `Renomeado ${suffix}` }),
  ).toBeVisible()
})

test("delete a cycle and navigate to the cycle list", async ({ page }) => {
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Ciclo Excl ${suffix}`)

  // Navigate to the cycles page and create a cycle through the form.
  await gotoHydrated(page, "/cycles")

  const cycleName = `Ciclo ${suffix}`
  // Open the create form.
  await page.getByRole("button", { name: "Novo ciclo" }).click()
  const nameField = page.getByRole("textbox", {
    name: "Nome",
  })
  await expect(nameField).toBeVisible()
  await nameField.fill(cycleName)
  const createButton = page
    .getByTestId("cycle-create-form")
    .getByRole("button", { name: "Novo ciclo" })
  await createButton.click()
  await page.waitForURL(/\/cycles\/[0-9a-f-]+/)
  const cycleId = new URL(page.url()).pathname.split("/").pop() ?? ""

  // The team's sidebar lists the new cycle (as the current or next one).
  const sidebarCycle = page.locator(
    `[data-testid="sidebar-cycle"][href*="/cycles/${cycleId}"]`,
  )
  await expect(sidebarCycle).toHaveCount(1)

  // Delete the cycle.
  const deleteButton = page.getByTestId("cycle-delete")
  await expect(deleteButton).toBeVisible()
  await deleteButton.click()

  const confirmButton = page.getByTestId("cycle-delete-confirm")
  await confirmButton.click()

  // Assert: URL is /cycles, the cycle is absent from the list.
  await expect(page).toHaveURL(/\/cycles(\/)?(\?|$)/)
  await expect(page.getByText(cycleName)).toHaveCount(0)
  // The sidebar drops the deleted cycle's link too.
  await expect(sidebarCycle).toHaveCount(0)
})
