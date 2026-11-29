import { expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `${prefix}-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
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
}

async function createWorkspace(page: Page, name: string) {
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Creates through the composer from the list; lands on the detail. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

function row(page: Page, key: string) {
  return page.locator(`[data-slot="issue-row"]`, {
    has: page.getByText(key, { exact: true }),
  })
}

/** Assigns one issue through the selection bar, from the list. */
async function assignFromList(page: Page, key: string, member: string) {
  await checkAndConfirm(
    page.getByRole("checkbox", { name: `Selecionar ${key}`, exact: true }),
  )
  const bar = page.getByTestId("selection-bar")
  await bar.getByRole("button", { name: "Responsável", exact: true }).click()
  await page
    .getByRole("menu", { name: "Responsável" })
    .getByRole("menuitem", { name: member })
    .click()
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "1 issues atualizadas.",
  )
  // The picker's menu fades out after the pick; Escape (and the page
  // shortcuts) only reach the page once it is gone.
  await expect(page.getByRole("menu", { name: "Responsável" })).toBeHidden()
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("selection-bar")).toHaveCount(0)
}

/** Opens "Salvar view" from the toolbar and submits it. */
async function saveView(
  page: Page,
  input: { name: string; visibility: "Pessoal" | "Time" | "Workspace" },
) {
  // The view page carries the same trigger labelled "Duplicar view" and stays
  // mounted for a few ms after the router commits the list URL; wait for the
  // list's trigger before opening the popover, or the click lands on the
  // outgoing tree. The trigger is icon-only, so the name is the
  // `aria-label` (same as the tooltip), not visible text.
  const trigger = page.getByTestId("save-view-trigger")
  await expect(trigger).toHaveAccessibleName("Salvar view")
  await trigger.click()
  const dialog = page.getByRole("dialog", { name: /Salvar/ })
  await dialog.getByRole("textbox", { name: "Nome" }).fill(input.name)
  await dialog.getByRole("button", { name: "Visibilidade" }).click()
  // The picker's popover is portaled: its options live in their own
  // "Visibilidade" dialog, not inside the "Salvar view" one.
  await page
    .getByRole("dialog", { name: "Visibilidade" })
    .getByRole("option", { exact: true, name: input.visibility })
    .click()
  await dialog.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: input.name })).toBeVisible()
  return page.url()
}

/** The team's own views, listed under the team in the sidebar tree. */
function sidebarTeamViews(page: Page) {
  return page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByTestId("sidebar-team")
    .locator('[data-testid="sidebar-view"]')
}

/** Opens the views index through the sidebar entry and returns its root. */
async function openViewsIndex(page: Page) {
  await page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByRole("link", { exact: true, name: "Views" })
    .click()
  await expect(page).toHaveURL(/\/views$/)
  const index = page.getByTestId("views-index")
  await expect(index).toBeVisible()
  return index
}

/** The favorites bar in the app footer (the sidebar has no such section). */
function footerFavorites(page: Page) {
  return page.getByTestId("favorites-bar")
}

test("salva uma lista filtrada como view de time, favorita, reabre pela sidebar e atualiza", async ({
  page,
}) => {
  await activateAccount(page, "Dona", uniqueEmail("dona"))
  await createWorkspace(page, "Acme Views")
  await createIssue(page, "Minha issue")
  await createIssue(page, "Issue solta")

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await assignFromList(page, "PLA-1", "Dona")

  // `F` → assignee = me: one row left, the filter in the URL.
  await page.keyboard.press("f")
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Responsável" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Responsável" })
      .getByRole("menuitemcheckbox", { name: /^Eu/ }),
  )
  await expect(page).toHaveURL(/assignee=me/)
  await page.keyboard.press("Escape")
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)

  // Saved as a team view: the page reproduces the filter, the sidebar lists it.
  const viewUrl = await saveView(page, {
    name: "Minhas da Platform",
    visibility: "Time",
  })
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)
  await expect(page.getByTestId("issue-filter-chips")).toContainText("Eu")
  const viewLink = sidebarTeamViews(page).filter({
    hasText: "Minhas da Platform",
  })
  await expect(viewLink).toBeVisible()
  await expect(viewLink).toHaveAttribute("data-visibility", "team")
  await expect(
    footerFavorites(page).getByRole("link", { name: "Minhas da Platform" }),
  ).toHaveCount(0)

  // Favorite: the view becomes a chip in the footer bar, and the sidebar has
  // no "Favoritos" section any more.
  await page.getByTestId("view-favorite").click()
  await expect(page.getByTestId("view-favorite")).toHaveAccessibleName(
    "Remover dos favoritos",
  )
  await expect(
    footerFavorites(page).getByRole("link", { name: "Minhas da Platform" }),
  ).toBeVisible()
  await expect(page.getByTestId("sidebar-favorites")).toHaveCount(0)
  // A favorite team view stays under its team as well.
  await expect(viewLink).toBeVisible()

  // From the plain list, the sidebar entry reopens the view with its filter.
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(row(page, "PLA-2")).toBeVisible()
  await footerFavorites(page)
    .getByRole("link", { name: "Minhas da Platform" })
    .click()
  await expect(page).toHaveURL(viewUrl)
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toHaveCount(0)

  // Touching a filter is an override: the URL carries the whole query, the
  // page flags the difference, and "Atualizar view" persists it.
  await page
    .getByTestId("issue-filter-chips")
    .getByRole("button", { name: "Remover filtro Responsável" })
    .click()
  await expect(page).toHaveURL(/layout=list/)
  await expect(row(page, "PLA-2")).toBeVisible()
  await expect(page.getByTestId("view-dirty")).toBeVisible()
  await page.getByTestId("view-update").click()
  await expect(page.getByText("View atualizada")).toBeVisible()
  await expect(page).toHaveURL(viewUrl)
  await expect(page.getByTestId("view-dirty")).toHaveCount(0)
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(row(page, "PLA-1")).toBeVisible()
  await expect(row(page, "PLA-2")).toBeVisible()

  // The saved layout drives the page: board columns instead of rows. The
  // layout tabs are a roving tablist: only the selected tab is a tab stop
  // and the arrow keys move focus and activate in one step.
  await page.keyboard.press("Shift+V")
  const layoutTabs = page.getByRole("menu", { name: "Exibição" })
  await expect(
    layoutTabs.getByRole("tab", { name: "Lista", selected: true }),
  ).toHaveAttribute("tabindex", "0")
  await expect(
    layoutTabs.getByRole("tab", { name: "Quadro", selected: false }),
  ).toHaveAttribute("tabindex", "-1")
  await layoutTabs.getByRole("tab", { name: "Lista" }).focus()
  await page.keyboard.press("ArrowRight")
  await expect(
    layoutTabs.getByRole("tab", { name: "Quadro", selected: true }),
  ).toBeFocused()
  await expect(page).toHaveURL(/layout=board/)
  await expect(page.locator('[data-slot="board-column"]').first()).toBeVisible()
  await page.keyboard.press("Escape")
  await page.getByTestId("view-update").click()
  await expect(page.getByText("View atualizada")).toBeVisible()
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.locator('[data-slot="board-column"]').first()).toBeVisible()
  await expect(page.locator('[data-slot="issue-row"]')).toHaveCount(0)
})

test("view pessoal fica invisível para outro membro; membro não apaga a view do time", async ({
  browser,
  page,
}) => {
  const memberEmail = uniqueEmail("membro")
  await activateAccount(page, "Dona", uniqueEmail("dona"))
  await createWorkspace(page, "Acme Views")
  await createIssue(page, "Alguma issue")

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await saveView(page, { name: "Da equipe", visibility: "Time" })
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  const personalUrl = await saveView(page, {
    name: "Só minha",
    visibility: "Pessoal",
  })
  // Personal views live in the index (group "Pessoais"), not in the tree.
  await expect(
    sidebarTeamViews(page).filter({ hasText: "Só minha" }),
  ).toHaveCount(0)
  const ownerIndex = await openViewsIndex(page)
  await expect(
    ownerIndex
      .getByTestId("views-group-personal")
      .getByRole("link", { name: "Só minha" }),
  ).toBeVisible()
  await expect(
    ownerIndex
      .getByTestId("views-group-team")
      .getByRole("link", { name: "Da equipe" }),
  ).toBeVisible()

  // A member joins by invite.
  await gotoHydrated(page, "/settings/members")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(memberEmail)
  await panel.getByRole("button", { exact: true, name: "Papel" }).click()
  // The picker's list is portaled to <body>, outside the panel.
  await page.getByRole("option", { exact: true, name: "Membro" }).click()
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )

  const memberContext = await browser.newContext({ locale: "pt-BR" })
  const memberPage = await memberContext.newPage()
  await activateAccount(memberPage, "Membro", memberEmail)
  await expect(memberPage).toHaveURL(/\/issues$/)

  // The team view is listed under the team and in the index; the owner's
  // personal one is in neither, nor reachable by id.
  await expect(
    sidebarTeamViews(memberPage).filter({ hasText: "Da equipe" }),
  ).toBeVisible()
  const memberIndex = await openViewsIndex(memberPage)
  await expect(
    memberIndex.getByRole("link", { name: "Da equipe" }),
  ).toBeVisible()
  await expect(memberIndex.getByRole("link", { name: "Só minha" })).toHaveCount(
    0,
  )
  await memberPage.goto(personalUrl)
  await memberPage.locator("html[data-hydrated]").waitFor()
  await expect(memberPage.getByRole("alert")).toHaveText("View não encontrada")

  // On the team view a member reads, favorites and duplicates; no delete.
  await sidebarTeamViews(memberPage).filter({ hasText: "Da equipe" }).click()
  await expect(
    memberPage.getByRole("heading", { name: "Da equipe" }),
  ).toBeVisible()
  await expect(memberPage.getByTestId("view-favorite")).toBeVisible()
  await expect(
    memberPage.getByTestId("save-view-trigger"),
  ).toHaveAccessibleName("Duplicar view")
  await expect(memberPage.getByTestId("view-delete")).toHaveCount(0)

  // The unread badge follows the inbox: an assignment lights it, reading clears it.
  await expect(memberPage.getByTestId("inbox-badge")).toHaveCount(0)
  await gotoHydrated(page, "/issues")
  await assignFromList(page, "PLA-1", "Membro")
  await gotoHydrated(memberPage, "/issues")
  const badge = memberPage.getByTestId("inbox-badge")
  await expect(badge).toHaveText("1")
  await expect(badge).toHaveAttribute("aria-label", "1 notificações não lidas")
  await memberPage.getByRole("link", { name: "Inbox" }).click()
  await memberPage
    .getByRole("button", { name: "Marcar todas como lidas" })
    .click()
  await expect(memberPage.getByTestId("inbox-badge")).toHaveCount(0)
  await memberContext.close()

  // The owner deletes the personal view: two steps, then back to the list.
  await gotoHydrated(page, personalUrl)
  await page.getByTestId("view-delete").click()
  await page.getByTestId("view-delete-confirm").click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(
    sidebarTeamViews(page).filter({ hasText: "Da equipe" }),
  ).toBeVisible()
  const afterDelete = await openViewsIndex(page)
  await expect(afterDelete.getByRole("link", { name: "Só minha" })).toHaveCount(
    0,
  )
  await expect(
    afterDelete.getByRole("link", { name: "Da equipe" }),
  ).toBeVisible()
})

test("quadro da view esconde canceladas atrás do toggle sem tocar na query salva; F abre filtros no quadro", async ({
  page,
}) => {
  await activateAccount(page, "Dona", uniqueEmail("dona"))
  await createWorkspace(page, "Acme Views")
  await createIssue(page, "Fica")
  await createIssue(page, "Vai ser cancelada")

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  const viewUrl = await saveView(page, {
    name: "Quadro",
    visibility: "Workspace",
  })

  // Saved as a board, with no status filter at all.
  await page.keyboard.press("Shift+V")
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("tab", { name: "Quadro", selected: false })
    .click()
  await page.keyboard.press("Escape")
  await page.getByTestId("view-update").click()
  await expect(page.getByText("View atualizada")).toBeVisible()
  await expect(page).toHaveURL(viewUrl)
  const column = (id: string) =>
    page.locator(`[data-slot="board-column"][data-column-id="${id}"]`)
  await expect(column("todo")).toContainText("PLA-2")
  await expect(column("canceled")).toHaveCount(0)

  // Cancel one issue from the list, then reopen the view from the sidebar.
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await checkAndConfirm(
    page.getByRole("checkbox", { name: "Selecionar PLA-2", exact: true }),
  )
  await page
    .getByTestId("selection-bar")
    .getByRole("button", { name: "Status", exact: true })
    .click()
  await page
    .getByRole("menu", { name: "Status" })
    .getByRole("menuitem", { name: "Cancelada" })
    .click()
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "1 issues atualizadas.",
  )
  await page.keyboard.press("Escape")
  // A workspace view is reached through the index.
  const index = await openViewsIndex(page)
  await index
    .getByTestId("views-group-workspace")
    .getByRole("link", { name: "Quadro" })
    .click()
  await expect(page).toHaveURL(viewUrl)
  await expect(column("todo")).toContainText("PLA-1")
  await expect(page.getByText("PLA-2")).toHaveCount(0)

  // The toggle reveals the column; the URL and the saved query stay as they were.
  const toggle = page.getByTestId("board-toggle-canceled")
  await expect(toggle).toHaveText(/Mostrar canceladas\s*1/)
  await toggle.click()
  await expect(column("canceled")).toContainText("PLA-2")
  await expect(toggle).toHaveText("Ocultar canceladas")
  await expect(page).toHaveURL(viewUrl)
  await expect(page.getByTestId("view-dirty")).toHaveCount(0)
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(column("todo")).toContainText("PLA-1")
  await expect(column("canceled")).toHaveCount(0)

  // The widest toolbar there is (filters, display, canceled toggle,
  // unfavorite, duplicate, delete) must fit beside the 220px sidebar at
  // 768px and inside the 390px drawer layout: no horizontal overflow, the
  // title keeps a width, every button ends inside the viewport.
  await page.getByTestId("view-favorite").click()
  await expect(page.getByTestId("view-favorite")).toHaveAccessibleName(
    "Remover dos favoritos",
  )
  await expect(toggle).toBeVisible()
  await expect(page.getByTestId("view-delete")).toBeVisible()
  for (const viewport of [
    { height: 1024, width: 768 },
    { height: 844, width: 390 },
  ]) {
    await page.setViewportSize(viewport)
    const layout = await page.evaluate(() => {
      const h1 = document.querySelector("main h1") as HTMLElement
      const header = h1.closest("header") as HTMLElement
      const main = document.querySelector("main") as HTMLElement
      return {
        buttonsInside: [...header.querySelectorAll("button")].every(
          (button) => button.getBoundingClientRect().right <= innerWidth,
        ),
        headerFits: header.scrollWidth === header.clientWidth,
        mainFits: main.scrollWidth === main.clientWidth,
        titleWidth: h1.getBoundingClientRect().width,
      }
    })
    expect(layout, `${viewport.width}px`).toEqual({
      buttonsInside: true,
      headerFits: true,
      mainFits: true,
      titleWidth: expect.any(Number),
    })
    expect(layout.titleWidth, `${viewport.width}px title`).toBeGreaterThan(0)
  }
  await page.setViewportSize({ height: 720, width: 1280 })

  // An override that filters on canceled forces that column. Hide would
  // no-op, so the toolbar and the column menu both drop the control.
  await page.getByTestId("issue-filters-trigger").click()
  const statusFilters = page.getByRole("menu", { name: "Adicionar filtro" })
  await statusFilters.getByRole("menuitem", { name: "Status" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Status" })
      .getByRole("menuitemcheckbox", { name: /^Cancelada/ }),
  )
  await expect(page).toHaveURL(/status=canceled/)
  await page.keyboard.press("Escape")
  await expect(column("canceled")).toContainText("PLA-2")
  await expect(page.getByTestId("board-toggle-canceled")).toHaveCount(0)
  await expect(page.getByTestId("board-column-menu")).toHaveCount(0)
  await expect(page.getByTestId("board-column-toggle-canceled")).toHaveCount(0)
  await expect(page.getByTestId("view-dirty")).toBeVisible()

  await page.getByRole("button", { name: "Voltar à view salva" }).click()
  await expect(page).toHaveURL(viewUrl)
  await expect(page.getByTestId("view-dirty")).toHaveCount(0)
  const restored = page.getByTestId("board-toggle-canceled")
  await expect(restored).toContainText("Mostrar canceladas")
  const todo = column("todo")
  await todo.hover()
  await todo.getByTestId("board-column-menu").click()
  // The column menu is a portaled menu, outside the column.
  const columnToggle = page.getByTestId("board-column-toggle-canceled")
  await expect(columnToggle).toContainText("Mostrar canceladas")
  await columnToggle.click()
  await expect(column("canceled")).toContainText("PLA-2")
  await expect(restored).toHaveText("Ocultar canceladas")
  await expect(page).toHaveURL(viewUrl)
  await expect(page.getByTestId("view-dirty")).toHaveCount(0)

  // `F` works on the board layout too. The column menu's popup must be gone
  // first: keys typed inside an open menu never reach the page shortcuts.
  await expect(page.locator('[role="dialog"], [role="menu"]')).toHaveCount(0)
  await page.keyboard.press("f")
  await expect(
    page.getByRole("menu", { name: "Adicionar filtro" }),
  ).toBeVisible()
})

test("o índice lista as views, cria a partir da query vazia e deixa projetos vazio", async ({
  page,
}) => {
  await activateAccount(page, "Dona", uniqueEmail("indice"))
  await createWorkspace(page, "Acme Views")

  await gotoHydrated(page, "/views")
  await expect(page.getByRole("heading", { name: "Views" })).toBeVisible()
  await expect(page.getByTestId("views-tab-issues")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  // The ⌥V hint now lives in the save-view trigger's tooltip, which the
  // page header keeps hidden until the trigger is hovered or focused.
  const saveViewTrigger = page.getByTestId("save-view-trigger")
  await saveViewTrigger.hover()
  // ⌥V on macOS, Alt+V elsewhere (the runner's Chromium may be either).
  await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
    /⌥V|Alt\+V/,
  )
  await expect(saveViewTrigger).toHaveAccessibleName("Salvar view")

  await page.getByTestId("views-tab-projects").click()
  await expect(page).toHaveURL(/tab=projects/)
  await expect(page.getByTestId("views-index")).toContainText(
    "fora deste corte",
  )
  await expect(page.getByTestId("views-index-row")).toHaveCount(0)

  await page.getByTestId("views-tab-issues").click()
  await expect(page).toHaveURL(/\/views$/)
  await page.getByTestId("views-index-create").click()
  const dialog = page.getByRole("dialog", { name: /Salvar/ })
  await dialog.getByRole("textbox", { name: "Nome" }).fill("Do índice")
  await dialog.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: /Do índice/ })).toBeVisible()

  await gotoHydrated(page, "/views")
  const row = page
    .getByTestId("views-index-row")
    .filter({ hasText: "Do índice" })
  await expect(row).toBeVisible()
  await expect(row.getByText("Pessoal")).toBeVisible()
  const favorite = row.getByTestId("views-index-favorite")
  await expect(favorite).toHaveAttribute("aria-pressed", "false")
  await favorite.click()
  await expect(favorite).toHaveAttribute("aria-pressed", "true")
  await expect(page.getByTestId("views-group-favorites")).toContainText(
    "Do índice",
  )
  await expect(
    footerFavorites(page).getByRole("link", { name: "Do índice" }),
  ).toBeVisible()

  const header = page.locator("[data-slot=page-header] > header")
  await expect(header).toHaveCSS("height", "48px")
  await page.setViewportSize({ height: 844, width: 390 })
  const fit = await page.evaluate(() => {
    const bar = document.querySelector(
      "[data-slot=page-header] > header",
    ) as HTMLElement
    const main = document.querySelector("main") as HTMLElement
    return {
      headerFits: bar.scrollWidth === bar.clientWidth,
      mainFits: main.scrollWidth === main.clientWidth,
    }
  })
  expect(fit).toEqual({ headerFits: true, mainFits: true })
})

/**
 * The P2 of the sprite review (cinzel-review-sol-20261003T001655): the
 * favourite star passes `fill="currentColor"` on the instance; a
 * `fill="none"` baked into the `<symbol>` used to beat it, so a favorited
 * view read `aria-pressed="true"` with a hollow star. The symbol must carry
 * geometry only, and the consumer fill must reach the rendered geometry.
 */
test("a view favorita preenche a estrela; desfavoritar o esvazia de novo", async ({
  page,
}) => {
  await activateAccount(page, "Dona", uniqueEmail("dona"))
  await createWorkspace(page, "Acme Views")

  await gotoHydrated(page, "/views")
  await page.getByTestId("views-index-create").click()
  const dialog = page.getByRole("dialog", { name: /Salvar/ })
  await dialog.getByRole("textbox", { name: "Nome" }).fill("Favorita")
  await dialog.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)

  // Back to the index: the row lists with the star hollow.
  await gotoHydrated(page, "/views")
  const row = page
    .getByTestId("views-index-row")
    .filter({ hasText: "Favorita" })
  // React icons are inline SVGs (no `<use>` sprite instance): the star is
  // the button's own `svg`, and its computed fill is the presentation.
  const star = row.getByTestId("views-index-favorite").locator("svg")
  await expect(star).toHaveCount(1)
  // The visible geometry is the path: the icon ships `fill="none"` on it, so
  // the svg's fill only shows if the path inherits it.
  const starPath = star.locator("path")
  const pathFill = () =>
    starPath.evaluate((path) => getComputedStyle(path).fill)

  // Not favorited yet: the consumer passes fill="none" and the star is
  // hollow (control).
  await expect(row.getByTestId("views-index-favorite")).toHaveAttribute(
    "aria-pressed",
    "false",
  )
  expect(await star.evaluate((svg) => getComputedStyle(svg).fill)).toBe("none")
  expect(await pathFill()).toBe("none")

  // Favorite: aria-pressed turns true and the star's computed fill follows
  // the consumer's currentColor — it must not stay "none".
  await row.getByTestId("views-index-favorite").click()
  await expect(row.getByTestId("views-index-favorite")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  const svgFill = await star.evaluate((svg) => getComputedStyle(svg).fill)
  expect(svgFill).not.toBe("none")
  expect(await pathFill()).toBe(svgFill)
  await expect(
    footerFavorites(page).getByRole("link", { name: "Favorita" }),
  ).toBeVisible()

  // Unfavorite restores the hollow star: the override goes both ways.
  await row.getByTestId("views-index-favorite").click()
  await expect(row.getByTestId("views-index-favorite")).toHaveAttribute(
    "aria-pressed",
    "false",
  )
  expect(await star.evaluate((svg) => getComputedStyle(svg).fill)).toBe("none")
  expect(await pathFill()).toBe("none")
})

test("a view salva com label não avisa leitura solta", async ({ page }) => {
  const diagnostics: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    if (!text.includes("STRICT_READ_UNTRACKED")) return
    const path = new URL(page.url()).pathname
    if (!/^\/views\/[^/]+$/.test(path)) return
    diagnostics.push(text)
  })

  await activateAccount(page, "Dona", uniqueEmail("view-label"))
  await createWorkspace(page, "Acme Views")
  await createIssue(page, "Issue da view")
  await page.getByTestId("picker-labels").click()
  await page.getByRole("combobox", { name: "Buscar…" }).fill("QA View")
  await page.getByTestId("label-create").click()
  await expect(
    page.getByTestId("picker-labels").locator("[data-slot=label-badge]"),
  ).toHaveText(["QA View"])
  await page.keyboard.press("Escape")

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(
    row(page, "PLA-1").locator("[data-slot=issue-label]"),
  ).toBeVisible()
  const viewUrl = await saveView(page, {
    name: "Com label",
    visibility: "Time",
  })
  await expect(
    row(page, "PLA-1").locator("[data-slot=issue-label]"),
  ).toBeVisible()

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await sidebarTeamViews(page).filter({ hasText: "Com label" }).click()
  await expect(page).toHaveURL(viewUrl)
  await expect(
    row(page, "PLA-1").locator("[data-slot=issue-label]"),
  ).toBeVisible()
  await expect.poll(() => diagnostics.join("\n")).toBe("")
})
