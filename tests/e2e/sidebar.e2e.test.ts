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
    .fill(`sidebar-${suffix}@example.com`)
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
    .fill("Acme Sidebar")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

function sidebar(page: Page) {
  return page.locator('[data-slot="sidebar"]').first()
}

function serverFnName(url: string) {
  const id = url.split("/_serverFn/")[1]?.split("?")[0]
  if (!id) return ""
  try {
    const json = Buffer.from(
      id.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8")
    return (JSON.parse(json) as { export?: string }).export ?? ""
  } catch {
    return ""
  }
}

function preferenceWrite(page: Page, key: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.ok() &&
      serverFnName(response.url()).startsWith("setPreferenceFn") &&
      (response.request().postData() ?? "").includes(key),
  )
}

test("recolhe, redimensiona e restaura a sidebar", async ({ page }) => {
  await signUpWithWorkspace(page)
  const panel = sidebar(page)

  // sidebar-07's default variant separates the sidebar from the content with
  // the container's 1px right border (no inset panel beside it). Tailwind's
  // preflight gives every element `border-style: solid` with a zero width,
  // so the width is what tells the border apart.
  expect(
    await panel
      .locator('[data-slot="sidebar-container"]')
      .evaluate((element) => getComputedStyle(element).borderRightWidth),
  ).toBe("1px")

  // sidebar-07: the trigger sits in the page header, in front of the
  // breadcrumb, outside the sidebar; its name follows the state.
  const trigger = page.getByTestId("sidebar-collapse-toggle")
  await expect(trigger).toHaveAccessibleName("Recolher barra lateral")
  await expect(panel.getByTestId("sidebar-collapse-toggle")).toHaveCount(0)
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    trigger.click(),
  ])
  await expect(panel).toHaveAttribute("data-state", "collapsed")
  // The rail is `--sidebar-width-icon` (48px) wide; the default variant adds
  // no gutter around it (the inset variant's 16px is gone).
  await expect(panel.locator("xpath=..")).toHaveCSS(
    "--sidebar-width-icon",
    "48px",
  )
  await expect(panel).toHaveCSS("width", "48px")
  // Focus stays on the trigger, which now offers to expand.
  await expect(trigger).toHaveAccessibleName("Expandir barra lateral")
  await expect(trigger).toBeFocused()

  for (const label of [
    "Inbox",
    "Minhas issues",
    "Todas as issues",
    "Quadro",
    "Iniciativas",
    "Projetos",
    "Documentos",
    "Atividade",
    "Views",
  ]) {
    await expect(panel.getByRole("link", { name: label })).toBeVisible()
  }
  const teamLink = panel.getByRole("link", { name: /·/ })
  await expect(teamLink).toHaveCount(1)
  // The rail names the team through its tooltip, not a native `title`.
  await expect(teamLink).not.toHaveAttribute("title")
  await expect(teamLink.locator('[data-slot="team-glyph"]')).toHaveAttribute(
    "data-icon",
    /^(box|bug|code|flask|palette|rocket|shield|users)$/,
  )
  await expect(teamLink.locator('[data-slot="team-glyph"]')).toHaveAttribute(
    "data-color",
    /^(red|orange|amber|green|teal|cyan|blue|indigo|violet|plum|pink|gray)$/,
  )
  await expect(panel.getByTestId("sidebar-workspace")).toHaveCount(0)
  await expect(panel.getByTestId("sidebar-favorites")).toHaveCount(0)
  await expect(panel.getByTestId("sidebar-teams")).toHaveCount(0)

  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    trigger.click(),
  ])
  await expect(panel).toHaveAttribute("data-state", "expanded")
  await expect(trigger).toHaveAccessibleName("Recolher barra lateral")
  await expect(trigger).toBeFocused()
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    trigger.click(),
  ])
  await expect(panel).toHaveAttribute("data-state", "collapsed")

  const collapsedResponse = await page.reload({ waitUntil: "domcontentloaded" })
  const collapsedHtml = await collapsedResponse?.text()
  expect(collapsedHtml).toMatch(
    /data-state="collapsed"[^>]*data-collapsible="icon"[^>]*data-slot="sidebar"/,
  )
  expect(collapsedHtml).toMatch(
    /data-slot="sidebar-wrapper"[^>]*--sidebar-width-icon:\s*48px/,
  )
  await page.locator("html[data-hydrated]").waitFor()
  await expect(panel).toHaveAttribute("data-state", "collapsed")

  await page.keyboard.press("[")
  await expect(panel).toHaveAttribute("data-state", "expanded")
  await expect(panel).toHaveCSS("width", "220px")

  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    page.keyboard.press("Control+b"),
  ])
  await expect(panel).toHaveAttribute("data-state", "collapsed")
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    page.keyboard.press("["),
  ])
  await expect(panel).toHaveAttribute("data-state", "expanded")

  await page.getByTestId("header-search").click()
  const query = page.getByRole("combobox")
  await expect(query).toBeFocused()
  await page.keyboard.press("[")
  await expect(query).toHaveValue("[")
  await page.keyboard.press("Control+b")
  await expect(panel).toHaveAttribute("data-state", "expanded")
  await page.keyboard.press("Escape")
  // The dialog fades out before it unmounts; its overlay would swallow the
  // drag below until it is gone.
  await expect(page.getByRole("dialog")).toHaveCount(0)

  const handle = panel.getByRole("separator", {
    name: "Redimensionar barra lateral",
  })
  await expect(handle).toHaveAttribute("aria-orientation", "vertical")
  await expect(handle).toHaveAttribute("aria-valuemin", "200")
  await expect(handle).toHaveAttribute("aria-valuemax", "400")
  await expect(handle).toHaveAttribute("aria-valuenow", "220")
  const box = await handle.boundingBox()
  if (!box) throw new Error("Sidebar resize handle is not visible")
  const startX = box.x + box.width / 2
  const startY = box.y + 100
  await Promise.all([
    preferenceWrite(page, "sidebar.width"),
    (async () => {
      await page.mouse.move(startX, startY)
      await page.mouse.down()
      await page.mouse.move(startX + 80, startY, { steps: 4 })
      await page.mouse.up()
    })(),
  ])
  await expect(panel).toHaveCSS("width", "300px")
  await expect(handle).toHaveAttribute("aria-valuenow", "300")

  await Promise.all([preferenceWrite(page, "sidebar.width"), handle.dblclick()])
  await expect(panel).toHaveCSS("width", "220px")
  await expect(handle).toHaveAttribute("aria-valuenow", "220")

  const widthResponse = await page.reload({ waitUntil: "domcontentloaded" })
  const widthHtml = await widthResponse?.text()
  expect(widthHtml).toMatch(
    /data-slot="sidebar-wrapper"[^>]*--sidebar-width:\s*220px/,
  )
  await page.locator("html[data-hydrated]").waitFor()
  await expect(panel).toHaveCSS("width", "220px")
  await expect(panel).toHaveAttribute("data-state", "expanded")
})

