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
    .fill(`projetos-${suffix}@example.com`)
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
    .fill("Acme Projects List")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createProject(
  page: Page,
  name: string,
  lead?: string,
  description?: string,
  team?: string,
) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  if (description) {
    await page.locator("#create-project-description").fill(description)
  }
  if (team) {
    await page.locator("#create-project-team").click()
    await page
      .getByRole("dialog", { name: "Time" })
      .getByRole("option", { name: team })
      .click()
  }
  if (lead) {
    await page.locator("#create-project-lead").click()
    await page
      .getByRole("dialog", { name: "Líder" })
      .getByRole("option", { name: lead })
      .click()
  }
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
}

function projectRow(page: Page, name: string) {
  return page.locator("[data-project-row]").filter({ hasText: name })
}

test("abas por iniciativa filtram a lista; líder é avatar de 24px; linha tem 40px", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Alpha", "Piloto")
  await createProject(page, "Projeto Solto")

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa Norte")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name: "Projeto Alpha" }).click()
  await expect(page.getByTestId("initiative-project")).toContainText(
    "Projeto Alpha",
  )

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa Vazia")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)

  await gotoHydrated(page, "/projects")
  await expect(page.getByTestId("projects-tab-all")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(
    page.getByRole("tab", { name: "Iniciativa Norte" }),
  ).toBeVisible()
  await expect(page.getByRole("tab", { name: "Iniciativa Vazia" })).toHaveCount(
    0,
  )
  await expect(projectRow(page, "Projeto Alpha")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toBeVisible()

  // An initiative id that is not a tab reads as "all": the whole list stays
  // and the tablist keeps its tab stop on "Todos os projetos".
  await gotoHydrated(page, "/projects?initiative=nao-existe")
  await expect(page.getByTestId("projects-tab-all")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(page.getByTestId("projects-tab-all")).toHaveAttribute(
    "tabindex",
    "0",
  )
  await expect(projectRow(page, "Projeto Alpha")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toBeVisible()
  await gotoHydrated(page, "/projects")

  // A team id that is not in the shell reads as no filter: every row stays
  // and the team chip is absent.
  await gotoHydrated(page, "/projects?team=nao-existe")
  await expect(page.getByTestId("projects-tab-all")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(projectRow(page, "Projeto Alpha")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toBeVisible()
  await expect(page.getByTestId("projects-team-filter")).toHaveCount(0)
  // Active navigation is the gray `sidebar-accent` fill (BR-VIS-009): the
  // shadcn sidebar paints it from `data-active`, so the check is on the
  // resolved token color, not on a class name. The sidebar nav rows are the
  // preset's `default` menu button (32px, `h-8`, `nav-item-active`); the tab
  // trigger is the preset's (`py-0.5` + 16px `text-xs` line + 1px borders =
  // 22px) inside the page header's wrapping tabs row (list `min-h-8`).
  const sidebarAccent = await page.evaluate(() => {
    const probe = document.createElement("i")
    probe.style.color = "var(--sidebar-accent)"
    document.body.appendChild(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  })
  const activeNav = page
    .getByTestId("sidebar-workspace")
    .getByRole("link", { name: "Projetos" })
  await expect(activeNav).toHaveAttribute("aria-current", "page")
  await expect(activeNav).toHaveCSS("background-color", sidebarAccent)
  await expect(page.getByTestId("sidebar-team-projects")).not.toHaveCSS(
    "background-color",
    sidebarAccent,
  )
  await expect
    .poll(async () => Math.round((await activeNav.boundingBox())?.height ?? 0))
    .toBe(32)
  await expect
    .poll(async () =>
      Math.round(
        (await page.getByTestId("projects-tab-all").boundingBox())?.height ?? 0,
      ),
    )
    .toBe(22)
  await gotoHydrated(page, "/projects")

  await page.getByRole("tab", { name: "Iniciativa Norte" }).click()
  await expect(page).toHaveURL(/initiative=/)
  await expect(projectRow(page, "Projeto Alpha")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toHaveCount(0)

  await page.getByRole("tab", { name: "Todos os projetos" }).click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(projectRow(page, "Projeto Solto")).toBeVisible()

  const alpha = projectRow(page, "Projeto Alpha")
  const avatar = alpha.locator("[data-slot=avatar]")
  await expect(alpha.locator("span[title='Piloto']")).toBeVisible()
  await expect(avatar).toHaveAttribute("data-size", "sm")
  await expect(
    projectRow(page, "Projeto Solto").locator("[data-slot=avatar]"),
  ).toHaveCount(0)

  await page.setViewportSize({ height: 800, width: 1280 })
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.width ?? 0))
    .toBe(24)
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.height ?? 0))
    .toBe(24)
  await expect
    .poll(async () => Math.round((await alpha.boundingBox())?.height ?? 0))
    .toBe(40)
  await expect(alpha.getByText("Sem atualização")).toBeVisible()

  await page.setViewportSize({ height: 800, width: 390 })
  await expect
    .poll(async () => Math.round((await alpha.boundingBox())?.height ?? 0))
    .toBe(40)
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.width ?? 0))
    .toBe(24)
  await expect(alpha.getByText("Sem atualização")).toBeHidden()
  await expect
    .poll(async () =>
      page
        .getByTestId("projects-index")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true)
})

test("descrição da lista é texto puro", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createProject(
    page,
    "QA Markdown",
    undefined,
    "# QA Alpha\n\nmarco `inline` [docs](https://example.com/docs)",
  )
  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects$/)
  await page.setViewportSize({ height: 800, width: 1280 })
  const row = projectRow(page, "QA Markdown")
  await expect(row).toContainText("QA Alpha")
  await expect(row).toContainText("marco inline docs")
  await expect(row).not.toContainText("#")
  await expect(row).not.toContainText("`")
  await expect(row).not.toContainText("https://")
})

