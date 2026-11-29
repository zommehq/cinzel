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
    .fill(`iniciativa-${suffix}@example.com`)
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
    .fill("Acme Initiatives")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** The `--primary` token as the browser computes it for a background. */
async function primaryColor(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement("div")
    probe.style.backgroundColor = "var(--primary)"
    document.body.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  })
}

test("cria iniciativa, vincula projeto, publica update e filtra pelas abas", async ({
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

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  await expect(page.getByRole("heading", { name: "Iniciativas" })).toBeVisible()

  // The create action is the page's primary button, with text only.
  const create = page.getByTestId("initiative-create")
  await expect(create).toHaveText("Nova iniciativa")
  await expect(create.locator("svg")).toHaveCount(0)
  await expect(create).toHaveCSS("background-color", await primaryColor(page))
  await create.click()
  await page.getByTestId("initiative-name").fill("Iniciativa Norte")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)

  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name: "Projeto Alpha" }).click()
  await expect(page.getByTestId("initiative-project")).toContainText(
    "Projeto Alpha",
  )

  await page.getByTestId("initiative-post-update").click()
  await page.getByTestId("initiative-update-body").fill("Semana no caminho")
  await page.getByTestId("initiative-update-submit").click()
  await expect(page.getByTestId("initiative-update")).toContainText(
    "Semana no caminho",
  )

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  const row = page.getByTestId("initiative-row").filter({
    hasText: "Iniciativa Norte",
  })
  await expect(row).toBeVisible()
  await expect(row.getByTestId("initiative-projects")).toHaveText("1/1")
  await expect(row.locator("[data-health-state=on_track]")).toBeVisible()

  // "Todas" comes first and is the default, with no tab in the URL.
  await expect(page.locator("[data-testid^='initiatives-tab-']")).toHaveText([
    "Todas",
    "Ativas",
    "Planejadas",
  ])
  await expect(page.getByTestId("initiatives-tab-all")).toHaveAttribute(
    "aria-selected",
    "true",
  )

  await page.getByTestId("initiatives-tab-active").click()
  await expect(page).toHaveURL(/tab=active/)
  await expect(row).toHaveCount(0)

  await page.getByTestId("initiatives-tab-planned").click()
  await expect(page).toHaveURL(/tab=planned/)
  await expect(row).toBeVisible()

  await page.getByTestId("initiatives-tab-all").click()
  await expect(page).toHaveURL(/\/initiatives$/)
  await expect(row).toBeVisible()

  await page.setViewportSize({ width: 1280, height: 800 })
  const bar = page.locator("[data-slot=page-header] header")
  const avatar = row.locator("[data-slot=avatar]")
  await expect
    .poll(async () => Math.round((await bar.boundingBox())?.height ?? 0))
    .toBe(48)
  await expect
    .poll(async () => Math.round((await row.boundingBox())?.height ?? 0))
    .toBe(40)
  await expect
    .poll(async () => Math.round((await avatar.boundingBox())?.width ?? 0))
    .toBe(24)

  await page.setViewportSize({ width: 390, height: 800 })
  await expect
    .poll(async () =>
      row.evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
})

