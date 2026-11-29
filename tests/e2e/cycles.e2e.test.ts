import { expect, type Page, test } from "@playwright/test"
import { closeSettings } from "./helpers/user-menu"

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
    .fill(`ciclos-${suffix}@example.com`)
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

/** Creates through the composer from the list and returns the detail URL. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url()
}

/** Opens the detail status picker. A second click can land while it is closing. */
async function setStatus(page: Page, label: string) {
  const status = page.getByTestId("picker-status")
  const option = page
    .getByRole("dialog", { name: "Alterar status" })
    .getByRole("option", { exact: true, name: label })
  await expect(async () => {
    if (!(await option.isVisible())) await status.click()
    await expect(option).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 8_000 })
  await option.click()
  await expect(status).toContainText(label)
  // The popup fades out after the pick; opening the next one before it is
  // gone lands the click on the closing popup.
  await expect(
    page.getByRole("dialog", { name: "Alterar status" }),
  ).toBeHidden()
}

function row(page: Page, key: string) {
  return page.locator(`[data-slot="issue-row"]`, {
    has: page.getByText(key, { exact: true }),
  })
}

/** The cycle page always carries its team, so the sidebar follows it. */
const cycleUrl = /\/cycles\/[0-9a-f-]+\?team=[0-9a-f-]+$/

test("ciclo semanal: criar, planejar uma issue, ver progresso e concluir com rollover", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const issueUrl = await createIssue(page, "Planejar a semana")

  // The sidebar exposes "Ciclos" under the team; the first cycle is one click.
  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await expect(page.getByText("Nenhum ciclo ainda")).toBeVisible()
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(cycleUrl)
  const firstCycleUrl = page.url()
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Ciclo 1")
  const cyclesCrumb = page
    .locator("[data-slot=page-header-crumbs]")
    .getByRole("link", { name: "Ciclos" })
  await expect(cyclesCrumb).toBeVisible()
  await cyclesCrumb.click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await gotoHydrated(page, firstCycleUrl)
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Ciclo 1")
  await expect(page.getByText("Nenhuma issue ainda")).toBeVisible()

  // Backlog → cycle promotes the issue to "A fazer" on the server.
  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-status").click()
  await page.getByRole("option", { name: "Backlog" }).click()
  await expect(page.getByTestId("picker-status")).toHaveText("Backlog")
  await page.getByTestId("picker-cycle").click()
  await page.getByRole("option", { name: /Ciclo 1/ }).click()
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")
  await expect(page.getByTestId("picker-status")).toHaveText("A fazer")

  // The cycle page lists the issue and counts it in the scope.
  await gotoHydrated(page, firstCycleUrl)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(page.getByTestId("cycle-progress-issues")).toHaveText("0/1")

  // The composer opened from the cycle page pre-selects this cycle.
  await page.getByRole("button", { name: "Nova issue" }).last().click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  // The cycle picker's trigger names the preselected cycle.
  await expect(composer.locator("#issue-cycle")).toHaveText(/Ciclo 1/)
  await composer.getByRole("textbox", { name: "Título" }).fill("Já no ciclo")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")

  // Completing rolls the open issues into the next cycle, created on demand.
  await gotoHydrated(page, firstCycleUrl)
  await expect(page.getByTestId("cycle-progress-issues")).toHaveText("0/2")
  await page.getByTestId("cycle-complete").click()
  const panel = page.getByTestId("cycle-complete-panel")
  await expect(panel).toContainText("Concluir o ciclo 1?")
  await panel.getByRole("radio", { name: "Mover para o próximo ciclo" }).check()
  await panel.getByTestId("cycle-complete-confirm").click()
  await expect(page).not.toHaveURL(firstCycleUrl)
  await expect(page).toHaveURL(cycleUrl)
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Ciclo 2")
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(page.getByTestId("cycle-progress-issues")).toHaveText("0/2")

  // The list shows the closed cycle as completed and the new one (the week
  // after the current one) as upcoming.
  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await expect(
    page.locator("[data-cycle-state=completed]", { hasText: "Ciclo 1" }),
  ).toBeVisible()
  await expect(
    page.locator("[data-cycle-state=upcoming]", { hasText: "Ciclo 2" }),
  ).toBeVisible()

  // The completed cycle no longer offers "Concluir ciclo".
  await gotoHydrated(page, firstCycleUrl)
  await expect(page.getByTestId("cycle-complete")).toHaveCount(0)
  await expect(page.getByText("Nenhuma issue ainda")).toBeVisible()
})

