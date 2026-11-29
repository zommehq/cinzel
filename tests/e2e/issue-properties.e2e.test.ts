import { mkdirSync, writeFileSync } from "node:fs"
import {
  expect,
  type Locator,
  type Page,
  type Request,
  test,
} from "@playwright/test"
import { checkAndConfirm, labelCheckbox, labelOption } from "./helpers/controls"
import { chooseOption } from "./helpers/select"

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
    .fill("Acme Properties Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Scoped to the dialog: on a detail page "Título" would also match the issue title. */
function composerDialog(page: Page) {
  return page.getByRole("dialog", { name: "Nova issue" })
}

async function openComposer(page: Page, title: string) {
  await page.getByRole("button", { name: "Nova issue" }).click()
  await composerDialog(page)
    .getByRole("textbox", { name: "Título", exact: true })
    .fill(title)
}

async function submitComposer(page: Page) {
  await composerDialog(page)
    .getByRole("button", { name: "Criar", exact: true })
    .click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

async function createIssue(page: Page, title: string) {
  await openComposer(page, title)
  await submitComposer(page)
}

async function createLabelInSettings(page: Page, name: string, color: string) {
  await gotoHydrated(page, "/settings/labels")
  const panel = page.getByTestId("labels-settings")
  await panel.getByRole("textbox", { name: "Nome da label" }).fill(name)
  await chooseOption(panel.getByRole("combobox", { name: "Cor" }), color)
  await panel.getByRole("button", { name: "Criar label" }).click()
  await expect(panel.getByRole("status")).toHaveText("Label criada.")
  await expect(
    panel.getByTestId("label-row").filter({ hasText: name }),
  ).toBeVisible()
}

/**
 * Activity rows read "<actor> <verb>"; the verb alone is what the trail
 * proves. The trail lives behind the "Atividade" tab (the page defaults
 * to comments), so the tab is opened first — clicking the already-active
 * tab again is a no-op.
 */
async function activity(page: Page, verb: string) {
  await page.getByTestId("issue-tab-activity").click()
  return page.getByText(verb, { exact: false }).first()
}

test("edita cada propriedade inline no detalhe com trilha de atividade", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createLabelInSettings(page, "Backend", "Azul")

  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue com propriedades")

  // Status.
  await page.getByTestId("picker-status").click()
  await page.getByRole("option", { name: "Em andamento" }).click()
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  await expect(await activity(page, "alterou o status")).toBeVisible()

  // Priority.
  await page.getByTestId("picker-priority").click()
  await page.getByRole("option", { name: "Alta" }).click()
  await expect(page.getByTestId("picker-priority")).toHaveText("Alta")
  await expect(await activity(page, "alterou a prioridade")).toBeVisible()

  // Assignee.
  await page.getByTestId("picker-assignee").click()
  await page.getByRole("option", { name: "Piloto" }).click()
  await expect(page.getByTestId("picker-assignee")).toHaveText("Piloto")
  await expect(await activity(page, "alterou o responsável")).toBeVisible()

  // Labels: the one created in Settings is offered; a new one is created inline.
  await page.getByTestId("picker-labels").click()
  await checkAndConfirm(labelCheckbox(page, "Backend"))
  await expect(await activity(page, "alterou as labels")).toBeVisible()
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Backend"])
  // Multi-select keeps the panel open; Escape closes it and returns focus.
  await page.keyboard.press("Escape")
  await expect(
    page.getByRole("dialog", { name: "Alterar labels" }),
  ).toHaveCount(0)
  await page.getByTestId("picker-labels").click()
  await page.getByRole("combobox", { name: "Buscar…" }).fill("Frontend")
  await page.getByTestId("label-create").click()
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Backend", "Frontend"])
  await page.keyboard.press("Escape")

  // Due date. The row's short format drops the year only for the current
  // year, so the date is built from today's year. Opening the picker must
  // not read `DateForm` props outside a tracking scope.
  const year = String(new Date().getFullYear())
  const dateFormDiagnostics: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    if (text.includes("STRICT_READ_UNTRACKED") && text.includes("<DateForm>")) {
      dateFormDiagnostics.push(text)
    }
  })
  await page.getByTestId("picker-due-date").click()
  await expect(page.getByTestId("due-date-input")).toBeVisible()
  await expect.poll(() => dateFormDiagnostics.join("\n")).toBe("")
  await page.getByTestId("due-date-input").fill(`${year}-12-31`)
  await page
    .getByRole("dialog", { name: "Alterar prazo", exact: true })
    .getByRole("button", { name: "Aplicar", exact: true })
    .click()
  await expect(page.getByTestId("picker-due-date")).toContainText(year)
  await expect(await activity(page, "alterou o prazo")).toBeVisible()

  // Estimate.
  await page.getByTestId("picker-estimate").click()
  await page.getByTestId("estimate-input").fill("5")
  await page
    .getByRole("dialog", { name: "Alterar estimativa", exact: true })
    .getByRole("button", { name: "Aplicar", exact: true })
    .click()
  await expect(page.getByTestId("picker-estimate")).toHaveText("5")
  await expect(await activity(page, "alterou a estimativa")).toBeVisible()

  // Everything survives a reload, so the writes really landed.
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  await expect(page.getByTestId("picker-priority")).toHaveText("Alta")
  await expect(page.getByTestId("picker-assignee")).toHaveText("Piloto")
  await expect(page.getByTestId("picker-estimate")).toHaveText("5")
  await expect(page.getByTestId("picker-due-date")).toContainText(year)
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Backend", "Frontend"])

  await page.setViewportSize({ height: 800, width: 1280 })
  await gotoHydrated(page, "/issues")
  const row = page.locator("[data-slot=issue-row]", {
    hasText: "Issue com propriedades",
  })
  await expect(row).toBeVisible()
  const due = row.locator("[data-slot=issue-due]")
  await expect(due).toBeVisible()
  const dueText = (await due.innerText()).replace(/\s+/g, " ").trim()
  expect(dueText).toContain("31")
  expect(dueText.toLowerCase()).toContain("dez")
  expect(dueText).not.toContain(year)
  expect(dueText).not.toContain("…")
  await expect
    .poll(async () =>
      due.evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  const hit = row.locator("[data-slot=issue-select]")
  await expect
    .poll(async () => Math.round((await hit.boundingBox())?.width ?? 0))
    .toBe(32)
  await expect
    .poll(async () => Math.round((await hit.boundingBox())?.height ?? 0))
    .toBe(32)
  // The Base UI checkbox is a `role="checkbox"` span (its input is hidden).
  const glyph = hit.locator('[data-slot="checkbox"]')
  await expect
    .poll(async () => Math.round((await glyph.boundingBox())?.width ?? 0))
    .toBe(16)
  await expect
    .poll(async () => Math.round((await glyph.boundingBox())?.height ?? 0))
    .toBe(16)
  const title = row.getByRole("link", { name: "Issue com propriedades" })
  await expect(title.locator("span").last()).toHaveClass(/truncate/)
})