test("líder definido no detalhe volta como avatar de 24px na lista", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "QA Beta")
  await expect(page.getByTestId("project-lead-chip")).toContainText("Sem líder")
  await page.getByTestId("project-lead").click()
  await page
    .getByRole("dialog", { name: "Alterar líder" })
    .getByRole("option", { name: "Piloto" })
    .click()
  await expect(page.getByTestId("project-lead-chip")).toContainText("Piloto")

  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects$/)
  await page.setViewportSize({ height: 800, width: 1280 })
  const row = projectRow(page, "QA Beta")
  const avatar = row.locator("[data-slot=avatar]")
  await expect(row.locator("span[title='Piloto']")).toBeVisible()
  await expect(avatar).toHaveAttribute("data-size", "sm")
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.width ?? 0))
    .toBe(24)
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.height ?? 0))
    .toBe(24)
})

test("a lista mostra a barra de prioridade do projeto", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Prioridade")
  await page.locator("#project-priority").click()
  await page.getByRole("option", { exact: true, name: "Alta" }).click()
  await expect(page.locator("#project-priority")).toHaveText("Alta")

  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects$/)
  const bar = projectRow(page, "Projeto Prioridade").getByTestId(
    "project-priority",
  )
  await expect(bar).toBeVisible()
  await expect(bar).toHaveAttribute("data-priority", "high")

  await page.setViewportSize({ height: 800, width: 390 })
  await expect(bar).toBeVisible()
  await expect
    .poll(async () =>
      page
        .getByTestId("projects-index")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
})