test("arrastar o handle da trilha recolhida expande a sidebar e persiste", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const panel = sidebar(page)
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    page.getByTestId("sidebar-collapse-toggle").click(),
  ])
  await expect(panel).toHaveAttribute("data-state", "collapsed")
  await expect(panel).toHaveCSS("width", "48px")

  // The handle stays on the rail's edge (hidden from the accessibility tree,
  // as the keyboard keeps today's behavior) and drags the sidebar open.
  const handle = page.getByTestId("sidebar-resize-handle")
  await expect(handle).toBeVisible()
  const box = await handle.boundingBox()
  if (!box) throw new Error("Sidebar resize handle is not visible")
  const startX = box.x + box.width / 2
  const startY = box.y + 100
  await page.mouse.move(startX, startY)
  await page.mouse.down()

  // A short drag stays below the collapse threshold: still the rail.
  await page.mouse.move(startX + 40, startY, { steps: 4 })
  await expect(panel).toHaveAttribute("data-state", "collapsed")
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    (async () => {
      await page.mouse.move(startX + 200, startY, { steps: 6 })
      await page.mouse.up()
    })(),
  ])
  await expect(panel).toHaveAttribute("data-state", "expanded")
  await expect(panel).toHaveCSS("width", "248px")

  await page.reload({ waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
  await expect(panel).toHaveAttribute("data-state", "expanded")
  await expect(panel).toHaveCSS("width", "248px")
})

test("soltar o handle da trilha antes do limiar a mantém recolhida", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const panel = sidebar(page)
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    page.getByTestId("sidebar-collapse-toggle").click(),
  ])
  await expect(panel).toHaveAttribute("data-state", "collapsed")
  // The rail animates to 48px; measure the handle once it has settled.
  await expect(panel).toHaveCSS("width", "48px")

  const handle = page.getByTestId("sidebar-resize-handle")
  const box = await handle.boundingBox()
  if (!box) throw new Error("Sidebar resize handle is not visible")
  const startX = box.x + box.width / 2
  const startY = box.y + 100
  const writes: string[] = []
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      serverFnName(request.url()).startsWith("setPreferenceFn")
    )
      writes.push(request.postData() ?? "")
  })
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  // The drag really started: a release without it would prove nothing.
  await expect(handle).toHaveAttribute("data-dragging", "")
  await page.mouse.move(startX + 60, startY, { steps: 4 })
  await page.mouse.up()
  await expect(handle).not.toHaveAttribute("data-dragging")
  await expect(panel).toHaveAttribute("data-state", "collapsed")
  await expect(panel).toHaveCSS("width", "48px")
  // The rail's own 48px is never stored as the sidebar width: a short drag
  // writes nothing (the commit repeats the stored values). Negative check:
  // give a wrong write time to leave the page.
  await page.waitForTimeout(500)
  expect(writes).toEqual([])

  // The stored width survives: the toggle opens at the default 220px.
  await page.getByTestId("sidebar-collapse-toggle").click()
  await expect(panel).toHaveAttribute("data-state", "expanded")
  await expect(panel).toHaveCSS("width", "220px")
})

