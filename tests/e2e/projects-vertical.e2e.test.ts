import { expect, type Page, test } from "@playwright/test"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

/** The linked-issue list lives on the Issues tab. */
async function openIssuesTab(page: Page) {
  await page.getByTestId("project-tab-issues").click()
}

/** Links an issue from the project's picker: open, pick the row by its title. */
async function linkIssue(page: Page, text: string) {
  await openIssuesTab(page)
  await page.locator("#link-issue-select").click()
  await page.getByRole("option", { name: text }).click()
}

/** Matches the `/_serverFn/<id>` call of one server function by its name. */
function isServerFnCall(name: string) {
  return (url: URL) => {
    if (!url.pathname.startsWith("/_serverFn/")) return false
    const id = url.pathname.split("/")[2] ?? ""
    return Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64")
      .toString("utf8")
      .includes(name)
  }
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
    .fill("Acme Projects Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createIssue(
  page: Page,
  input: { description?: string; priority?: string; title: string },
) {
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(input.title)
  if (input.description) {
    await page
      .getByRole("textbox", { name: "Descrição" })
      .fill(input.description)
  }
  if (input.priority) {
    const composer = page.getByRole("dialog", { name: "Nova issue" })
    await composer
      .getByRole("button", { exact: true, name: "Prioridade" })
      .click()
    // The picker's list is portaled to <body>, outside the dialog.
    await page
      .getByRole("option", { exact: true, name: input.priority })
      .click()
  }
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

test("navega para projetos pelo sidebar e menu de comando", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // Sidebar navigation. The team subtree also links to projects, so the
  // workspace item is the one this flow means.
  await page
    .getByTestId("sidebar-workspace")
    .getByRole("link", { name: "Projetos" })
    .click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible()

  // Navigate away and return via command menu
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  await page.keyboard.press("Meta+k")
  const commandInput = page.getByPlaceholder("Buscar ou executar um comando…")
  await expect(commandInput).toBeVisible()
  await commandInput.fill("projetos")
  await page.getByRole("option", { name: "Ir para projetos" }).click()
  await expect(page).toHaveURL(/\/projects$/)
})

test("cria projeto e visualiza na listagem e detalhe", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")

  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Mobile App Redesign")
  // Enter in the lead search must not submit the create form.
  await page.locator("#create-project-lead").click()
  const leadSearch = page
    .getByRole("dialog", { name: "Líder" })
    .getByRole("combobox", { name: "Buscar…" })
  await leadSearch.fill("ninguém")
  await leadSearch.press("Enter")
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.locator("#create-project-name")).toHaveValue(
    "Mobile App Redesign",
  )
  await page.keyboard.press("Escape")
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page
    .locator("#create-project-description")
    .fill("Redesigning mobile client experience")

  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  const detailUrl = page.url()
  const projectsCrumb = page
    .locator("[data-slot=page-header-crumbs]")
    .getByRole("link", { name: "Projetos" })
  await expect(projectsCrumb).toBeVisible()
  await projectsCrumb.click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible()
  await gotoHydrated(page, detailUrl)

  await expect(page.locator("#project-name")).toHaveValue("Mobile App Redesign")
  // The description is a Tiptap editor: assert its rendered text on the
  // wrapper (static view before the async mount, contenteditable after).
  await expect(page.getByTestId("project-description")).toContainText(
    "Redesigning mobile client experience",
  )

  await gotoHydrated(page, "/projects")
  await expect(page.getByText("Mobile App Redesign")).toBeVisible()
  await expect(page.getByText("Em andamento")).toBeVisible()
  // Health is derived from updates, so a fresh project shows none.
  await expect(page.locator("[data-health-state='none']")).toBeVisible()
  await expect(page.getByText("Sem atualização")).toBeVisible()
})