test("sparkline na linha; ?team= filtra e o chip sai sem perder a aba", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(
    page,
    "Projeto Time",
    undefined,
    undefined,
    "PLA · Platform",
  )
  await createProject(page, "Projeto Solto")

  await page.setViewportSize({ height: 800, width: 1280 })
  await gotoHydrated(page, "/projects")
  for (const name of ["Projeto Time", "Projeto Solto"]) {
    const spark = projectRow(page, name).getByTestId("progress-sparkline")
    await expect(spark).toBeVisible()
    await expect(spark.locator("svg")).toHaveAttribute("aria-hidden", "true")
    await expect(spark).toContainText("0/0")
  }

  await page.getByRole("link", { name: "Iniciativas" }).first().click()
  await expect(page).toHaveURL(/\/initiatives$/)
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa Norte")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name: "Projeto Time" }).click()
  await expect(page.getByTestId("initiative-project")).toContainText(
    "Projeto Time",
  )

  await gotoHydrated(page, "/projects")
  await page.getByTestId("sidebar-team-projects").click()
  await expect(page).toHaveURL(/\/projects\?team=[0-9a-f-]+$/)
  await expect(projectRow(page, "Projeto Time")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toHaveCount(0)

  const chip = page.getByTestId("projects-team-filter")
  await expect(chip).toContainText("Time")
  await expect(chip).toContainText("é")
  await expect(chip).toContainText("Platform")

  await page.getByRole("tab", { name: "Iniciativa Norte" }).click()
  await expect(page).toHaveURL(/team=/)
  await expect(page).toHaveURL(/initiative=/)
  await expect(projectRow(page, "Projeto Time")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toHaveCount(0)
  await expect(chip).toBeVisible()

  await page.getByRole("tab", { name: "Todos os projetos" }).click()
  await expect(page).toHaveURL(/team=/)
  await expect(page).not.toHaveURL(/initiative=/)
  await expect(projectRow(page, "Projeto Solto")).toHaveCount(0)
  await expect(projectRow(page, "Projeto Time")).toBeVisible()

  await chip.getByRole("button", { name: "Remover filtro de time" }).click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(chip).toHaveCount(0)
  await expect(projectRow(page, "Projeto Time")).toBeVisible()
  await expect(projectRow(page, "Projeto Solto")).toBeVisible()

  await page.getByTestId("sidebar-team-projects").click()
  await expect(chip).toBeVisible()
  await page.setViewportSize({ height: 800, width: 390 })
  await expect
    .poll(async () =>
      page
        .getByTestId("projects-index")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true)
})

test("a coluna data-alvo usa a data curta do ano corrente", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Data")
  await page.setViewportSize({ height: 800, width: 1280 })
  const year = new Date().getFullYear()
  await page.locator("#project-target-date").click()
  const dialog = page.getByRole("dialog", { name: "Alterar data-alvo" })
  await dialog.getByTestId("project-target-date-input").fill(`${year}-10-15`)
  await dialog.getByRole("button", { name: "Aplicar" }).click()
  await expect(page.locator("[data-project-detail]")).toHaveAttribute(
    "data-saving",
    "false",
  )

  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects$/)
  const row = projectRow(page, "Projeto Data")
  await expect(row).toBeVisible()
  await expect(row).toContainText("15 de out.")
  await expect(row).not.toContainText(`${year}-10-15`)
  await expect(row).not.toContainText(String(year))
})

test("projetos concluídos e cancelados ficam ocultos até o usuário pedir", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Ativo")
  await createProject(page, "Projeto Encerrado")
  await page.locator("#project-status").click()
  await page.getByRole("option", { name: "Concluído" }).click()
  await expect(page.locator("[data-project-detail]")).toHaveAttribute(
    "data-saving",
    "false",
  )

  await gotoHydrated(page, "/projects")
  await expect(projectRow(page, "Projeto Ativo")).toBeVisible()
  await expect(projectRow(page, "Projeto Encerrado")).toHaveCount(0)
  const toggle = page.getByTestId("projects-archived-toggle")
  await expect(toggle).toHaveText("Mostrar arquivados (1)")

  await toggle.click()
  await expect(page).toHaveURL(/[?&]archived=true/)
  await expect(projectRow(page, "Projeto Encerrado")).toBeVisible()
  await expect(projectRow(page, "Projeto Ativo")).toBeVisible()

  await toggle.click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(projectRow(page, "Projeto Encerrado")).toHaveCount(0)
})