test("cria sub-issue a partir da pai e a relação bloqueia aparece nos dois lados", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Issue pai")
  const parentUrl = page.url()

  // Sub-issue created from the parent, already linked to it.
  await page.getByTestId("sub-issue-title").fill("Sub-issue A")
  await page.getByRole("button", { name: "Criar sub-issue" }).click()
  const subRow = page.getByTestId("sub-issue-row").filter({
    hasText: "Sub-issue A",
  })
  await expect(subRow).toBeVisible()
  await expect(page.getByTestId("sub-issues-progress")).toHaveText("0/1")

  // The sub-issue shows its parent as breadcrumb and in the picker.
  await subRow.getByRole("link", { name: "Sub-issue A" }).click()
  await expect(page).not.toHaveURL(parentUrl)
  await expect(page.getByTestId("parent-breadcrumb")).toHaveText("PLA-1")
  await expect(page.getByTestId("picker-parent")).toContainText("PLA-1")

  // PLA-2 blocks PLA-1.
  await page.getByTestId("relation-add").click()
  await page.getByTestId("relation-type").click()
  await page.getByRole("option", { exact: true, name: "Bloqueia" }).click()
  await page.getByRole("combobox", { name: "Buscar issue…" }).fill("PLA-1")
  await page.getByRole("option", { name: /PLA-1/ }).click()
  const outgoing = page.getByTestId("relation-row")
  await expect(outgoing).toHaveCount(1)
  await expect(outgoing).toHaveAttribute("data-type", "blocks")
  await expect(outgoing).toHaveAttribute("data-direction", "outgoing")
  await expect(outgoing).toContainText("Bloqueia")
  await expect(outgoing).toContainText("PLA-1")
  await expect(await activity(page, "adicionou uma relação")).toBeVisible()

  // Seen from PLA-1 it reads "blocked by PLA-2".
  await page.getByTestId("parent-breadcrumb").click()
  await expect(page).toHaveURL(parentUrl)
  const incoming = page.getByTestId("relation-row")
  await expect(incoming).toHaveCount(1)
  await expect(incoming).toHaveAttribute("data-direction", "incoming")
  await expect(incoming).toContainText("Bloqueada por")
  await expect(incoming).toContainText("PLA-2")

  // Removing it from either side clears both.
  await page.getByRole("button", { name: "Remover relação" }).click()
  await expect(page.getByTestId("relation-row")).toHaveCount(0)
  await expect(page.getByText("Sem relações.")).toBeVisible()
})

test("composer cria com labels, prazo e estimativa a partir de outro detalhe", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createLabelInSettings(page, "QA", "Verde")

  // Detail → composer → detail: the second detail must render and its
  // pickers must still open (a regression seen while the pickers were WIP).
  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue de partida")
  const firstUrl = page.url()
  await openComposer(page, "Issue completa do composer")
  const composer = composerDialog(page)
  await composer.getByRole("button", { exact: true, name: "Prazo" }).click()
  // The date form is a popover portaled to <body>, outside the dialog.
  await page
    .getByRole("textbox", { exact: true, name: "Prazo" })
    .fill("2026-11-30")
  await page.getByRole("button", { exact: true, name: "Aplicar" }).click()
  await composer.getByLabel("Estimativa").fill("8")
  await composer.getByTestId("composer-labels").click()
  await checkAndConfirm(labelCheckbox(page, "QA"))
  await page.keyboard.press("Escape")
  await submitComposer(page)
  await expect(page).not.toHaveURL(firstUrl)

  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Issue completa do composer")
  await expect(page.getByTestId("picker-estimate")).toHaveText("8")
  await expect(page.getByTestId("picker-due-date")).toContainText("2026")
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["QA"])
  await page.getByTestId("picker-labels").click()
  await expect(labelCheckbox(page, "QA")).toBeChecked()
  await page.keyboard.press("Escape")
})

