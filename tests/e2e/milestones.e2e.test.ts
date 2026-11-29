import { expect, type Page, test } from "@playwright/test"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function waitForProjectSave(page: Page) {
  await expect(page.locator("[data-project-detail]")).toHaveAttribute(
    "data-saving",
    "false",
  )
}

async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`piloto-${suffix}@example.com`)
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
    .fill("Acme Milestones Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createProject(page: Page, name: string) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page.locator("#create-project-lead").click()
  await page.getByRole("option", { exact: true, name: "Piloto" }).click()
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
}

async function createMilestone(page: Page, name: string) {
  await page.getByTestId("milestone-name").fill(name)
  await page.getByTestId("milestone-create").click()
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: name }),
  ).toBeVisible()
}

test("milestones, iniciativa e abas no detalhe do projeto", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Core Delivery")
  const projectUrl = page.url()

  await expect(page.getByTestId("project-tab-overview")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(page.getByTestId("project-milestones-overview")).toContainText(
    "Nenhum milestone neste projeto.",
  )

  await createMilestone(page, "Alpha")
  await createMilestone(page, "Beta")
  const rows = page.getByTestId("milestone-row")
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText("Alpha")
  await expect(rows.nth(1)).toContainText("Beta")

  await page.getByRole("button", { name: "Subir Beta" }).click()
  await expect(rows.nth(0)).toContainText("Beta")
  await expect(rows.nth(1)).toContainText("Alpha")

  await page.getByRole("button", { name: "Concluir Alpha" }).click()
  await expect(rows.filter({ hasText: "Alpha" })).toContainText("Concluído")
  await expect(
    rows
      .filter({ hasText: "Alpha" })
      .getByRole("button", { name: "Concluir Alpha" }),
  ).toHaveCount(0)

  await page.getByTestId("project-tab-overview").click()
  await page
    .getByTestId("milestone-overview-row")
    .filter({ hasText: "Alpha" })
    .click()
  await expect(page).toHaveURL(/[?&]milestone=/)
  await expect(page.getByTestId("project-tab-issues")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(page.getByText("Nenhuma issue neste milestone.")).toBeVisible()
  await page.getByRole("button", { name: "Limpar filtro" }).click()
  await expect(page).not.toHaveURL(/milestone=/)
  await expect(
    page.getByText("Nenhuma issue vinculada a este projeto."),
  ).toBeVisible()

  await page
    .getByTestId("milestone-row")
    .filter({ hasText: "Alpha" })
    .getByRole("link", { name: /Alpha/ })
    .click()
  await expect(page).toHaveURL(/[?&]milestone=/)
  await expect(page.getByTestId("project-tab-issues")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await page.getByRole("button", { name: "Limpar filtro" }).click()
  await expect(page).not.toHaveURL(/milestone=/)

  // The feed is never empty: creating the project is its first event.
  await page.getByTestId("project-tab-activity").click()
  await expect(page.getByTestId("project-activity-empty")).toHaveCount(0)
  await expect(
    page
      .getByTestId("project-activity-row")
      .filter({ hasText: "criou o projeto" }),
  ).toHaveCount(1)

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("North Star")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)

  await gotoHydrated(page, projectUrl)
  await page.locator("#project-initiative").click()
  await page.getByRole("option", { exact: true, name: "North Star" }).click()
  await expect(page.locator("#project-initiative")).toContainText("North Star")

  await page.setViewportSize({ width: 1280, height: 800 })
  const bar = page.locator("[data-slot=page-header] header")
  const icon = page.getByTestId("project-icon")
  const title = page.locator("#project-name")
  const avatar = page
    .getByTestId("project-members")
    .locator("[data-slot=avatar]")
  await expect
    .poll(async () => Math.round((await bar.boundingBox())?.height ?? 0))
    .toBe(48)
  await expect
    .poll(async () => Math.round((await icon.boundingBox())?.width ?? 0))
    // DESIGN.md: every Tabler icon is 16px, the project's folder included.
    .toBe(16)
  await expect
    .poll(async () =>
      title.evaluate((element) => getComputedStyle(element).fontSize),
    )
    // DESIGN.md `title-lg`, the detail page title under Mira.
    .toBe("18px")
  await expect
    .poll(async () =>
      title.evaluate((element) => getComputedStyle(element).fontWeight),
    )
    .toBe("600")
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.width ?? 0))
    .toBe(24)

  await page.setViewportSize({ width: 390, height: 800 })
  await expect
    .poll(async () =>
      page
        .locator("[data-project-detail]")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)

  await page.locator("#project-lead").click()
  await expect(
    page.getByRole("dialog", { name: "Alterar líder" }),
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await waitForProjectSave(page)
})

test("milestone da issue segue o projeto e o progresso", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Core Delivery")
  const projectUrl = page.url()
  await createMilestone(page, "Alpha")

  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill("Entrega")
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const issueUrl = page.url()

  const milestone = page.getByTestId("picker-milestone")
  await expect(milestone).toBeDisabled()
  await expect(milestone).toHaveText("Sem projeto")
  await expect(milestone).toHaveAttribute(
    "title",
    "Defina um projeto para escolher um milestone",
  )

  await page.getByTestId("picker-project").click()
  await page
    .getByRole("dialog", { name: "Alterar projeto" })
    .getByRole("option", { exact: true, name: "Core Delivery" })
    .click()
  await expect(milestone).toBeEnabled()
  await expect(milestone).toContainText("Sem milestone")
  await milestone.click()
  await page
    .getByRole("dialog", { name: "Alterar milestone" })
    .getByRole("option", { name: "Alpha" })
    .click()
  await expect(milestone).toContainText("Alpha")
  // The trail lives behind the "Atividade" tab (default is comments).
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o milestone")).toBeVisible()
  await expect(page.getByText("Sem milestone → Alpha")).toBeVisible()

  await gotoHydrated(page, projectUrl)
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: "Alpha" }),
  ).toContainText("0/1")

  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-status").click()
  await page
    .getByRole("dialog", { name: "Alterar status" })
    .getByRole("option", { exact: true, name: "Concluída" })
    .click()
  await expect(page.getByTestId("picker-status")).toContainText("Concluída")
  await gotoHydrated(page, projectUrl)
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: "Alpha" }),
  ).toContainText("1/1")

  await createProject(page, "Outro")
  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-project").click()
  await page
    .getByRole("dialog", { name: "Alterar projeto" })
    .getByRole("option", { exact: true, name: "Outro" })
    .click()
  await expect(page.getByTestId("picker-milestone")).toContainText(
    "Sem milestone",
  )
  await expect(page.getByTestId("picker-milestone")).not.toContainText("Alpha")
})