test("a lista agrupa por ciclo com o grupo do ciclo e Sem ciclo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Fora do ciclo")
  const inCycleUrl = await createIssue(page, "Dentro do ciclo")

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(cycleUrl)

  await gotoHydrated(page, inCycleUrl)
  await page.getByTestId("picker-cycle").click()
  await page.getByRole("option", { name: /Ciclo 1/ }).click()
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")

  await gotoHydrated(page, "/issues?group=cycle")
  const groups = page.getByTestId("issue-group")
  await expect(groups).toHaveCount(2)
  // Newest cycle first, issues outside any cycle last.
  await expect(groups.nth(0)).toContainText("Ciclo 1")
  await expect(groups.nth(0).locator('[data-slot="issue-row"]')).toHaveCount(1)
  await expect(groups.nth(0)).toContainText("PLA-2")
  await expect(groups.nth(1)).toContainText("Sem ciclo")
  await expect(groups.nth(1)).toContainText("PLA-1")

  // The group's `+` opens the composer with the cycle pre-selected.
  await groups.nth(0).hover()
  await groups
    .nth(0)
    .getByRole("button", { name: "Criar issue em Ciclo 1" })
    .click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(composer.locator("#issue-cycle")).toHaveText(/Ciclo 1/)
})

test("o + de um grupo de ciclo de outro time cria a issue nesse time e nesse ciclo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // A second team, so the shell's default team (PLA) is not the cycle's.
  await gotoHydrated(page, "/settings/teams")
  await page.getByRole("textbox", { name: "Nome do time" }).fill("Quality")
  await page.getByRole("textbox", { name: "Chave do time" }).fill("QA")
  await page.getByRole("button", { name: "Criar time" }).click()
  await expect(page.getByText("Time criado.")).toBeVisible()
  // The settings modal makes the app inert: close it before using the sidebar.
  await closeSettings(page)
  await expect(page).toHaveURL(/\/issues/)

  // The cycle belongs to QA; its page seeds the composer with that team.
  await page.getByRole("link", { name: "Ciclos" }).nth(1).click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(cycleUrl)
  // The page's own `+` is the last "Nova issue" button once the route rendered.
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Ciclo 1")
  await page.getByRole("button", { name: "Nova issue" }).last().click()
  const fromCycle = page.getByRole("dialog", { name: "Nova issue" })
  await fromCycle.getByRole("textbox", { name: "Título" }).fill("QA no ciclo")
  await fromCycle.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")
  // The key lives in the page header crumb since the detail got its header.
  await expect(page.getByRole("heading", { level: 1 })).toContainText("QA-1")

  // Grouped by cycle with no team filter, the group's `+` must carry the
  // cycle's team, not the shell's default.
  await gotoHydrated(page, "/issues?group=cycle")
  const group = page.getByTestId("issue-group").filter({ hasText: "Ciclo 1" })
  await expect(group).toContainText("QA-1")
  await group.hover()
  await group.getByRole("button", { name: "Criar issue em Ciclo 1" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(composer.locator("#issue-team")).toContainText("QA · Quality")
  await expect(composer.locator("#issue-cycle")).toHaveText(/Ciclo 1/)
  await composer.getByRole("textbox", { name: "Título" }).fill("Segunda do QA")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { level: 1 })).toContainText("QA-2")
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")
})