test("o + de um grupo pré-preenche o composer com prioridade e label", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createLabelInSettings(page, "Infra", "Roxo")
  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue urgente com label")
  await page.getByTestId("picker-priority").click()
  await page.getByRole("option", { name: "Urgente" }).click()
  await expect(page.getByTestId("picker-priority")).toHaveText("Urgente")
  await page.getByTestId("picker-labels").click()
  await checkAndConfirm(labelCheckbox(page, "Infra"))
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Infra"])
  await page.keyboard.press("Escape")

  // Grouped by priority: the group's + opens the composer with "Urgente".
  await gotoHydrated(page, "/issues?group=priority")
  await page
    .getByRole("button", { name: "Criar issue em Urgente" })
    .click({ force: true })
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(
    composer.getByRole("button", { exact: true, name: "Prioridade" }),
  ).toContainText("Urgente")
  await page.keyboard.press("Escape")

  // Grouped by label: the group's + opens the composer with the label chip.
  await gotoHydrated(page, "/issues?group=label")
  await page
    .getByRole("button", { name: "Criar issue em Infra" })
    .click({ force: true })
  await expect(
    composer.getByTestId("composer-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Infra"])
  await composer
    .getByRole("textbox", { name: "Título" })
    .fill("Nascida no grupo")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Infra"])
})

async function clickGroupPlus(page: Page, group: string) {
  const header = page.locator('[data-testid="issue-group"]', {
    has: page.getByRole("button", { name: new RegExp(`^${group}`) }),
  })
  await header.first().hover()
  await page.getByRole("button", { name: `Criar issue em ${group}` }).click()
}

test("o + de grupos de status, responsável e projeto grava os defaults ocultos", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Projeto Alpha")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  // Seed one issue in the target groups so the list shows them.
  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue semente")
  await page.getByTestId("picker-status").click()
  await page.getByRole("option", { name: "Em andamento" }).click()
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  await page.getByTestId("picker-assignee").click()
  await page.getByRole("option", { name: "Piloto" }).click()
  await expect(page.getByTestId("picker-assignee")).toHaveText("Piloto")
  await page.getByTestId("picker-project").click()
  await page.getByRole("option", { name: "Projeto Alpha" }).click()
  await expect(page.getByTestId("picker-project")).toHaveText("Projeto Alpha")

  // Status group: the issue is born "Em andamento".
  await gotoHydrated(page, "/issues?group=status")
  await clickGroupPlus(page, "Em andamento")
  await composerDialog(page)
    .getByRole("textbox", { name: "Título", exact: true })
    .fill("Nasce em andamento")
  await submitComposer(page)
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  // The trail lives behind the "Atividade" tab (default is comments).
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o status")).toBeVisible()

  // Assignee group: born assigned to the viewer.
  await gotoHydrated(page, "/issues?group=assignee")
  await clickGroupPlus(page, "Piloto")
  await composerDialog(page)
    .getByRole("textbox", { name: "Título", exact: true })
    .fill("Nasce atribuída")
  await submitComposer(page)
  await expect(page.getByTestId("picker-assignee")).toHaveText("Piloto")

  // Project group: born inside the project.
  await gotoHydrated(page, "/issues?group=project")
  await clickGroupPlus(page, "Projeto Alpha")
  await composerDialog(page)
    .getByRole("textbox", { name: "Título", exact: true })
    .fill("Nasce no projeto")
  await submitComposer(page)
  await expect(page.getByTestId("picker-project")).toHaveText("Projeto Alpha")

  // The status-born issue sits in the group it was created from.
  await gotoHydrated(page, "/issues?group=status")
  const inProgress = page.locator('[data-testid="issue-group"]', {
    has: page.getByRole("button", { name: /^Em andamento/ }),
  })
  await expect(inProgress.getByText("Nasce em andamento")).toBeVisible()
})

/** Matches the `/_serverFn/<id>` call of one server function by its name. */
function isServerFnCall(name: string) {
  return (url: URL) => {
    if (!url.pathname.startsWith("/_serverFn/")) return false
    const id = url.pathname.split("/")[2] ?? ""
    const decoded = Buffer.from(
      id.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    )
    return decoded.toString("utf8").includes(name)
  }
}

