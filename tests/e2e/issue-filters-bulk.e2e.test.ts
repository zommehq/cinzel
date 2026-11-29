import { expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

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
    .fill(`filtros-${suffix}@example.com`)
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

/**
 * Creates through the composer, always starting from the list, and returns
 * the detail URL it lands on. Starting from the list keeps the spec clear of
 * the detail page's own concerns (a detail-to-detail navigation and the
 * duplicate `issue-title` id between page and composer).
 */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url()
}

function row(page: Page, key: string) {
  return page.locator(`[data-slot="issue-row"]`, {
    has: page.getByText(key, { exact: true }),
  })
}

async function selectRows(page: Page, keys: string[]) {
  for (const key of keys) {
    await checkAndConfirm(
      page.getByRole("checkbox", { name: `Selecionar ${key}`, exact: true }),
    )
  }
  await expect(page.getByTestId("selection-bar")).toContainText(
    `${keys.length} selecionadas`,
  )
}

/** Picks one option in a selection-bar action and waits for the run to end. */
async function bulkPick(page: Page, action: string, option: string | RegExp) {
  const bar = page.getByTestId("selection-bar")
  await bar.getByRole("button", { name: action, exact: true }).click()
  await page
    .getByRole("menu", { name: action })
    .getByRole("menuitem", { name: option })
    .click()
  await expect(page.getByTestId("selection-bar-status")).toContainText(
    /issues atualizadas|não puderam/,
  )
  // The menu closes on the pick, then fades out: a key pressed before it
  // unmounts lands on the closing popup.
  await expect(page.getByRole("menu", { name: action })).toHaveCount(0)
}

test("filtros vivem na URL, combinam label e responsável e sobrevivem ao reload", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Sem label nem dono")
  await createIssue(page, "Só responsável")
  await createIssue(page, "Label e responsável")

  // A label is born in the detail picker; the bulk bar spreads it later.
  await page.getByTestId("picker-labels").click()
  const labelSearch = page
    .getByRole("dialog", { name: "Alterar labels" })
    .getByRole("combobox", { name: "Buscar…" })
  await labelSearch.fill("Backend")
  // The create row only shows once the catalog has loaded and no label
  // matches, so clicking it (rather than pressing Enter) waits for both.
  await page.getByTestId("label-create").click()
  await expect(
    page.getByTestId("picker-labels").getByText("Backend"),
  ).toBeVisible()
  await page.keyboard.press("Escape")

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(row(page, "PLA-3")).toBeVisible()

  // Bulk assignee on PLA-2 and PLA-3, bulk label on PLA-1 only: the two
  // filters then agree on exactly one issue.
  await selectRows(page, ["PLA-2", "PLA-3"])
  await bulkPick(page, "Responsável", "Piloto")
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "2 issues atualizadas.",
  )
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("selection-bar")).toHaveCount(0)

  await selectRows(page, ["PLA-1"])
  await bulkPick(page, "Labels", "Backend")
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "1 issues atualizadas.",
  )
  await page.keyboard.press("Escape")
  await expect(row(page, "PLA-1").getByText("Backend")).toBeVisible()

  // `F` opens the filter menu; a label filter lands in the URL.
  await page.keyboard.press("f")
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Label" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Label" })
      .getByRole("menuitemcheckbox", { name: /Backend/ }),
  )
  await expect(page).toHaveURL(/label=/)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-3")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)

  // A second dimension combines with `AND`: label and assignee = me. The
  // next dimension's submenu replaces the open one.
  await filters.getByRole("menuitem", { name: "Responsável" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Responsável" })
      .getByRole("menuitemcheckbox", { name: /^Eu/ }),
  )
  await expect(page).toHaveURL(/assignee=me/)
  await expect(page).toHaveURL(/label=/)
  await expect(row(page, "PLA-3")).toBeVisible()
  await expect(row(page, "PLA-1")).toHaveCount(0)
  await expect(row(page, "PLA-2")).toHaveCount(0)
  await page.keyboard.press("Escape")

  // The URL alone reproduces the list.
  const filteredUrl = page.url()
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  expect(page.url()).toBe(filteredUrl)
  await expect(row(page, "PLA-3")).toBeVisible()
  await expect(row(page, "PLA-1")).toHaveCount(0)
  const chips = page.getByTestId("issue-filter-chips")
  await expect(chips).toContainText("Backend")
  await expect(chips).toContainText("Eu")

  // Chip × drops one dimension; "Limpar filtros" drops the rest.
  await chips
    .getByRole("button", { name: "Remover filtro Responsável" })
    .click()
  await expect(page).not.toHaveURL(/assignee=/)
  await expect(row(page, "PLA-1")).toBeVisible()
  await chips.getByRole("button", { name: "Limpar filtros" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, "PLA-2")).toBeVisible()

  // Display options: grouping goes to the URL and survives a reload too.
  await page.keyboard.press("Shift+V")
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("menuitemradio", { name: "Responsável", checked: false })
    .click()
  await expect(page).toHaveURL(/group=assignee/)
  await expect(
    page.locator('[data-testid="issue-group"]', {
      has: page.getByText("Não atribuído"),
    }),
  ).toContainText("PLA-1")
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page).toHaveURL(/group=assignee/)
})