test("edita projeto com persistência de campos no reload", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")

  // Create project
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Web Client Overhaul")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  // Edit name and blur
  await page.locator("#project-name").fill("Web Client Overhaul v2")
  await page.locator("#project-name").blur()
  await waitForProjectSave(page)

  // Edit description and save: the description is a Tiptap editor — click
  // the mounted host and type through the keyboard.
  const description = page.getByTestId("project-description")
  const editor = description.locator("[contenteditable=true]")
  await editor.waitFor({ state: "visible", timeout: 15_000 })
  await editor.click()
  await page.keyboard.type("Updated roadmap for Q4")
  await page.getByRole("button", { name: "Salvar" }).click()
  await waitForProjectSave(page)

  // Edit status; health has no direct editor anymore (it comes from updates).
  await page.locator("#project-status").click()
  await page.getByRole("option", { name: "Pausado" }).click()
  await waitForProjectSave(page)
  await expect(page.locator("#project-health")).toHaveCount(0)

  // Reload and verify persistence
  await gotoHydrated(page, page.url())

  await expect(page.locator("#project-name")).toHaveValue(
    "Web Client Overhaul v2",
  )
  await expect(page.getByTestId("project-description")).toContainText(
    "Updated roadmap for Q4",
  )
  await expect(page.locator("#project-status")).toHaveText("Pausado")

  // A failed lead write is the lead picker's error only: its panel keeps the
  // message, the status panel and the alert under the properties stay clean.
  const updateProject = isServerFnCall("updateProjectFn")
  await page.route(updateProject, (route) =>
    route.request().postData()?.includes("leadUserId")
      ? route.abort("failed")
      : route.continue(),
  )
  await page.locator("#project-lead").click()
  const leadPanel = page.getByRole("dialog", { name: "Alterar líder" })
  await leadPanel.getByRole("option", { name: "Piloto" }).click()
  await expect(leadPanel.getByRole("alert")).toBeVisible()
  await expect(page.locator("#project-lead")).toHaveText("Sem líder")
  await page.keyboard.press("Escape")
  await expect(leadPanel).toHaveCount(0)
  await expect(page.getByRole("alert")).toHaveCount(0)

  await page.locator("#project-status").click()
  const statusPanel = page.getByRole("dialog", { name: "Alterar status" })
  await expect(
    statusPanel.getByRole("option", { name: "Pausado" }),
  ).toBeVisible()
  await expect(statusPanel.getByRole("alert")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.unroute(updateProject)

  // Reopening the lead picker starts clean and the write goes through now.
  await page.locator("#project-lead").click()
  await expect(leadPanel.getByRole("alert")).toHaveCount(0)
  await leadPanel.getByRole("option", { name: "Piloto" }).click()
  await waitForProjectSave(page)
  await expect(page.locator("#project-lead")).toHaveText("Piloto")
})

test("vincula e desvincula issues pelo projeto e pelo detalhe da issue", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // Create issue
  await createIssue(page, {
    description: "Build auth flow",
    priority: "Alta",
    title: "Implement Auth Screen",
  })
  const issueUrl = page.url()

  // Create project
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Core Delivery")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  // Link issue from project detail
  await linkIssue(page, "Implement Auth Screen")

  await expect(page.getByText("Implement Auth Screen")).toBeVisible()

  // Navigate to issue detail
  await page.getByRole("link", { name: /Implement Auth Screen/ }).click()
  await expect(page).toHaveURL(issueUrl)

  // Verify project badge and project picker in issue detail
  await expect(page.getByRole("link", { name: "Core Delivery" })).toBeVisible()
  await expect(page.getByTestId("picker-project")).toHaveText("Core Delivery")
  // The activity feed on the issue detail lives behind the "Atividade" tab.
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o projeto")).toHaveCount(1)

  // Unassign project from issue detail
  await page.getByTestId("picker-project").click()
  await page.getByRole("option", { name: "Sem projeto" }).click()
  await expect(
    page.getByRole("link", { name: "Core Delivery" }),
  ).not.toBeVisible()
  await expect(page.getByText("alterou o projeto")).toHaveCount(2)

  // Navigate back to project detail
  await gotoHydrated(page, "/projects")
  await page.getByRole("link", { name: "Core Delivery" }).click()
  await openIssuesTab(page)
  await expect(
    page.getByText("Nenhuma issue vinculada a este projeto."),
  ).toBeVisible()

  // Link again from project detail
  await linkIssue(page, "Implement Auth Screen")
  await expect(page.getByText("Implement Auth Screen")).toBeVisible()

  // Unlink from project detail button
  await page.getByRole("button", { name: "Desvincular" }).click()
  await expect(
    page.getByText("Nenhuma issue vinculada a este projeto."),
  ).toBeVisible()
})