test("fechar o composer com a criação pendente não perde os defaults do grupo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue semente")
  await page.getByTestId("picker-status").click()
  await page.getByRole("option", { name: "Em andamento" }).click()
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")

  // Hold the create on the wire so the dialog can be closed while pending.
  await page.route(isServerFnCall("createIssueFn"), async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await route.continue()
  })

  await gotoHydrated(page, "/issues?group=status")
  await clickGroupPlus(page, "Em andamento")
  const composer = composerDialog(page)
  await composer
    .getByRole("textbox", { name: "Título", exact: true })
    .fill("Nasce apesar do fechamento")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await page.keyboard.press("Escape")
  await expect(composer).toHaveCount(0)

  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/, {
    timeout: 10_000,
  })
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Nasce apesar do fechamento")
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o status")).toBeVisible()
  await page.unroute(isServerFnCall("createIssueFn"))
})

test("fechar o composer antes das labels carregarem não vaza os defaults", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createLabelInSettings(page, "Infra", "Roxo")
  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue com Infra")
  await page.getByTestId("picker-labels").click()
  await checkAndConfirm(labelCheckbox(page, "Infra"))
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["Infra"])
  await page.keyboard.press("Escape")

  await gotoHydrated(page, "/issues?group=label")
  await clickGroupPlus(page, "Infra")
  // Close before (or right after) the label catalog answers…
  await page.keyboard.press("Escape")
  await expect(composerDialog(page)).toHaveCount(0)
  // …and a manual opening starts without the group's label.
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = composerDialog(page)
  await expect(composer).toBeVisible()
  await page.waitForTimeout(300)
  await expect(
    composer.getByTestId("composer-labels").locator("[data-slot=label-badge]"),
  ).toHaveCount(0)
  await expect(composer.getByTestId("composer-labels")).toHaveText("Sem labels")
})

test("label arquivada em Settings some do picker", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createLabelInSettings(page, "Temporária", "Rosa")
  const panel = page.getByTestId("labels-settings")
  await panel
    .getByTestId("label-row")
    .filter({ hasText: "Temporária" })
    .getByRole("button", { name: "Arquivar" })
    .click()
  await expect(panel.getByRole("status")).toHaveText("Label arquivada.")
  await expect(panel.getByTestId("label-row")).toHaveCount(0)
  await expect(panel.getByTestId("archived-labels")).toContainText("Temporária")

  await gotoHydrated(page, "/issues")
  await createIssue(page, "Sem label arquivada")
  await page.getByTestId("picker-labels").click()
  await expect(page.getByText("Nada encontrado")).toBeVisible()
  await expect(labelOption(page, "Temporária")).toHaveCount(0)
})

test("oito labels na lista em 768px deixam o título visível e a linha sem overflow", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const names = Array.from(
    { length: 8 },
    (_, index) => `L0${index + 1} rotulo extenso`,
  )
  await gotoHydrated(page, "/settings/labels")
  const panel = page.getByTestId("labels-settings")
  for (const name of names) {
    await panel.getByRole("textbox", { name: "Nome da label" }).fill(name)
    await chooseOption(panel.getByRole("combobox", { name: "Cor" }), "Cinza")
    await panel.getByRole("button", { name: "Criar label" }).click()
    await expect(panel.getByRole("status")).toHaveText("Label criada.")
    await expect(
      panel.getByTestId("label-row").filter({ hasText: name }),
    ).toBeVisible()
  }

  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue com oito labels")
  await page.getByTestId("picker-labels").click()
  const badges = page
    .getByTestId("picker-labels")
    .locator("[data-slot=label-badge]")
  // Each selection must be confirmed by the badge count before the next
  // click; the checkbox is only verified after that confirmation.
  for (const [index, name] of names.entries()) {
    const checkbox = labelCheckbox(page, name)
    await expect(checkbox).not.toBeChecked()
    await checkbox.click()
    await expect(badges).toHaveCount(index + 1)
    await expect(checkbox).toBeChecked()
  }
  await expect(badges).toHaveCount(8)
  await page.keyboard.press("Escape")

  await page.setViewportSize({ width: 768, height: 900 })
  await gotoHydrated(page, "/issues")
  const row = page.locator('[data-slot="issue-row"]', {
    hasText: "Issue com oito labels",
  })
  await expect(row).toBeVisible()
  await expect(row.locator('[data-slot="issue-label"]:visible')).toHaveCount(2)
  await expect(
    row.locator('[data-slot="issue-labels-more"]:visible'),
  ).toHaveText("+6")
  const title = row.getByRole("link", { name: "Issue com oito labels" })
  await expect
    .poll(async () => (await title.boundingBox())?.width ?? 0)
    .toBeGreaterThan(48)
  await expect
    .poll(async () =>
      row.evaluate((element) => element.scrollWidth === element.clientWidth),
    )
    .toBe(true)
  const icon = row.locator('[data-slot="issue-assignee"] svg')
  await expect
    .poll(async () => {
      const box = await icon.boundingBox()
      return box ? Math.round(box.width) : 0
    })
    .toBe(16)
})