test("o verbo do chip alterna é ↔ não é, a URL e o reload seguem, remover a dimensão limpa a negação (BR-PAR-051/053)", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Fica aberta")
  await createIssue(page, "Vai concluir")

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await selectRows(page, ["PLA-2"])
  await bulkPick(page, "Status", "Concluída")
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "1 issues atualizadas.",
  )
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("selection-bar")).toHaveCount(0)

  // "Status é Concluída": one issue, the chip reads "é".
  await page.keyboard.press("f")
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Status" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Status" })
      .getByRole("menuitemcheckbox", { name: /Concluída/ }),
  )
  await page.keyboard.press("Escape")
  await expect(page).toHaveURL(/status=done/)
  await expect(page).not.toHaveURL(/not=/)
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(row(page, "PLA-1")).toHaveCount(0)
  const chips = page.getByTestId("issue-filter-chips")
  const verb = chips.getByRole("button", { name: "Inverter filtro Status" })
  await expect(verb).toHaveText("é")
  await expect(verb).toHaveAttribute("aria-pressed", "false")

  // Clicking the verb flips to "não é": the done issue leaves, the URL says so.
  await verb.click()
  await expect(page).toHaveURL(/not=status/)
  await expect(page).toHaveURL(/status=done/)
  await expect(verb).toHaveText("não é")
  await expect(verb).toHaveAttribute("aria-pressed", "true")
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)

  // The URL alone reproduces the negation.
  const negatedUrl = page.url()
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  expect(page.url()).toBe(negatedUrl)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)
  await expect(
    chips.getByRole("button", { name: "Inverter filtro Status" }),
  ).toHaveText("não é")

  // Flipping back restores "é"; removing the dimension drops the verb too.
  await chips.getByRole("button", { name: "Inverter filtro Status" }).click()
  await expect(page).not.toHaveURL(/not=/)
  await expect(row(page, "PLA-2")).toBeVisible()
  await chips.getByRole("button", { name: "Inverter filtro Status" }).click()
  await expect(page).toHaveURL(/not=status/)
  await chips.getByRole("button", { name: "Remover filtro Status" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toBeVisible()
})