test("os ícones da sidebar sobrevivem a recolher e expandir um time", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/issues")
  const team = sidebar(page).getByTestId("sidebar-team").first()
  // The team row's toggle comes first; nested sections (Ciclos) have
  // their own collapse buttons further down.
  const toggle = team
    .getByRole("button", { name: /^(Recolher|Expandir) / })
    .first()

  // Every icon carries geometry: inline children or a `<use>` instance.
  const emptyIcons = () =>
    sidebar(page).evaluate(
      (root) =>
        [...root.querySelectorAll("svg")].filter(
          (svg) => svg.childElementCount === 0,
        ).length,
    )
  expect(await emptyIcons()).toBe(0)
  for (let round = 0; round < 3; round++) {
    await toggle.click()
    await toggle.click()
    expect(await emptyIcons()).toBe(0)
  }
  await expect(team.getByTestId("sidebar-team-intakes")).toBeVisible()
})

test("o fundo de hover cobre a linha inteira sobre o chevron, que segue na coluna dos times", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const team = sidebar(page).getByTestId("sidebar-team").first()
  const teamLink = team.locator(':scope > [data-slot="sidebar-menu-button"]')
  const teamChevron = team.locator(':scope > [data-slot="sidebar-menu-action"]')
  if ((await team.getAttribute("data-collapsed")) !== null) {
    await teamChevron.click()
  }
  const cycles = team.getByTestId("sidebar-team-cycles")
  const cyclesLink = cycles.locator(
    ':scope > [data-slot="sidebar-menu-sub-button"]',
  )
  const cyclesChevron = cycles.locator(
    ':scope > [data-slot="sidebar-menu-action"]',
  )
  const issuesLink = team
    .locator('[data-slot="sidebar-menu-sub-item"]')
    .first()
    .locator('[data-slot="sidebar-menu-sub-button"]')
  await expect(cyclesLink).toBeVisible()

  const background = (locator: typeof teamLink) =>
    locator.evaluate((el) => getComputedStyle(el).backgroundColor)
  const resting = await background(cyclesLink)

  // The pointer on a row's chevron keeps the row's own hover background.
  await teamChevron.hover()
  await expect.poll(() => background(teamLink)).not.toBe(resting)
  await cyclesChevron.hover()
  await expect.poll(() => background(cyclesLink)).not.toBe(resting)
  await expect.poll(() => background(teamLink)).toBe(resting)

  const teamLinkBox = await teamLink.boundingBox()
  const teamChevronBox = await teamChevron.boundingBox()
  const cyclesLinkBox = await cyclesLink.boundingBox()
  const cyclesChevronBox = await cyclesChevron.boundingBox()
  const issuesLinkBox = await issuesLink.boundingBox()
  if (
    !teamLinkBox ||
    !teamChevronBox ||
    !cyclesLinkBox ||
    !cyclesChevronBox ||
    !issuesLinkBox
  ) {
    throw new Error("sidebar rows are not laid out")
  }
  const right = (box: { x: number; width: number }) => box.x + box.width
  const centerX = (box: { x: number; width: number }) => box.x + box.width / 2
  // The Cycles row's background reaches past its chevron, like the team row.
  expect(right(cyclesLinkBox)).toBeGreaterThanOrEqual(right(cyclesChevronBox))
  expect(
    Math.abs(right(cyclesLinkBox) - right(teamLinkBox)),
  ).toBeLessThanOrEqual(1)
  // Every sub-row ends where the Cycles row ends.
  expect(
    Math.abs(right(issuesLinkBox) - right(cyclesLinkBox)),
  ).toBeLessThanOrEqual(1)
  // Both chevrons stay in one column.
  expect(
    Math.abs(centerX(cyclesChevronBox) - centerX(teamChevronBox)),
  ).toBeLessThanOrEqual(1)
})