test("o detalhe tem header de 48px com ações de 28px e o picker de labels não avisa reatividade", async ({
  page,
}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const diagnostics: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    if (!/\/issues\/[^/?#]+/.test(page.url())) return
    if (text.includes("STRICT_READ_UNTRACKED") || text.includes("Hydration")) {
      diagnostics.push(text)
    }
  })

  await signUpWithWorkspace(page)
  await createIssue(page, "Header da issue")
  const issueUrl = page.url()

  const bar = page.locator("[data-slot=page-header] > header")
  const heading = page.locator("[data-slot=page-header-crumbs]")
  const title = page.locator("#issue-detail-title")
  await expect(bar).toHaveCSS("height", "48px")
  await expect
    .poll(() =>
      title.evaluate((element) => {
        const style = getComputedStyle(element)
        const size = Number.parseFloat(style.fontSize)
        const spacing = Number.parseFloat(style.letterSpacing)
        return (
          // DESIGN.md `title-lg`: 18px semibold, tracking-tight.
          style.fontWeight === "600" &&
          size === 18 &&
          Math.abs(spacing - size * -0.025) < 0.05
        )
      }),
    )
    .toBe(true)
  await expect(heading).toHaveAccessibleName("Platform Issues PLA-1")
  await expect(bar).toContainText("Platform")
  await expect(bar).toContainText("Issues")
  await expect(bar).toContainText("PLA-1")
  await expect(page.locator("[data-slot=page-header-team-mark]")).toBeVisible()
  await expect(page.getByTestId("issue-header-project-icon")).toHaveCount(0)
  await expect(page.getByText("Issues /")).toHaveCount(0)

  // The preset's ghost icon button (`icon` size, 28px, `size-7`).
  for (const name of ["Copiar link", "Adicionar sub-issue"]) {
    const button = bar.getByRole("button", { name })
    await expect(button).toHaveCSS("width", "28px")
    await expect(button).toHaveCSS("height", "28px")
  }
  await expect(bar.getByRole("button", { name: "Mais ações" })).toHaveCount(0)

  await bar.getByRole("button", { name: "Copiar link" }).click()
  // The favorites bar adds dnd-kit's own live region (role="status").
  await expect(
    page.getByRole("status").filter({ hasText: "Link copiado." }),
  ).toHaveText("Link copiado.")
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(issueUrl)

  await bar.getByRole("button", { name: "Adicionar sub-issue" }).click()
  await expect(page.getByTestId("sub-issue-title")).toBeFocused()

  const beforeLabels = diagnostics.length
  await page.getByTestId("picker-labels").click()
  await expect(
    page.getByRole("dialog", { name: "Alterar labels" }),
  ).toBeVisible()
  // The list row's SelectBox warns on its own (issue-row.tsx, outside this
  // slice). The labels panel must not add another untracked read.
  await expect.poll(() => diagnostics.slice(beforeLabels).join("\n")).toBe("")
  await page.keyboard.press("Escape")

  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("QA Header Project")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-project").click()
  await page
    .getByRole("option", { exact: true, name: "QA Header Project" })
    .click()
  await expect(bar).toContainText("QA Header Project")
  await expect(bar).toContainText("PLA-1")
  await expect(page.locator("[data-slot=page-header-team-mark]")).toHaveCount(0)
  const projectIcon = page.getByTestId("issue-header-project-icon")
  await expect(projectIcon).toBeVisible()
  await expect
    .poll(async () => Math.round((await projectIcon.boundingBox())?.width ?? 0))
    .toBe(16)
  const projectCrumb = heading.getByRole("link", { name: "QA Header Project" })
  await expect(projectCrumb).toBeVisible()
  await expect(heading).toHaveAccessibleName("QA Header Project PLA-1")
  await expect(heading.locator(".absolute")).toHaveCount(0)
  await expect(projectCrumb).not.toHaveCSS("position", "absolute")
  await expect(bar.locator(".text-transparent")).toHaveCount(0)
  await expect(
    page.getByRole("link", { name: "QA Header Project" }),
  ).toHaveCount(1)
  await projectCrumb.click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await gotoHydrated(page, issueUrl)
  await expect(heading).toHaveAccessibleName("QA Header Project PLA-1")
  await expect(bar).toHaveCSS("height", "48px")

  await page.setViewportSize({ width: 390, height: 800 })
  await expect
    .poll(() =>
      page.evaluate(() => {
        const header = document.querySelector("[data-slot=page-header] header")
        if (!header) return false
        return (
          document.body.scrollWidth <= document.body.clientWidth &&
          header.scrollWidth <= header.clientWidth
        )
      }),
    )
    .toBe(true)
  await expect
    .poll(() =>
      diagnostics
        .filter((line) => line.includes("LabelPickerPanel"))
        .join("\n"),
    )
    .toBe("")
  await expect
    .poll(() =>
      diagnostics.filter((line) => line.includes("Hydration")).join("\n"),
    )
    .toBe("")
})