test("o detalhe aberto por clique não avisa leitura solta e a descrição renderiza markdown", async ({
  page,
}) => {
  // React (not Solid) has no "untracked read" diagnostic. What this test
  // protects is that opening the detail by click raises no framework warning
  // or error in the console, so it collects every console warning/error while
  // the detail path is current.
  const diagnostics: string[] = []
  page.on("console", (message) => {
    if (message.type() !== "warning" && message.type() !== "error") return
    const path = new URL(page.url()).pathname
    // The public path carries the workspace slug first.
    if (!/^\/[^/]+\/initiatives\/[^/]+$/.test(path)) return
    diagnostics.push(message.text())
  })

  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Projeto Alpha")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa Norte")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  const detailUrl = page.url()

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  const beforeClick = diagnostics.length
  await page
    .getByTestId("initiative-row")
    .filter({ hasText: "Iniciativa Norte" })
    .click()
  await expect(page).toHaveURL(detailUrl)
  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name: "Projeto Alpha" }).click()
  await expect(page.getByTestId("initiative-project")).toContainText(
    "Projeto Alpha",
  )

  // The description is a Tiptap editor: drive it through the mounted
  // contenteditable host — slash menu for the heading, keyboard for the rest.
  const description = page.getByTestId("initiative-description")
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
  await page.keyboard.type("Texto da iniciativa")
  await page.getByRole("button", { name: "Salvar" }).click()
  await expect(
    description.getByRole("heading", { exact: true, name: "Marco" }),
  ).toBeVisible()
  await expect(description.getByText("Texto da iniciativa")).toBeVisible()
  const warnings = () => diagnostics.slice(beforeClick)
  await expect.poll(() => warnings().join("\n")).toBe("")

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  await page
    .getByTestId("initiative-row")
    .filter({ hasText: "Iniciativa Norte" })
    .click()
  await expect(page).toHaveURL(detailUrl)
  await expect(
    page
      .getByTestId("initiative-description")
      .getByRole("heading", { exact: true, name: "Marco" }),
  ).toBeVisible()
  await expect.poll(() => warnings().join("\n")).toBe("")
})

test("a linha do tempo lista uma barra por projeto, dentro da faixa, e rola em 390", async ({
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
  const alphaUrl = page.url()

  await page.getByTestId("project-target-date").click()
  await page.getByTestId("project-target-date-input").fill("2026-12-31")
  await page.getByRole("button", { name: "Aplicar" }).click()
  await expect(page.getByTestId("project-target-date")).not.toContainText(
    "Sem data",
  )

  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill("Projeto Beta")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa Norte")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)

  await expect(
    page.getByRole("heading", { name: "Linha do tempo" }),
  ).toBeVisible()
  await expect(page.getByTestId("initiative-timeline-empty")).toBeVisible()
  await expect(page.getByTestId("initiative-timeline-bar")).toHaveCount(0)

  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name: "Projeto Alpha" }).click()
  await expect(
    page.getByTestId("initiative-project").filter({ hasText: "Projeto Alpha" }),
  ).toBeVisible()
  await page.getByTestId("initiative-link").click()
  await page.getByRole("option", { name: "Projeto Beta" }).click()
  await expect(page.getByTestId("initiative-project")).toHaveCount(2)

  const bars = page.getByTestId("initiative-timeline-bar")
  await expect(bars).toHaveCount(2)
  const dated = page.locator(
    "[data-testid=initiative-timeline-bar][data-end='2026-12-31']",
  )
  await expect(dated).toHaveCount(1)
  await expect(dated).toHaveAttribute("data-kind", "bar")
  await expect(
    page.locator("[data-testid=initiative-timeline-bar][data-kind=point]"),
  ).toHaveCount(1)

  const chart = page.getByTestId("initiative-timeline-chart")
  const domainStart = await chart.getAttribute("data-domain-start")
  const domainEnd = await chart.getAttribute("data-domain-end")
  const barStart = await dated.getAttribute("data-start")
  const barEnd = await dated.getAttribute("data-end")
  if (!domainStart || !domainEnd || !barStart || !barEnd) {
    throw new Error("timeline range missing")
  }
  expect(barStart >= domainStart).toBe(true)
  expect(barEnd < domainEnd).toBe(true)
  const x = Number(await dated.getAttribute("data-x"))
  const width = Number(await dated.getAttribute("data-width"))
  const plotX = Number(await chart.getAttribute("data-plot-x"))
  const plotW = Number(await chart.getAttribute("data-plot-w"))
  expect(x).toBeGreaterThanOrEqual(plotX - 0.2)
  expect(x + width).toBeLessThanOrEqual(plotX + plotW + 0.2)

  await page.setViewportSize({ width: 390, height: 800 })
  // The page scroller is the shell's ScrollArea viewport inside the inset.
  const panel = page.locator('main [data-slot="scroll-area-viewport"]').first()
  await expect
    .poll(async () =>
      panel.evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  const scroll = page.getByTestId("initiative-timeline-scroll")
  await expect
    .poll(async () =>
      scroll.evaluate((element) => element.scrollWidth > element.clientWidth),
    )
    .toBe(true)

  await dated.click()
  await expect(page).toHaveURL(alphaUrl)
  await expect(page.locator("#project-name")).toHaveValue("Projeto Alpha")
})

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