test("a descrição do projeto renderiza o heading após salvar e após reload", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Docs do projeto")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  // The description is a Tiptap editor: slash menu for the heading, keyboard
  // for the body.
  const description = page.getByTestId("project-description")
  const editor = description.locator("[contenteditable=true]")
  await editor.waitFor({ state: "visible", timeout: 15_000 })
  await editor.click()
  await page.keyboard.type("/tit")
  const slash = page.locator('[data-slot="rich-editor-slash"]')
  await expect(slash).toBeVisible()
  await page.keyboard.press("Enter")
  await expect(slash).toBeHidden()
  await page.keyboard.type("Marco")
  await page.keyboard.press("Enter")
  await page.keyboard.type("Texto do projeto")
  await page.getByRole("button", { name: "Salvar" }).click()
  await waitForProjectSave(page)

  await expect(
    description.getByRole("heading", { exact: true, name: "Marco" }),
  ).toBeVisible()

  await gotoHydrated(page, page.url())
  await expect(
    page
      .getByTestId("project-description")
      .getByRole("heading", { exact: true, name: "Marco" }),
  ).toBeVisible()
})

test("abrir o detalhe do projeto por clique não avisa leitura solta", async ({
  page,
}) => {
  // React's equivalent of a loose reactive read is a console error or
  // warning (hydration mismatch, bad prop, key warning) while the detail
  // opens from a list click.
  const diagnostics: string[] = []
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return
    const path = new URL(page.url()).pathname
    // The public path carries the workspace slug first.
    if (!/^\/[^/]+\/projects\/[^/]+$/.test(path)) return
    diagnostics.push(message.text())
  })

  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Projeto Clique")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  await page
    .getByTestId("sidebar-workspace")
    .getByRole("link", { name: "Projetos" })
    .click()
  await expect(page).toHaveURL(/\/projects$/)
  const beforeClick = diagnostics.length
  await page
    .locator("[data-project-row]")
    .getByRole("link", { name: "Projeto Clique" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await expect(page.locator("#project-name")).toHaveValue("Projeto Clique")
  // Let the detail settle (effects, preloads) before reading the console.
  await page.waitForTimeout(500)
  expect(diagnostics.slice(beforeClick)).toEqual([])
})