test("o detalhe com projeto, ciclo e milestone não avisa hidratação nem leitura solta", async ({
  page,
}) => {
  const diagnostics: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    if (!/\/issues\/[^/?#]+/.test(page.url())) return
    if (text.includes("STRICT_READ_UNTRACKED") || text.includes("Hydration")) {
      diagnostics.push(text)
    }
  })

  await signUpWithWorkspace(page)
  await createIssue(page, "Issue com ciclo e milestone")
  const issueUrl = page.url()
  const milestone = page.getByTestId("picker-milestone")
  await expect(milestone).toBeDisabled()
  await expect(milestone).toHaveText("Sem projeto")
  await expect(milestone).toHaveAttribute(
    "title",
    "Defina um projeto para escolher um milestone",
  )
  await expect.poll(() => diagnostics.join("\n")).toBe("")

  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("QA Diag Project")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await page.getByTestId("milestone-name").fill("QA Marco")
  await page.getByTestId("milestone-create").click()
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: "QA Marco" }),
  ).toBeVisible()

  await page.getByRole("link", { name: "Ciclos" }).click()
  await expect(page).toHaveURL(/\/cycles/)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+/)

  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-project").click()
  await page
    .getByRole("option", { exact: true, name: "QA Diag Project" })
    .click()
  await expect(milestone).toBeEnabled()
  await milestone.click()
  await page
    .getByRole("dialog", { name: "Alterar milestone" })
    .getByRole("option", { name: "QA Marco" })
    .click()
  await expect(milestone).toContainText("QA Marco")
  await page.getByTestId("picker-cycle").click()
  await page
    .getByRole("dialog", { name: "Alterar ciclo" })
    .getByRole("option", { name: "Ciclo 1" })
    .click()
  await expect(page.getByTestId("picker-cycle")).toContainText("Ciclo 1")
  // The trail lives behind the "Atividade" tab (default is comments).
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("Sem milestone → QA Marco")).toBeVisible()

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(milestone).toContainText("QA Marco")
  await expect(page.getByTestId("picker-cycle")).toContainText("Ciclo 1")
  // The reload lands back on the default tab.
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("Sem milestone → QA Marco")).toBeVisible()
  await expect.poll(() => diagnostics.join("\n")).toBe("")
})

/** Exactly 80 characters: the project-name cap. */
const LONG_PROJECT = `QA ${"W".repeat(77)}`
const LONG_ISSUE = "Issue do seletor CIN-107"

function projectPanel(page: Page) {
  return page.getByRole("dialog", { name: "Alterar projeto" })
}

interface Box {
  height: number
  width: number
  x: number
  y: number
}

/** The bounding box of a visible element, failing loudly when it is gone. */
async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox()
  if (!box) throw new Error("bounding box unavailable")
  return box
}

interface PickerTextMeasurement {
  box: Box
  clientWidth: number
  overflowX: string
  scrollWidth: number
  textOverflow: string
  whiteSpace: string
}

interface PickerMeasurement {
  check: Box & { opacity: string }
  docOverflowX: boolean
  panel: Box
  /** The long name, located by its own text (long option only). */
  text?: PickerTextMeasurement
}

/**
 * Measures the open project picker: the panel and the check of `option` by
 * bounding box and the document's horizontal overflow. With `locateText`
 * (the long option) it also measures the name located by its own text —
 * not by any class: the element must carry the full name, the measurement
 * is required for that state, and a missing or classless name is a
 * failure, not an optional branch.
 */
async function measurePicker(
  page: Page,
  panel: Locator,
  option: Locator,
  locateText: boolean,
): Promise<PickerMeasurement> {
  const panelBox = await boxOf(panel)
  const docOverflowX = await page.evaluate(
    () =>
      document.body.scrollWidth > document.body.clientWidth ||
      document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
  )
  const check = option.locator("svg").last()
  const checkBox = await boxOf(check)
  const opacity = await check.evaluate(
    (element) => getComputedStyle(element).opacity,
  )
  const measurement: PickerMeasurement = {
    check: { ...checkBox, opacity },
    docOverflowX,
    panel: panelBox,
  }
  if (locateText) {
    const name = option.getByText(LONG_PROJECT, { exact: true })
    const found = await name.count()
    if (found !== 1)
      throw new Error(
        `the long name must be readable inside the option by its text (found ${found} match(es))`,
      )
    measurement.text = {
      box: await boxOf(name),
      ...(await name.evaluate((element) => {
        const style = getComputedStyle(element)
        return {
          clientWidth: element.clientWidth,
          overflowX: style.overflowX,
          scrollWidth: element.scrollWidth,
          textOverflow: style.textOverflow,
          whiteSpace: style.whiteSpace,
        }
      })),
    }
  }
  return measurement
}

/** 1px tolerance for sub-pixel bounding-box fractions. */
function inside(box: Box, outer: Box, tolerance = 1) {
  return (
    box.x >= outer.x - tolerance &&
    box.y >= outer.y - tolerance &&
    box.x + box.width <= outer.x + outer.width + tolerance &&
    box.y + box.height <= outer.y + outer.height + tolerance
  )
}

/** A named invariant: the failing measurement goes into the error message. */
function requireTrue(condition: boolean, message: string) {
  if (!condition) throw new Error(message)
}

/**
 * Waits until the finite CSS/WAAPI animations of the panel and its
 * descendants have actually finished: the popover opens with a zoom/fade,
 * and a mid-animation box is not the final geometry. Infinite animations
 * (spunners) are out of scope by definition; a re-render that restarts one
 * is caught by the second round. No arbitrary sleep.
 */