async function setProjectDate(
  page: Page,
  field: "start" | "target",
  value: string,
) {
  const testId =
    field === "start" ? "project-start-date" : "project-target-date"
  await page.getByTestId(testId).click()
  // The panel this trigger opened: the popover content holding this field's
  // input. Scoped because a previous picker's exit animation (~100 ms) may
  // still be in the DOM with its own "Aplicar" button, which would break
  // strict mode.
  const panel = page
    .locator('[data-slot="popover-content"]')
    .filter({ has: page.getByTestId(`${testId}-input`) })
  await page.getByTestId(`${testId}-input`).fill(value)
  await panel.getByRole("button", { name: "Aplicar" }).click()
  await expect(page.getByTestId(testId)).not.toContainText("Sem data")
  // Wait until the panel fully leaves the DOM before the next step opens
  // another picker, so two "Aplicar" buttons never coexist.
  await expect(panel).toHaveCount(0)
}

async function createInitiative(page: Page, name: string) {
  await page.getByRole("link", { name: "Iniciativas" }).click()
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

test("a linha do tempo desenha alvo anterior à criação e amostra o eixo longo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Antes")
  await setProjectDate(page, "target", "2026-01-15")
  await createProject(page, "Projeto Longo")
  await setProjectDate(page, "start", "2000-01-01")
  await setProjectDate(page, "target", "2026-12-31")
  await createProject(page, "Projeto Cruza")
  await setProjectDate(page, "start", "2026-09-01")
  await setProjectDate(page, "target", "2027-02-28")

  await createInitiative(page, "Eixo Longo")
  await linkProject(page, "Projeto Antes")
  await linkProject(page, "Projeto Longo")

  const early = page.locator(
    "[data-testid=initiative-timeline-bar][data-end='2026-01-15']",
  )
  await expect(early).toHaveCount(1)
  await expect(early).toHaveAttribute("data-kind", "bar")
  const earlyStart = await early.getAttribute("data-start")
  if (!earlyStart) throw new Error("timeline start missing")
  expect(earlyStart > "2026-01-15").toBe(true)

  const chart = page.getByTestId("initiative-timeline-chart")
  await expect(chart).toHaveAttribute("aria-label", /2000/)
  await expect(chart).toHaveAttribute("aria-label", /2026/)
  const ticks = page.getByTestId("initiative-timeline-tick")
  await expect(ticks).toHaveCount(8)
  await expect(ticks.first()).toHaveAttribute("data-month", "2000-01")
  await expect(ticks.last()).toHaveAttribute("data-month", "2026-12")
  const longLabels = await ticks.allTextContents()
  const years: string[] = []
  for (const label of longLabels) {
    expect(label).not.toMatch(/\d{4}/)
    const year = label.match(/(\d{2})\s*$/)?.[1]
    if (!year) throw new Error(`tick without year: ${label}`)
    years.push(year)
  }
  expect(new Set(years).size).toBe(years.length)

  await createInitiative(page, "Eixo Ano")
  await linkProject(page, "Projeto Cruza")
  const yearTicks = page.getByTestId("initiative-timeline-tick")
  await expect(yearTicks).toHaveCount(6)
  const months = await yearTicks.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("data-month")),
  )
  expect(months).toEqual([
    "2026-09",
    "2026-10",
    "2026-11",
    "2026-12",
    "2027-01",
    "2027-02",
  ])
  const labels = await yearTicks.allTextContents()
  expect(labels[0]).toMatch(/26$/)
  expect(labels[1]).not.toMatch(/\d/)
  expect(labels[2]).not.toMatch(/\d/)
  expect(labels[3]).not.toMatch(/\d/)
  expect(labels[4]).toMatch(/27$/)
  expect(labels[5]).not.toMatch(/\d/)
  for (const label of labels) expect(label).not.toMatch(/\d{4}/)
})