test("edita prioridade e data de início; início depois do alvo mostra o erro", async ({
  page,
}) => {
  const dateFormDiagnostics: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    if (text.includes("STRICT_READ_UNTRACKED") && text.includes("<DateForm>")) {
      dateFormDiagnostics.push(text)
    }
  })

  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")

  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Janela do projeto")
  await page.locator("#create-project-priority").click()
  await page.getByRole("option", { exact: true, name: "Alta" }).click()
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await expect(page.locator("#project-priority")).toHaveText("Alta")
  await expect(page.getByTestId("project-priority-chip")).toContainText("Alta")

  await page.locator("#project-target-date").click()
  await expect.poll(() => dateFormDiagnostics.join("\n")).toBe("")
  const targetDialog = page.getByRole("dialog", { name: "Alterar data-alvo" })
  await targetDialog.getByTestId("project-target-date-input").fill("2026-06-01")
  await targetDialog.getByRole("button", { name: "Aplicar" }).click()
  await waitForProjectSave(page)

  await page.locator("#project-start-date").click()
  await expect.poll(() => dateFormDiagnostics.join("\n")).toBe("")
  const startDialog = page.getByRole("dialog", {
    name: "Alterar data de início",
  })
  await startDialog.getByTestId("project-start-date-input").fill("2026-07-01")
  await startDialog.getByRole("button", { name: "Aplicar" }).click()
  await expect(startDialog.getByRole("alert")).toHaveText(
    "A data de início não pode ser depois da data-alvo",
  )
  await expect(startDialog).toBeVisible()

  await startDialog.getByTestId("project-start-date-input").fill("2026-05-01")
  await startDialog.getByRole("button", { name: "Aplicar" }).click()
  await waitForProjectSave(page)
  await expect(startDialog).toHaveCount(0)
  await expect(page.getByTestId("project-date-chip")).toContainText("→")

  await gotoHydrated(page, page.url())
  await expect(page.locator("#project-priority")).toHaveText("Alta")
  await expect(page.getByTestId("project-priority-chip")).toContainText("Alta")
  await expect(page.getByTestId("project-date-chip")).toContainText("→")
  await page.locator("#project-start-date").click()
  await expect(page.getByTestId("project-start-date-input")).toHaveValue(
    "2026-05-01",
  )
  await page.keyboard.press("Escape")
  await page.locator("#project-target-date").click()
  await expect(page.getByTestId("project-target-date-input")).toHaveValue(
    "2026-06-01",
  )

  await page.setViewportSize({ height: 800, width: 390 })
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

test("a aba atividade mostra o update e a mudança de status da issue", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Feed de atividade")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  const projectUrl = page.url()

  await createIssue(page, { title: "Mudar status" })
  const issueUrl = page.url()

  await gotoHydrated(page, projectUrl)
  await linkIssue(page, "Mudar status")
  await expect(page.getByRole("link", { name: /Mudar status/ })).toBeVisible()

  await gotoHydrated(page, issueUrl)
  const status = page.getByTestId("picker-status")
  await status.click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await expect(status).toContainText("Em andamento")

  await gotoHydrated(page, projectUrl)
  await page.locator("#post-update-button").click()
  await page.locator("#project-update-health").click()
  await page.getByRole("option", { exact: true, name: "No caminho" }).click()
  await page
    .locator("#project-update-body")
    .fill("Update visível na atividade.")
  await page.locator("#project-update-submit").click()
  await expect(page.locator("[data-project-update-composer]")).toHaveCount(0)

  await page.getByTestId("project-tab-activity").click()
  const feed = page.getByTestId("project-activity")
  await expect(feed.getByText("publicou um update do projeto")).toBeVisible()
  const statusRow = feed
    .getByTestId("project-activity-row")
    .filter({ hasText: "alterou o status" })
  await expect(statusRow).toBeVisible()
  await expect(statusRow.getByRole("link")).toContainText("Mudar status")
  await expect(feed.getByRole("img", { name: "Piloto" }).first()).toBeVisible()
  const actor = statusRow.getByText("Piloto", { exact: true })
  await expect(actor).toBeVisible()
  await expect
    .poll(() => actor.evaluate((element) => getComputedStyle(element).maxWidth))
    .toBe("none")
  await expect(feed.getByTestId("project-activity-day")).toContainText("Hoje")
  await expect(feed.getByTestId("project-activity-time").first()).toBeVisible()
  await expect(feed.getByTestId("project-activity-empty")).toHaveCount(0)

  await page.setViewportSize({ height: 844, width: 390 })
  const fits = await page.evaluate(() => {
    const main = document.querySelector("main")
    return main !== null && main.scrollWidth <= main.clientWidth
  })
  expect(fits, "390px").toBe(true)
})