async function settleAnimations(panel: Locator) {
  await panel.evaluate(async (node) => {
    for (let round = 0; round < 2; round++) {
      const pending = node
        .getAnimations({ subtree: true })
        .filter((animation) => {
          if (animation.playState === "finished") return false
          const iterations =
            animation.effect instanceof KeyframeEffect
              ? animation.effect.getTiming().iterations
              : 1
          return iterations !== Infinity
        })
      if (pending.length === 0) return
      await Promise.allSettled(pending.map((animation) => animation.finished))
    }
  })
}

/**
 * Counts the file's in-flight server-function RPCs (`/_serverFn/`): leaving
 * a page while one is in flight aborts it and React logs the rejection.
 * The counter lets the test abandon each destination only after it stopped
 * talking to the server — URL and hydration alone are not readiness.
 */
function makeRpcWatcher(page: Page) {
  let inFlight = 0
  const isRpc = (request: Request) =>
    new URL(request.url()).pathname.startsWith("/_serverFn/")
  page.on("request", (request) => {
    if (isRpc(request)) inFlight++
  })
  page.on("requestfinished", (request) => {
    if (isRpc(request)) inFlight--
  })
  page.on("requestfailed", (request) => {
    if (isRpc(request)) inFlight--
  })
  return {
    /** Until no server-function RPC of the page is in flight. */
    async quiet() {
      await expect.poll(() => inFlight).toBe(0)
    },
  }
}