test("edita a prioridade e a lista mostra a barra", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa Prioridade")
  await page.getByTestId("initiative-create-priority").click()
  await page.getByRole("option", { exact: true, name: "Urgente" }).click()
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  await expect(page.getByTestId("initiative-detail-priority")).toHaveText(
    "Urgente",
  )

  await page.getByTestId("initiative-detail-priority").click()
  await page.getByRole("option", { exact: true, name: "Baixa" }).click()
  await expect(page.getByTestId("initiative-detail-priority")).toHaveText(
    "Baixa",
  )

  await gotoHydrated(page, page.url())
  await expect(page.getByTestId("initiative-detail-priority")).toHaveText(
    "Baixa",
  )

  await page.getByRole("link", { name: "Iniciativas" }).click()
  await expect(page).toHaveURL(/\/initiatives$/)
  const row = page
    .getByTestId("initiative-row")
    .filter({ hasText: "Iniciativa Prioridade" })
  await expect(row.getByTestId("initiative-priority")).toBeVisible()
  await expect(row.getByTestId("initiative-priority")).toHaveAttribute(
    "data-priority",
    "low",
  )

  await page.setViewportSize({ height: 800, width: 390 })
  await expect
    .poll(async () =>
      row.evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
})

test("publicar update da iniciativa abre um modal que não perde o texto num clique fora", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createInitiative(page, "Iniciativa Modal")

  const button = page.getByTestId("initiative-post-update")
  await expect(button).toHaveAttribute("aria-haspopup", "dialog")
  await button.click()
  const dialog = page.getByRole("dialog", { name: "Publicar update" })
  await expect(dialog).toBeVisible()
  const body = page.getByTestId("initiative-update-body")
  await expect(body).toBeFocused()

  // A click on the overlay keeps the dialog and what was typed.
  await body.fill("Texto em andamento.")
  await page.mouse.click(5, 5)
  await expect(dialog).toBeVisible()
  await expect(body).toHaveValue("Texto em andamento.")

  // Escape discards it, and focus goes back to the button.
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(button).toBeFocused()
  await button.click()
  await expect(body).toHaveValue("")

  // Escape with the health picker open closes only the picker.
  await body.fill("Texto em andamento.")
  await page.getByTestId("initiative-update-health").click()
  const option = page.getByRole("option", { exact: true, name: "Em risco" })
  await expect(option).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(option).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await expect(body).toHaveValue("Texto em andamento.")

  // Cancel and a successful post both hand focus back to the button.
  await page.getByRole("button", { name: "Cancelar" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(button).toBeFocused()
  await button.click()
  await body.fill("Texto publicado.")
  await page.getByTestId("initiative-update-submit").click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId("initiative-update")).toContainText(
    "Texto publicado.",
  )
  await expect(button).toBeFocused()
})

test("o modal da iniciativa mantém o envio visível com texto longo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createInitiative(page, "Iniciativa Longa")
  await page.setViewportSize({ height: 667, width: 390 })

  await page.getByTestId("initiative-post-update").click()
  const dialog = page.getByRole("dialog", { name: "Publicar update" })
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await page.getByTestId("initiative-update-body").fill("linha\n".repeat(200))
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await expect(page.getByTestId("initiative-update-submit")).toBeInViewport({
    ratio: 1,
  })
})

test("outra aba conclui a iniciativa com o modal aberto: o envio é recusado e o texto fica", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createInitiative(page, "Iniciativa Tardia")

  const button = page.getByTestId("initiative-post-update")
  await button.click()
  const composer = page.getByTestId("initiative-update-composer")
  const body = page.getByTestId("initiative-update-body")
  await body.fill("Update tardio.")

  const other = await page.context().newPage()
  await gotoHydrated(other, page.url())
  await other.getByTestId("initiative-detail-status").click()
  await other.getByRole("option", { name: "Concluída" }).click()
  // The button only leaves after the page reloaded the saved status.
  await expect(other.getByTestId("initiative-post-update")).toHaveCount(0)
  await other.close()

  await page.getByTestId("initiative-update-submit").click()
  await expect(composer.getByRole("alert")).toHaveText(
    "Iniciativa concluída não recebe updates",
  )
  await expect(body).toHaveValue("Update tardio.")
  await page.getByRole("button", { name: "Cancelar" }).click()
  await expect(composer).toHaveCount(0)

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(button).toHaveCount(0)
})