test("dez issues mudam de status em lote e uma falha não desfaz as outras", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const detailUrls: string[] = []
  for (let index = 1; index <= 10; index += 1) {
    detailUrls.push(await createIssue(page, `Lote ${index}`))
  }
  const failingIssueId = detailUrls[4]?.split("/").at(-1) ?? ""

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await selectRows(page, ["PLA-1"])
  await page.getByRole("button", { name: "Selecionar todas" }).click()
  await expect(page.getByTestId("selection-bar")).toContainText(
    "10 selecionadas",
  )

  // One write is failed at the network edge; the other nine must land.
  await page.route("**/_serverFn/**", async (route) => {
    const request = route.request()
    if (
      request.method() === "POST" &&
      request.postData()?.includes(failingIssueId)
    ) {
      await route.fulfill({ body: "boom", status: 500 })
      return
    }
    await route.continue()
  })
  await bulkPick(page, "Status", "Em andamento")
  const status = page.getByTestId("selection-bar-status")
  await expect(status).toContainText("1 issues não puderam ser atualizadas")
  await expect(status).toContainText("PLA-5")
  await page.unroute("**/_serverFn/**")

  const inProgress = page.locator('[data-testid="issue-group"]', {
    has: page.getByRole("button", { name: /^Em andamento/ }),
  })
  await expect(inProgress.locator('[data-slot="issue-row"]')).toHaveCount(9)
  await expect(row(page, "PLA-5")).toBeVisible()
  await expect(
    inProgress.locator('[data-slot="issue-row"]', { hasText: "PLA-5" }),
  ).toHaveCount(0)

  // Now the full batch: ten issues, ten status events.
  await expect(page.getByTestId("selection-bar")).toContainText(
    "10 selecionadas",
  )
  await bulkPick(page, "Status", "Concluída")
  await expect(status).toHaveText("10 issues atualizadas.")
  const done = page.locator('[data-testid="issue-group"]', {
    has: page.getByRole("button", { name: /^Concluída/ }),
  })
  await expect(done.locator('[data-slot="issue-row"]')).toHaveCount(10)

  // PLA-5 failed in the first batch and succeeded in the second: its trail
  // has exactly one status event, so the rejected write recorded nothing.
  // (The personal inbox never echoes the actor's own events.)
  await row(page, "PLA-5").getByRole("link").first().click()
  await expect(page).toHaveURL(/\/issues\/[^/?]+/)
  // The trail lives behind the "Atividade" tab (default is comments).
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o status")).toHaveCount(1)
})

test("cabeçalho e escopo seguem a navegação da sidebar dentro da lista", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Issue do escopo")
  await gotoHydrated(page, "/issues")
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()

  // Same route, only the search changes: heading and scope must follow.
  await page.getByRole("link", { name: "PLA · Platform" }).click()
  await expect(page).toHaveURL(/team=/)
  await expect(
    page.getByRole("heading", { name: "Platform Issues" }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)

  await page.getByRole("link", { name: "Minhas issues" }).click()
  await expect(page).toHaveURL(/\/my-issues/)
  await expect(
    page.getByRole("heading", { name: "Minhas issues" }),
  ).toBeVisible()
  await expect(page.getByTestId("my-issues-tab-assigned")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(row(page, "PLA-1")).toHaveCount(0)

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()
  await expect(row(page, "PLA-1")).toBeVisible()
})

test("o + do grupo abre o composer com a prioridade do grupo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Issue urgente")
  await gotoHydrated(page, "/issues")
  await selectRows(page, ["PLA-1"])
  await bulkPick(page, "Prioridade", "Urgente")
  await page.keyboard.press("Escape")
  // The picker fades out before it unmounts; the shortcut below is ignored
  // while a dialog is still open.
  await expect(page.getByRole("dialog")).toHaveCount(0)

  await page.keyboard.press("Shift+V")
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("menuitemradio", { name: "Prioridade", checked: false })
    .first()
    .click()
  await expect(page).toHaveURL(/group=priority/)
  await page.keyboard.press("Escape")

  const header = page.locator('[data-testid="issue-group"]', {
    has: page.getByRole("button", { name: /^Urgente/ }),
  })
  await header.hover()
  await page.getByRole("button", { name: "Criar issue em Urgente" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(
    composer.getByRole("button", { exact: true, name: "Prioridade" }),
  ).toContainText("Urgente")
  await composer.getByRole("textbox", { name: "Título" }).fill("Nasce urgente")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByTestId("picker-priority")).toHaveText("Urgente")
})