test("CIN-107: o seletor de projeto cabe na viewport sem perder texto, check e teclado", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000)
  const dir = testInfo.outputPath("picker-cin-107")
  mkdirSync(dir, { recursive: true })
  const consoleErrors: Array<{
    location: {
      columnNumber: number
      lineNumber: number
      url?: string | null
    }
    phase: string
    text: string
  }> = []
  const pageErrors: string[] = []
  const requestFailures: Array<{
    failure: string
    phase: string
    url: string
  }> = []
  const rpc = makeRpcWatcher(page)
  let phase = "start"
  page.on("console", (message) => {
    if (message.type() === "error")
      consoleErrors.push({
        phase,
        text: message.text(),
        location: message.location(),
      })
  })
  page.on("pageerror", (error) => {
    pageErrors.push(String(error))
  })
  page.on("requestfailed", (request) => {
    requestFailures.push({
      phase,
      url: request.url(),
      failure: request.failure()?.errorText ?? "",
    })
  })

  await signUpWithWorkspace(page)

  phase = "project"
  await rpc.quiet()
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(LONG_PROJECT)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  // The project's real content, before leaving the page for /issues.
  await expect(page.locator("#project-name")).toHaveValue(LONG_PROJECT)

  phase = "issue"
  await rpc.quiet()
  await gotoHydrated(page, "/issues")
  await createIssue(page, LONG_ISSUE)
  const issueUrl = page.url()
  // The issue's real content and the hydrated shell, before the viewport
  // change, the navigation and the reloads that follow.
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue(LONG_ISSUE)
  await expect(page.locator("html[data-hydrated]")).toBeAttached()

  phase = "first-390-nav"
  await rpc.quiet()
  await page.setViewportSize({ width: 390, height: 667 })
  await gotoHydrated(page, issueUrl)
  // The first state asks for light on purpose: without an explicit color
  // scheme the host's preference would decide the theme.
  await page.emulateMedia({ colorScheme: "light" })
  const panel = projectPanel(page)
  const trigger = page.getByTestId("picker-project")
  const longOption = () => panel.getByRole("option", { name: /QA W/ })
  const unassignedOption = () =>
    panel.getByRole("option", { name: "Sem projeto" })
  const openPicker = async () => {
    await trigger.click()
    await expect(panel).toBeVisible()
    await settleAnimations(panel)
  }
  const closePicker = async () => {
    await expect(panel).toHaveCount(0)
  }
  const evidence: Array<Record<string, unknown>> = []

  /**
   * One matrix state: the picker is already open and its finite animations
   * are done. The effective theme matches the requested one and is
   * recorded; the panel and the check of the option fit the viewport. On
   * the long option the name is found by its own text, has a positive box
   * and, on the narrow states, is really wider than its box and reads
   * ellipsis; the unassigned option proves only its own check and box.
   */
  const assertState = async (state: {
    height: number
    label: string
    scheme: "dark" | "light"
    selected: "long" | "unassigned"
    truncated: boolean
    width: number
  }) => {
    const dark = await page.evaluate(() =>
      document.documentElement.classList.contains("dark"),
    )
    const theme = dark ? "dark" : "light"
    requireTrue(
      theme === state.scheme,
      `effective theme is ${theme}, the state asked for ${state.scheme}`,
    )
    const option = state.selected === "long" ? longOption() : unassignedOption()
    const m = await measurePicker(
      page,
      panel,
      option,
      state.selected === "long",
    )
    const viewport: Box = {
      x: 0,
      y: 0,
      width: state.width,
      height: state.height,
    }
    requireTrue(
      inside(m.panel, viewport),
      `panel ${JSON.stringify(m.panel)} escapes the ${state.width}x${state.height} viewport`,
    )
    requireTrue(!m.docOverflowX, "horizontal overflow of the document/body")
    if (state.selected === "long") {
      const text = m.text
      if (text === undefined)
        throw new Error("the long option must carry a measurable name")
      requireTrue(
        text.box.width > 0 && text.clientWidth > 0,
        `the long name must have a positive box: ${JSON.stringify(text)}`,
      )
      if (state.truncated) {
        requireTrue(
          text.scrollWidth > text.clientWidth,
          `the long name must be really wider than its box: ${JSON.stringify(text)}`,
        )
        expect(text.overflowX).toBe("hidden")
        expect(text.textOverflow).toBe("ellipsis")
        expect(text.whiteSpace).toBe("nowrap")
      } else {
        expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth + 1)
      }
    }
    expect(m.check.opacity).toBe("1")
    expect(m.check.width).toBeGreaterThan(0)
    expect(m.check.height).toBeGreaterThan(0)
    requireTrue(
      inside(m.check, viewport),
      `check ${JSON.stringify(m.check)} escapes the ${state.width}x${state.height} viewport`,
    )
    requireTrue(
      inside(m.check, m.panel),
      `check ${JSON.stringify(m.check)} escapes the panel ${JSON.stringify(m.panel)}`,
    )
    await page.screenshot({ path: `${dir}/picker-${state.label}.png` })
    evidence.push({ state: state.label, theme, ...m })
  }

  // Narrow, no project yet: the selected option is "Sem projeto"; it proves
  // only its own check and box — the long name's truncation is proved in
  // the long states below, where the name is present.
  phase = "open-unassigned"
  await openPicker()
  await assertState({
    label: "390x667-unassigned",
    scheme: "light",
    selected: "unassigned",
    truncated: false,
    width: 390,
    height: 667,
  })

  // Select the long project through the UI: a real write, the trigger shows
  // the (truncated) long name.
  phase = "select-long"
  await longOption().click()
  await closePicker()
  await expect(trigger).toContainText("QA W")
  await expect(await activity(page, "alterou o projeto")).toBeVisible()

  // Keyboard, on the real path: open, filter to "Sem projeto", ArrowDown
  // and Enter; the popup closes, focus returns to the trigger and it flips
  // back to "Sem projeto".
  phase = "keyboard-clear"
  await openPicker()
  await panel.getByRole("combobox", { name: "Buscar…" }).fill("Sem projeto")
  await expect(longOption()).toHaveCount(0)
  await expect(unassignedOption()).toBeVisible()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  await closePicker()
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveText("Sem projeto")
  await expect(await activity(page, "alterou o projeto")).toBeVisible()

  // A hydrated reload keeps the absence of project.
  phase = "reload"
  await rpc.quiet()
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(trigger).toHaveText("Sem projeto")

  // Selecting again through the UI: the long option was not lost.
  phase = "reselect-long"
  await openPicker()
  await expect(longOption()).toBeVisible()
  await longOption().click()
  await closePicker()
  await expect(trigger).toContainText("QA W")

  // The final state across the matrix: light/dark at 390x667 and 1280x800,
  // the long project selected.
  for (const state of [
    { label: "390x667-light", scheme: "light", width: 390, height: 667 },
    { label: "390x667-dark", scheme: "dark", width: 390, height: 667 },
    { label: "1280x800-light", scheme: "light", width: 1280, height: 800 },
    { label: "1280x800-dark", scheme: "dark", width: 1280, height: 800 },
  ] as const) {
    phase = `matrix-${state.label}`
    await page.emulateMedia({ colorScheme: state.scheme })
    await page.setViewportSize({ width: state.width, height: state.height })
    await rpc.quiet()
    await gotoHydrated(page, issueUrl)
    await openPicker()
    await assertState({
      label: state.label,
      scheme: state.scheme,
      selected: "long",
      truncated: state.width === 390,
      width: state.width,
      height: state.height,
    })
    await page.keyboard.press("Escape")
    await closePicker()
  }
  phase = "end"

  writeFileSync(
    testInfo.outputPath("picker-cin-107-evidence.json"),
    JSON.stringify(
      { consoleErrors, pageErrors, requestFailures, states: evidence },
      null,
      2,
    ),
  )
  expect(pageErrors).toEqual([])
  // No suppression of any console-error class: any error, in any phase,
  // fails the test; the evidence above carries phase, stack and requests.
  expect(consoleErrors).toEqual([])
})

test("a lista com label não avisa leitura solta", async ({ page }) => {
  const diagnostics: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    if (!text.includes("STRICT_READ_UNTRACKED")) return
    const path = new URL(page.url()).pathname
    if (path !== "/issues") return
    diagnostics.push(text)
  })

  await signUpWithWorkspace(page)
  await createLabelInSettings(page, "QA Lista", "Azul")
  await gotoHydrated(page, "/issues")
  await createIssue(page, "Issue com label na lista")
  await page.getByTestId("picker-labels").click()
  await checkAndConfirm(labelCheckbox(page, "QA Lista"))
  await expect(await activity(page, "alterou as labels")).toBeVisible()
  await page.keyboard.press("Escape")

  await gotoHydrated(page, "/issues")
  const row = page.locator("[data-slot=issue-row]", {
    has: page.getByText("Issue com label na lista"),
  })
  await expect(row.locator("[data-slot=issue-label]")).toBeVisible()
  await expect.poll(() => diagnostics.join("\n")).toBe("")
})