test("burn-up do ciclo ativo tem três linhas e o concluído mostra a taxa", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const issueUrl = await createIssue(page, "Fechar no ciclo")

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(cycleUrl)
  const cycleDetail = page.url()

  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-cycle").click()
  await page.getByRole("option", { name: /Ciclo 1/ }).click()
  await expect(page.getByTestId("picker-cycle")).toHaveText("Ciclo 1")
  await setStatus(page, "Em andamento")
  await setStatus(page, "Concluída")

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  const active = page.locator("[data-cycle-state=active]", {
    hasText: "Ciclo 1",
  })
  const chart = active.getByRole("img")
  const lines = chart.locator("polyline")
  await expect(lines).toHaveCount(3)
  // Scope, started, completed. Scope is foreground (readable on the panel
  // in both themes; Chromium serializes the preset's oklch token as is).
  // Started is dashed and painted under completed. Started is
  // status-progress (amber) and completed is status-done (green), not
  // primary. In dark the status tokens take their dark values.
  await expect(lines.nth(0)).toHaveCSS("stroke", "oklch(0.148 0.004 228.8)")
  await expect(lines.nth(1)).toHaveCSS("stroke", "oklch(0.64 0.17 62)")
  await expect(lines.nth(1)).toHaveAttribute("stroke-dasharray", "6 4")
  // Round caps paint the zero-length subpath of a one-day cycle.
  await expect(lines.nth(1)).toHaveAttribute("stroke-linecap", "round")
  await expect(lines.nth(2)).toHaveCSS("stroke", "oklch(0.55 0.145 148)")
  await expect(lines.nth(2)).not.toHaveAttribute("stroke-dasharray")
  await expect(
    active.locator("li", { hasText: "Escopo" }).locator("span"),
  ).toHaveCSS("background-color", "oklch(0.148 0.004 228.8)")
  await expect(
    active.locator("li", { hasText: "Iniciadas" }).locator("span"),
  ).toHaveCSS("border-top-style", "dashed")
  await expect(
    active.locator("li", { hasText: "Iniciadas" }).locator("span"),
  ).toHaveCSS("border-top-color", "oklch(0.64 0.17 62)")
  await expect(
    active.locator("li", { hasText: "Concluídas" }).locator("span"),
  ).toHaveCSS("background-color", "oklch(0.55 0.145 148)")
  await page.evaluate(() => {
    localStorage.removeItem("cinzel.theme")
    localStorage.setItem("planner.theme", "dark")
  })
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.locator("html")).toHaveClass(/dark/)
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("cinzel.theme")))
    .toBe("dark")
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("planner.theme")))
    .toBeNull()
  await page.evaluate(() => {
    localStorage.setItem("cinzel.theme", "dark")
    window.dispatchEvent(new Event("cinzel-theme"))
  })
  await expect(page.locator("html")).toHaveClass(/dark/)
  await expect(lines.nth(0)).toHaveCSS("stroke", "oklch(0.987 0.002 197.1)")
  await expect(
    active.locator("li", { hasText: "Escopo" }).locator("span"),
  ).toHaveCSS("background-color", "oklch(0.987 0.002 197.1)")
  await expect(lines.nth(1)).toHaveCSS("stroke", "oklch(0.769 0.188 70.08)")
  await expect(lines.nth(2)).toHaveCSS("stroke", "oklch(0.765 0.177 152)")
  await page.evaluate(() => {
    localStorage.setItem("cinzel.theme", "light")
    window.dispatchEvent(new Event("cinzel-theme"))
  })
  await expect(page.locator("html")).not.toHaveClass(/dark/)
  await expect(chart).toHaveAttribute(
    "aria-label",
    /escopo 1, iniciadas 1, concluídas 1/,
  )
  await expect(
    page.locator("[data-cycle-state=upcoming] [data-testid=cycle-burnup]"),
  ).toHaveCount(0)

  for (const viewport of [
    { height: 800, width: 1280 },
    { height: 844, width: 390 },
  ]) {
    await page.setViewportSize(viewport)
    const fits = await page.evaluate(() => {
      const main = document.querySelector("main")
      return main !== null && main.scrollWidth <= main.clientWidth
    })
    expect(fits, `${viewport.width}px`).toBe(true)
  }
  await page.setViewportSize({ height: 800, width: 1280 })

  await gotoHydrated(page, cycleDetail)
  await expect(
    page.getByTestId("cycle-burnup").locator("polyline"),
  ).toHaveCount(3)
  await expect(page.getByTestId("cycle-success-badge")).toContainText("%")
  await expect(page.getByTestId("cycle-progress-issues")).toHaveText("1/1")
  for (const viewport of [
    { height: 800, width: 1280 },
    { height: 844, width: 390 },
  ]) {
    await page.setViewportSize(viewport)
    const fits = await page.evaluate(() => {
      const main = document.querySelector("main")
      return main !== null && main.scrollWidth <= main.clientWidth
    })
    expect(fits, `detail ${viewport.width}px`).toBe(true)
  }
  await page.setViewportSize({ height: 800, width: 1280 })
  await page.getByTestId("cycle-complete").click()
  const panel = page.getByTestId("cycle-complete-panel")
  await panel.getByRole("radio", { name: "Devolver ao backlog" }).check()
  await panel.getByTestId("cycle-complete-confirm").click()
  // Backlog keeps the member on this cycle; only "próximo ciclo" navigates away.
  await expect(page.getByTestId("cycle-complete")).toHaveCount(0)

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  const completed = page.locator("[data-cycle-state=completed]", {
    hasText: "Ciclo 1",
  })
  await expect(completed.getByTestId("cycle-success-badge")).toContainText("%")
  await expect(completed.getByTestId("cycle-success-badge")).toContainText(
    "sucesso",
  )
  await expect(completed).toContainText("1/1")
})