// The composer applies `status`, `assigneeUserId` and `projectId` right after
// `createIssueFn` (the command does not take them yet).
test("o + do grupo de status cria a issue nesse status", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Issue em andamento")
  await gotoHydrated(page, "/issues")
  await selectRows(page, ["PLA-1"])
  await bulkPick(page, "Status", "Em andamento")
  await page.keyboard.press("Escape")

  const header = page.locator('[data-testid="issue-group"]', {
    has: page.getByRole("button", { name: /^Em andamento/ }),
  })
  await header.hover()
  await page
    .getByRole("button", { name: "Criar issue em Em andamento" })
    .click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer
    .getByRole("textbox", { name: "Título" })
    .fill("Nasce em andamento")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
})

test("filtro por milestone, «não é» e limpar filtro mantêm o time", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Core Delivery")
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page.locator("#create-project-lead").click()
  await page.getByRole("option", { exact: true, name: "Piloto" }).click()
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await page.getByTestId("milestone-name").fill("Alpha")
  await page.getByTestId("milestone-create").click()
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: "Alpha" }),
  ).toBeVisible()

  await createIssue(page, "Com milestone")
  await page.getByTestId("picker-project").click()
  await page
    .getByRole("dialog", { name: "Alterar projeto" })
    .getByRole("option", { exact: true, name: "Core Delivery" })
    .click()
  const milestone = page.getByTestId("picker-milestone")
  await expect(milestone).toBeEnabled()
  await milestone.click()
  await page
    .getByRole("dialog", { name: "Alterar milestone" })
    .getByRole("option", { name: "Alpha" })
    .click()
  await expect(milestone).toContainText("Alpha")

  await createIssue(page, "Sem milestone")
  await gotoHydrated(page, "/issues")
  await page.getByRole("link", { name: "PLA · Platform" }).click()
  await expect(page).toHaveURL(/team=/)
  await expect(
    page.getByRole("heading", { name: "Platform Issues" }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)

  await page.keyboard.press("f")
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Milestone" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Milestone" })
      .getByRole("menuitemcheckbox", { name: /Alpha/ }),
  )
  await page.keyboard.press("Escape")
  await expect(page).toHaveURL(/milestone=/)
  await expect(page).toHaveURL(/team=/)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)

  const chips = page.getByTestId("issue-filter-chips")
  await expect(chips).toContainText("Alpha")
  const verb = chips.getByRole("button", { name: "Inverter filtro Milestone" })
  await expect(verb).toHaveText("é")
  await verb.click()
  await expect(page).toHaveURL(/not=milestone/)
  await expect(page).toHaveURL(/milestone=/)
  await expect(verb).toHaveText("não é")
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(row(page, "PLA-1")).toHaveCount(0)

  const team = new URL(page.url()).searchParams.get("team")
  if (!team) throw new Error("team scope missing")
  await page.getByRole("button", { name: "Limpar filtros" }).click()
  await expect(page).toHaveURL(new RegExp(`[?&]team=${team}(?:&|$)`))
  await expect(page).not.toHaveURL(/milestone=/)
  await expect(page).not.toHaveURL(/not=/)
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toBeVisible()
})

test("reabrir Milestone mostra um milestone criado depois da primeira carga", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await page.getByRole("link", { name: "Projetos" }).first().click()
  await expect(page).toHaveURL(/\/projects$/)
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Core Delivery")
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page.locator("#create-project-lead").click()
  await page.getByRole("option", { exact: true, name: "Piloto" }).click()
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  // Stay in the same document: a full reload would drop the module cache.
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.getByTestId("issue-filters-trigger").click()
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Milestone" }).click()
  await expect(
    page
      .getByRole("menu", { name: "Milestone" })
      .getByText("Nenhum milestone."),
  ).toBeVisible()
  await page.keyboard.press("Escape")

  await page.goBack()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await page.getByTestId("milestone-name").fill("Gamma")
  await page.getByTestId("milestone-create").click()
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: "Gamma" }),
  ).toBeVisible()

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.getByTestId("issue-filters-trigger").click()
  const again = page.getByRole("menu", { name: "Adicionar filtro" })
  await again.getByRole("menuitem", { name: "Milestone" }).click()
  await expect(
    page
      .getByRole("menu", { name: "Milestone" })
      .getByRole("menuitemcheckbox", { name: /Gamma/ }),
  ).toBeVisible()
})