test("trocar para o quadro mantém o item atual do menu", async ({ page }) => {
  await signUpWithWorkspace(page)
  const nav = sidebar(page)
  const team = nav.getByTestId("sidebar-team").first()
  const teamIssues = team.getByRole("link", { name: "Issues", exact: true })
  const allIssues = nav.getByRole("link", {
    name: "Todas as issues",
    exact: true,
  })
  const workspaceBoard = nav.getByRole("link", { name: "Quadro", exact: true })
  const headerActions = page.locator('[data-slot="page-header-actions"]')
  const boardIcon = headerActions.getByRole("button", { name: "Quadro" })
  const listIcon = headerActions.getByRole("button", {
    name: "Lista",
    exact: true,
  })
  const items = [teamIssues, allIssues, workspaceBoard]
  const expectOnlyActive = async (active: (typeof items)[number]) => {
    for (const item of items) {
      if (item === active) await expect(item).toHaveAttribute("data-active")
      else await expect(item).not.toHaveAttribute("data-active")
    }
  }
  const search = () => new URL(page.url()).searchParams
  const reload = async () => {
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.locator("html[data-hydrated]").waitFor()
  }

  // In a team, the header icon only changes the view.
  await team.getByRole("link", { name: /·/ }).click()
  await expect(page).toHaveURL(/\/issues\?team=/)
  const teamId = search().get("team")
  await expectOnlyActive(teamIssues)
  await boardIcon.click()
  await expect(page).toHaveURL(/\/board\?.*layout=board/)
  expect(search().get("team")).toBe(teamId)
  await expectOnlyActive(teamIssues)
  await reload()
  await expectOnlyActive(teamIssues)

  // The board's own controls rewrite the query and keep the view.
  await page.getByTestId("issue-filters-trigger").click()
  await page
    .getByRole("menu", { name: "Adicionar filtro" })
    .getByRole("menuitem", { name: "Prioridade" })
    .click()
  await page.getByRole("menuitemcheckbox", { name: "Alta" }).click()
  await expect(page).toHaveURL(/priority=high/)
  await page.keyboard.press("Escape")
  await expect(page).toHaveURL(/layout=board/)
  await expectOnlyActive(teamIssues)

  // Back on the list, the filter stays and the marker goes.
  await listIcon.click()
  await expect(page).toHaveURL(/\/issues\?/)
  expect(search().get("priority")).toBe("high")
  expect(search().has("layout")).toBe(false)
  await expectOnlyActive(teamIssues)

  // The icon keeps the query, as the display menu's tab does.
  await boardIcon.click()
  await expect(page).toHaveURL(/\/board\?/)
  expect(search().get("priority")).toBe("high")
  expect(search().get("team")).toBe(teamId)
  await expectOnlyActive(teamIssues)

  // Clearing the filters on the board leaves the view alone too.
  await page.getByRole("button", { name: "Limpar filtros" }).click()
  await expect(page).not.toHaveURL(/priority=/)
  expect(search().get("layout")).toBe("board")
  expect(search().get("team")).toBe(teamId)
  await expectOnlyActive(teamIssues)

  await listIcon.click()
  await expect(page).toHaveURL(/\/issues\?/)
  await page.getByTestId("issue-display-trigger").click()
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("tab", { name: "Quadro" })
    .click()
  await expect(page).toHaveURL(/\/board\?.*layout=board/)
  await page.keyboard.press("Escape")
  await expectOnlyActive(teamIssues)

  // All issues is the same: no team, and the menu stays where it was.
  await allIssues.click()
  await expect(page).toHaveURL(/\/issues$/)
  await expectOnlyActive(allIssues)
  await boardIcon.click()
  await expect(page).toHaveURL(/\/board\?layout=board$/)
  expect(search().has("team")).toBe(false)
  await expectOnlyActive(allIssues)

  // Neither toggle takes the trash along: a board of trashed cards has no
  // move to offer.
  await gotoHydrated(page, `/issues?team=${teamId}&deleted=true`)
  await boardIcon.click()
  await expect(page).toHaveURL(/\/board\?.*layout=board/)
  expect(search().has("deleted")).toBe(false)
  await gotoHydrated(page, `/issues?team=${teamId}&deleted=true`)
  await page.getByTestId("issue-display-trigger").click()
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("tab", { name: "Quadro" })
    .click()
  await expect(page).toHaveURL(/\/board\?.*layout=board/)
  expect(search().has("deleted")).toBe(false)
  await page.keyboard.press("Escape")

  // The menu's own Quadro stays a destination of its own.
  await workspaceBoard.click()
  await expect(page).toHaveURL(/\/board\?team=/)
  expect(search().has("layout")).toBe(false)
  await expectOnlyActive(workspaceBoard)
  await reload()
  await expectOnlyActive(workspaceBoard)
})