/** Commits one ISO day through the cycle create date popover. */
async function applyCycleDate(
  page: Page,
  trigger: string,
  field: string,
  iso: string,
) {
  await page.locator(trigger).click()
  const input = page.getByTestId(field)
  await expect(input).toBeVisible()
  await input.fill(iso)
  await input.press("Enter")
  await expect(input).toBeHidden()
}

test("ciclo concluído no passado mostra a taxa viva quando a série não tem escopo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByRole("button", { name: "Novo ciclo" }).click()
  const form = page.getByTestId("cycle-create-form")
  await form.locator("#create-cycle-name").fill("Agosto")
  await applyCycleDate(
    page,
    "#create-cycle-start",
    "create-cycle-start-input",
    "2026-08-03",
  )
  await applyCycleDate(
    page,
    "#create-cycle-end",
    "create-cycle-end-input",
    "2026-08-09",
  )
  await form.getByRole("button", { name: "Novo ciclo" }).click()
  await expect(page).toHaveURL(cycleUrl)
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Agosto")

  const issueUrl = await createIssue(page, "Fechada depois do ciclo")
  await gotoHydrated(page, issueUrl)
  await page.getByTestId("picker-cycle").click()
  await page.getByRole("option", { name: /Agosto/ }).click()
  await expect(page.getByTestId("picker-cycle")).toContainText("Agosto")
  await setStatus(page, "Em andamento")
  await setStatus(page, "Concluída")

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await page.getByRole("link", { name: /Agosto/ }).click()
  await expect(page).toHaveURL(cycleUrl)
  await page.getByTestId("cycle-complete").click()
  const panel = page.getByTestId("cycle-complete-panel")
  await panel.getByRole("radio", { name: "Devolver ao backlog" }).check()
  await panel.getByTestId("cycle-complete-confirm").click()
  await expect(page.getByTestId("cycle-complete")).toHaveCount(0)
  // The issue was finished after the cycle window, so the series rate is
  // null. Detail and list must both show the live 1/1 and the live rate.
  await expect(page.getByTestId("cycle-progress-issues")).toHaveText("1/1")
  const detailBadge = page.getByTestId("cycle-success-badge")
  await expect(detailBadge).toContainText(/\d+\s*%/)
  await expect(detailBadge).not.toContainText("Sem taxa de sucesso")
  const detailRate = await detailBadge.innerText()

  await page.getByRole("link", { name: "Ciclos" }).first().click()
  const completed = page.locator("[data-cycle-state=completed]", {
    hasText: "Agosto",
  })
  const badge = completed.getByTestId("cycle-success-badge")
  await expect(badge).toHaveText(detailRate)
  await expect(badge).not.toContainText("Sem taxa de sucesso")
  await expect(completed).toContainText("1/1")
})
