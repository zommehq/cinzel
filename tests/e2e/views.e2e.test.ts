import { type BrowserContext, expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"
import {
  FIXED_INSTALLATION_ID,
  FIXED_REPOSITORY_ID,
  issueIdByTitle,
  makeProjectOverdue,
  openFixtureDb,
  projectIdByName,
  SYNTHETIC_HEAD_SHA,
  seedFixtureWorkspace,
  seedPendingDraft,
  seedPrProjection,
  UNAVAILABLE_PR_ID,
  UNBOUND_REPOSITORY_ID,
  userIdByEmail,
} from "./helpers/release-view-fixture"
import { workspaceMenuItem } from "./helpers/user-menu"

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

// ─── CIN-141: aceite da visão de release ─────────────────────────────────────
//
// The release view is a saved issue view over the milestones of two delivery
// projects. The proof drives the whole path through the UI over a fixture
// workspace with a fixed id (the launcher's synthetic `GITHUB_APP_BINDINGS`
// name it), seeds the PR projections and the pending drafts into the runner's
// own SQLite, and reads everything back through the product server — no mock
// of a listing, a grant or a projection. Contract fixed with the UI slice: the
// row stays `[data-slot="issue-row"]`, the PR summary is
// `[data-testid="release-pr"][data-state]` over `none|fresh|stale|unavailable`
// (a red on the base is the summary's absence), and every decision — one or
// many — opens a popover behind `release-decisions` whose links carry the run
// and project destinations. External GitHub navigation is guarded at the
// browser context, so even a popup's first request is recorded, not fetched.
//
// One spec serves both rounds. The common CI round runs with no GitHub
// integration: every linked row reads `unavailable` (the server finds the
// integration unconfigured) and the unlinked row reads `none`; no CI secret or
// .env file is needed. Exporting `CINZEL_E2E_RELEASE_VIEW_GITHUB=1` together
// with the synthetic trio (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` with a
// PKCS#8-shape PEM, `GITHUB_APP_BINDINGS` = `FIXTURE_GITHUB_APP_BINDINGS`)
// additionally proves `fresh`/`stale` with the checks label and the canonical
// hrefs, and exercises the compact 390x667 layout (F2). F1 — the reopened
// view's HTML carries neither the synthetic head SHA nor the unavailable
// link's id — runs in both modes, before any row action could fetch details.

/** Opt-in for the locally configured round; see the brief's exact command. */
const GITHUB_CONFIGURED = process.env.CINZEL_E2E_RELEASE_VIEW_GITHUB === "1"

const FIXTURE_WS_NAME = "Workspace Release"

async function switchWorkspace(page: Page, name: string) {
  await page.getByTestId("workspace-switcher").first().click()
  await workspaceMenuItem(page, name).click()
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    name,
  )
}

/**
 * The rehearsal patch's project/milestone/issue flow, reusable over a second
 * milestone of an existing project (`newProject: false` skips the form).
 */
async function createMilestoneIssue(
  page: Page,
  input: {
    issue: string
    milestone: string
    newProject: boolean
    project: string
  },
) {
  if (input.newProject) {
    await gotoHydrated(page, "/projects")
    await page.locator("#new-project-button").click()
    await page.getByRole("textbox", { name: "Nome" }).fill(input.project)
    await page
      .locator("form")
      .getByRole("button", { name: "Novo projeto" })
      .click()
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
    await gotoHydrated(page, page.url())
    await page.getByTestId("milestone-name").fill(input.milestone)
    await page.getByTestId("milestone-create").click()
    await expect(
      page.getByTestId("milestone-row").filter({ hasText: input.milestone }),
    ).toBeVisible()
  }
  await createIssue(page, input.issue)
  await page.getByTestId("picker-project").click()
  await page.getByRole("option", { name: input.project, exact: true }).click()
  await expect(page.getByTestId("picker-project")).toContainText(input.project)
  await page.getByTestId("picker-milestone").click()
  await page.getByRole("option", { name: input.milestone }).click()
  await expect(page.getByTestId("picker-milestone")).toContainText(
    input.milestone,
  )
}

/** Decodes a `/_serverFn/<id>` request path into the function's name. */
function serverFnName(url: string): string {
  const id = new URL(url).pathname.split("/")[2] ?? ""
  try {
    return Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64")
      .toString("utf8")
      .slice(0, 96)
  } catch {
    return id
  }
}

/**
 * Blocks (and records) every real external request a PR link could reach, at
 * the context level so a popup's first request is guarded too. Fulfilled
 * locally: an attempted navigation answers synthetic body, never the network.
 */
async function guardExternalGithub(context: BrowserContext): Promise<string[]> {
  const attempted: string[] = []
  for (const pattern of [
    "https://github.com/**",
    "https://api.github.com/**",
    "https://codeload.github.com/**",
  ]) {
    await context.route(pattern, (route) => {
      attempted.push(route.request().url())
      return route.fulfill({ status: 418, body: "cinzel-proof-blocked" })
    })
  }
  return attempted
}

/** The fixture row of one issue: the existing issue row, by its title. */
function releaseRow(page: Page, title: string) {
  return page
    .locator('[data-slot="issue-row"]')
    .filter({ has: page.getByText(title, { exact: true }) })
}

/** Filters the list by exactly these milestones and saves the view. */
async function saveMilestoneView(
  page: Page,
  input: { milestones: string[]; name: string },
): Promise<string> {
  await page.getByTestId("issue-filters-trigger").click()
  await page.getByRole("menuitem", { name: "Milestone", exact: true }).click()
  for (const milestone of input.milestones) {
    await checkAndConfirm(
      page.getByRole("menuitemcheckbox", { name: new RegExp(milestone) }),
    )
  }
  await page.keyboard.press("Escape")
  return saveView(page, { name: input.name, visibility: "Workspace" })
}

test("a visão de release reúne dois milestones e lê os estados de PR autorizados", async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(240_000)
  const ownerEmail = uniqueEmail("release-owner")
  const memberEmail = uniqueEmail("release-member")
  // UI-created records carry a per-run suffix so a runner re-run over the
  // same database never collides on a name or resolves to an older row.
  const nonce = ownerEmail.split("@")[0].slice(-6)
  const t = (base: string) => `${base}-${nonce}`
  const projetos = {
    aplicativo: t("Entrega Aplicativo"),
    plataforma: t("Entrega Plataforma"),
  }
  const marcos = {
    aplicativo: t("Marco Aplicativo"),
    plataforma: t("Marco Plataforma"),
  }
  const cartoes = {
    atual: t("Cartão atual da release"),
    atrasado: t("Cartão atrasado da release"),
    indisponivel: t("Cartão indisponível"),
    semVinculo: t("Cartão sem vínculo"),
    fora: t("Cartão fora da visão de release"),
  }
  const rascunhos = {
    atual: t("Rascunho do cartão de release"),
    indisponivel: t("Rascunho do cartão indisponível"),
    orfa: t("Rascunho sem vínculo"),
  }
  const viewName = t("Visão de release")
  const personalName = t("Pessoal da release")
  // Without the synthetic trio the integration reads unconfigured, so every
  // linked row collapses to `unavailable`; only the trio unlocks fresh/stale.
  const expected: [string, string][] = [
    [cartoes.atual, GITHUB_CONFIGURED ? "fresh" : "unavailable"],
    [cartoes.atrasado, GITHUB_CONFIGURED ? "stale" : "unavailable"],
    [cartoes.semVinculo, "none"],
    [cartoes.indisponivel, "unavailable"],
  ]
  const attempted = await guardExternalGithub(context)
  // GET and POST both count: a server function may be called either way (the
  // view's own `getViewPageFn` is a GET), and the release row must reach
  // neither. The row's silence is measured on this page — while the reopened
  // view idles and while a decisions popover opens — so no second fixture
  // preparation races the server's writes over one database.
  const serverCalls: string[] = []
  page.on("request", (request) => {
    const method = request.method()
    if (method !== "GET" && method !== "POST") return
    const url = new URL(request.url())
    if (url.pathname.startsWith("/_serverFn/"))
      serverCalls.push(`${method} ${serverFnName(request.url())}`)
  })
  let teamId = ""

  await test.step("conta, workspace da conta e fixture no banco", async () => {
    await activateAccount(page, "Pessoa de Release", ownerEmail)
    await createWorkspace(page, "Workspace Pessoal")
    const db = await openFixtureDb()
    try {
      const ownerId = await userIdByEmail(db, ownerEmail)
      // One seeding pass only; the projections step reuses this team id, so
      // the fixture never writes the same rows twice against the live server.
      teamId = (await seedFixtureWorkspace(db, { ownerId, ownerEmail })).teamId
    } finally {
      db.close()
    }
    await gotoHydrated(page, "/issues")
    await switchWorkspace(page, FIXTURE_WS_NAME)
  })

  await test.step("dois projetos, dois milestones, cinco cartões", async () => {
    await createMilestoneIssue(page, {
      issue: cartoes.atual,
      milestone: marcos.aplicativo,
      newProject: true,
      project: projetos.aplicativo,
    })
    await createMilestoneIssue(page, {
      issue: cartoes.atrasado,
      milestone: marcos.aplicativo,
      newProject: false,
      project: projetos.aplicativo,
    })
    await createMilestoneIssue(page, {
      issue: cartoes.semVinculo,
      milestone: marcos.plataforma,
      newProject: true,
      project: projetos.plataforma,
    })
    await createMilestoneIssue(page, {
      issue: cartoes.indisponivel,
      milestone: marcos.plataforma,
      newProject: false,
      project: projetos.plataforma,
    })
    await createIssue(page, cartoes.fora)
  })

  const RUN_ATUAL = "c1ee15f0-0000-4000-8000-0000000000a1"
  const DRAFT_ATUAL = "c1ee15f1-0000-4000-8000-0000000000a1"
  const RUN_INDISP = "c1ee15f0-0000-4000-8000-0000000000a2"
  const DRAFT_INDISP = "c1ee15f1-0000-4000-8000-0000000000a2"
  const RUN_ORFA = "c1ee15f0-0000-4000-8000-0000000000a3"
  const DRAFT_ORFA = "c1ee15f1-0000-4000-8000-0000000000a3"
  let aplicativoId = ""

  await test.step("projeções, pendência e rascunhos no banco", async () => {
    const db = await openFixtureDb()
    try {
      const ownerId = await userIdByEmail(db, ownerEmail)
      const clock = Date.now()
      const atual = await issueIdByTitle(db, cartoes.atual)
      const atrasado = await issueIdByTitle(db, cartoes.atrasado)
      const indisponivel = await issueIdByTitle(db, cartoes.indisponivel)
      const aplicativo = await projectIdByName(db, projetos.aplicativo)
      aplicativoId = aplicativo
      await seedPrProjection(db, {
        availability: "available",
        checkState: "succeeded",
        failStreak: 0,
        headSha: SYNTHETIC_HEAD_SHA,
        id: "c1ee15f2-0000-4000-8000-0000000000a1",
        installationId: FIXED_INSTALLATION_ID,
        issueId: atual,
        lastReadAt: clock,
        prNumber: 41,
        prState: "open",
        prUrl: "https://github.com/cinzel-proof/app/pull/41",
        repositoryId: FIXED_REPOSITORY_ID,
      })
      await seedPrProjection(db, {
        availability: "available",
        checkState: "pending",
        failStreak: 0,
        headSha: SYNTHETIC_HEAD_SHA,
        id: "c1ee15f2-0000-4000-8000-0000000000a2",
        installationId: FIXED_INSTALLATION_ID,
        issueId: atrasado,
        lastReadAt: clock - 600_000,
        prNumber: 42,
        prState: "open",
        prUrl: "https://github.com/cinzel-proof/app/pull/42",
        repositoryId: FIXED_REPOSITORY_ID,
      })
      // Same installation, a repository the binding does not list: the grant
      // diverged and the whole link hides behind `unavailable`. The id is
      // fixed because F1 asserts its absence from the view HTML.
      await seedPrProjection(db, {
        availability: "available",
        checkState: "succeeded",
        failStreak: 0,
        headSha: SYNTHETIC_HEAD_SHA,
        id: UNAVAILABLE_PR_ID,
        installationId: FIXED_INSTALLATION_ID,
        issueId: indisponivel,
        lastReadAt: clock,
        prNumber: 43,
        prState: "open",
        prUrl: "https://github.com/cinzel-proof/unbound/pull/43",
        repositoryId: UNBOUND_REPOSITORY_ID,
      })
      // "Cartão sem vínculo" gets no row at all: the `none` state.
      await makeProjectOverdue(db, {
        leadUserId: ownerId,
        projectId: aplicativo,
      })
      await seedPendingDraft(db, {
        actorUserId: ownerId,
        draftId: DRAFT_ATUAL,
        runId: RUN_ATUAL,
        targetIssueId: atual,
        teamId,
        title: rascunhos.atual,
      })
      await seedPendingDraft(db, {
        actorUserId: ownerId,
        draftId: DRAFT_INDISP,
        runId: RUN_INDISP,
        targetIssueId: indisponivel,
        teamId,
        title: rascunhos.indisponivel,
      })
      // A draft without the explicit link: the Inbox keeps it, the row must
      // not project it.
      await seedPendingDraft(db, {
        actorUserId: ownerId,
        draftId: DRAFT_ORFA,
        runId: RUN_ORFA,
        targetIssueId: null,
        teamId,
        title: rascunhos.orfa,
      })
    } finally {
      db.close()
    }
  })

  let viewUrl = ""
  let personalUrl = ""
  await test.step("salva a view dos dois milestones e uma pessoal", async () => {
    await gotoHydrated(page, "/issues")
    await expect(row(page, cartoes.fora)).toBeVisible()
    viewUrl = await saveMilestoneView(page, {
      milestones: [marcos.aplicativo, marcos.plataforma],
      name: viewName,
    })
    const chips = page.getByTestId("issue-filter-chips")
    await expect(chips).toContainText(marcos.aplicativo)
    await expect(chips).toContainText(marcos.plataforma)
    await expect(row(page, cartoes.fora)).toHaveCount(0)
    await gotoHydrated(page, "/issues")
    personalUrl = await saveView(page, {
      name: personalName,
      visibility: "Pessoal",
    })
    await gotoHydrated(page, viewUrl)
  })

  await test.step("release-pr em cada linha da visão (red na base)", async () => {
    for (const [title] of expected) {
      await expect
        .soft(releaseRow(page, title).locator('[data-testid="release-pr"]'))
        .toHaveCount(1)
    }
  })

  await test.step("F1: o HTML da reabertura não vaza detalhes do vínculo", async () => {
    // Runs before any row action: the only HTML so far is the reopened view.
    const response = await page.goto(viewUrl)
    if (!response) throw new Error("Missing saved view document response")
    await page.locator("html[data-hydrated]").waitFor()
    const html = await response.text()
    expect.soft(html).not.toContain(SYNTHETIC_HEAD_SHA)
    expect.soft(html).not.toContain(UNAVAILABLE_PR_ID)
  })

  await test.step("estados de PR: vínculo, ausência e colapso", async () => {
    const atual = releaseRow(page, cartoes.atual)
    await expect
      .soft(atual.locator('[data-testid="release-pr"]'))
      .toHaveAttribute("data-state", expected[0][1])
    if (GITHUB_CONFIGURED) {
      await expect
        .soft(
          atual.locator(
            'a[href="https://github.com/cinzel-proof/app/pull/41"]',
          ),
        )
        .toHaveCount(1)
      await expect.soft(atual).toContainText(/#?41/)
      await expect.soft(atual).toContainText("Verificações aprovadas")
    } else {
      await expect.soft(atual.locator('a[href*="github.com"]')).toHaveCount(0)
    }
    const atrasado = releaseRow(page, cartoes.atrasado)
    await expect
      .soft(atrasado.locator('[data-testid="release-pr"]'))
      .toHaveAttribute("data-state", expected[1][1])
    if (GITHUB_CONFIGURED) {
      await expect
        .soft(
          atrasado.locator(
            'a[href="https://github.com/cinzel-proof/app/pull/42"]',
          ),
        )
        .toHaveCount(1)
    } else {
      await expect
        .soft(atrasado.locator('a[href*="github.com"]'))
        .toHaveCount(0)
    }
    const semVinculo = releaseRow(page, cartoes.semVinculo)
    await expect
      .soft(semVinculo.locator('[data-testid="release-pr"]'))
      .toHaveAttribute("data-state", "none")
    await expect
      .soft(semVinculo.locator('a[href^="https://github.com/"]'))
      .toHaveCount(0)
    const indisponivel = releaseRow(page, cartoes.indisponivel)
    await expect
      .soft(indisponivel.locator('[data-testid="release-pr"]'))
      .toHaveAttribute("data-state", "unavailable")
    await expect
      .soft(indisponivel.locator('a[href*="github.com"]'))
      .toHaveCount(0)
  })

  await test.step("rede: linha ociosa não emite requisição própria", async () => {
    // The view has been hydrated (F1 reloaded it) and no action followed the
    // state reads: a row that queried PRs or decisions on its own would add
    // a server call inside this window.
    const mark = serverCalls.length
    await page.waitForTimeout(2_000)
    expect.soft(serverCalls.slice(mark)).toEqual([])
  })

  await test.step("persistência: reabrir a view reproduz seleção e estados", async () => {
    await gotoHydrated(page, "/issues")
    await expect(row(page, cartoes.fora)).toBeVisible()
    await gotoHydrated(page, viewUrl)
    const chips = page.getByTestId("issue-filter-chips")
    await expect(chips).toContainText(marcos.aplicativo)
    await expect(chips).toContainText(marcos.plataforma)
    for (const [title, state] of expected) {
      await expect.soft(releaseRow(page, title)).toHaveCount(1)
      await expect
        .soft(releaseRow(page, title).locator('[data-testid="release-pr"]'))
        .toHaveAttribute("data-state", state)
    }
  })

  if (GITHUB_CONFIGURED) {
    await test.step("F2: em 390x667 o controle compacto substitui a âncora", async () => {
      const atual = releaseRow(page, cartoes.atual)
      const summary = atual.getByTestId("release-pr")
      const anchor = atual.locator(
        'a[href="https://github.com/cinzel-proof/app/pull/41"]',
      )
      // The compact control is the one button inside the release-pr summary.
      const compact = summary.locator("button")
      await expect.soft(anchor).toBeVisible()
      await expect.soft(compact).toHaveCount(1)
      if ((await compact.count()) === 1) {
        // Desktop: the compact control is out of the layout, not just faded.
        await expect.soft(compact).toBeHidden()
        await page.setViewportSize({ height: 667, width: 390 })
        // Waiting on the swapped visibility is waiting on the transition.
        await expect.soft(compact).toBeVisible()
        await expect.soft(anchor).toBeHidden()
        const [rowBox, prBox, decisionsBox] = await Promise.all([
          atual.boundingBox(),
          compact.boundingBox(),
          atual.getByTestId("release-decisions").boundingBox(),
        ])
        if (!rowBox || !prBox || !decisionsBox) {
          throw new Error("Release row actions have no layout box at 390px")
        }
        expect(prBox.x + prBox.width).toBeLessThanOrEqual(decisionsBox.x)
        expect(decisionsBox.x + decisionsBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width,
        )
        await compact.focus()
        await page.keyboard.press("Enter")
        const popover = page.locator("[data-slot='popover-content']")
        await expect
          .soft(
            popover.locator(
              'a[href="https://github.com/cinzel-proof/app/pull/41"]',
            ),
          )
          .toHaveCount(1)
        await page.keyboard.press("Escape")
        await expect.soft(compact).toBeFocused()
      }
      // Back to the Desktop Chrome viewport before the rest of the proof.
      await page.setViewportSize({ height: 720, width: 1280 })
      await expect.soft(anchor).toBeVisible()
    })
  }

  await test.step("entrada pelo link da linha preserva o link da issue", async () => {
    await row(page, cartoes.atual).getByRole("link").first().click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
    await gotoHydrated(page, viewUrl)
  })

  await test.step("decisões: popover com uma e com duas, destino run sem efeito", async () => {
    // The popover is opened on a fresh load of the saved view, so the list it
    // shows is exactly what the view loader carried.
    await gotoHydrated(page, viewUrl)
    // One decision on "Cartão indisponível" (the draft alone): the same
    // release-decisions popover.
    const indisponivel = releaseRow(page, cartoes.indisponivel)
    const triggerOne = indisponivel.getByTestId("release-decisions")
    await expect.soft(triggerOne).toHaveCount(1)
    if ((await triggerOne.count()) === 1) {
      const mark = serverCalls.length
      await triggerOne.click()
      await expect
        .soft(page.locator(`a[href$="/assistant/runs/${RUN_INDISP}"]`))
        .toHaveCount(1)
      // Opening the popover renders the list the loader carried: no fetch.
      await page.waitForTimeout(1_000)
      expect.soft(serverCalls.slice(mark)).toEqual([])
      await page.keyboard.press("Escape")
    }
    // Two decisions on "Cartão atual da release" (the draft + the overdue
    // update of the aplicativo project): the popover lists both destinations.
    const atual = releaseRow(page, cartoes.atual)
    const triggerTwo = atual.getByTestId("release-decisions")
    await expect.soft(triggerTwo).toHaveCount(1)
    if ((await triggerTwo.count()) === 1) {
      const mark = serverCalls.length
      await triggerTwo.click()
      const runLink = page.locator(`a[href$="/assistant/runs/${RUN_ATUAL}"]`)
      await expect.soft(runLink).toHaveCount(1)
      await expect
        .soft(page.locator(`a[href$="/projects/${aplicativoId}"]`))
        .toHaveCount(1)
      // An unlinked draft reaches the Inbox but not the row.
      await expect.soft(page.getByText(rascunhos.orfa)).toHaveCount(0)
      // The window closes before the click that navigates: the destination
      // page's own traffic is not the row's, and is not measured.
      await page.waitForTimeout(1_000)
      expect.soft(serverCalls.slice(mark)).toEqual([])
      // Navigation to the run destination; afterwards the decision is still
      // offered: the check changed nothing at the destination.
      await runLink.click()
      await expect(page).toHaveURL(/\/assistant\/runs\//)
      await expect.soft(page.getByText(rascunhos.atual)).toBeVisible()
      await gotoHydrated(page, viewUrl)
      await expect.soft(atual.getByTestId("release-decisions")).toHaveCount(1)
    }
  })

  await test.step("fila: o Inbox do dono lista as quatro esperas", async () => {
    await gotoHydrated(page, "/inbox?tab=decisions")
    await expect.soft(page.getByTestId("pending-decision-row")).toHaveCount(4)
    for (const waiting of [
      rascunhos.atual,
      rascunhos.indisponivel,
      rascunhos.orfa,
      // The overdue project surfaces by name; the run-draft titles above are
      // already per-run unique.
      projetos.aplicativo,
    ]) {
      await expect
        .soft(
          page.getByTestId("pending-decision-row").filter({ hasText: waiting }),
        )
        .toHaveCount(1)
    }
  })

  const memberContext = await browser.newContext({ locale: "pt-BR" })
  await test.step("segundo leitor por convite real: PRs, nada de ação pessoal", async () => {
    // The owner invites through the release workspace's members screen — the
    // product's real path for a second reader — and the invite is accepted by
    // signing up with the invited e-mail, exactly as in the personal-view
    // scenario. No second seeding pass, hence no write race with the server.
    await gotoHydrated(page, "/settings/members")
    const panel = page.locator("section", {
      has: page.getByRole("heading", { name: "Membros" }),
    })
    await panel.getByRole("textbox", { name: "E-mail" }).fill(memberEmail)
    await panel.getByRole("button", { exact: true, name: "Papel" }).click()
    await page.getByRole("option", { exact: true, name: "Membro" }).click()
    await panel.getByRole("button", { name: "Convidar" }).click()
    await expect(panel.getByRole("status")).toHaveText(
      "Convite enviado por e-mail.",
    )
    await guardExternalGithub(memberContext)
    const memberPage = await memberContext.newPage()
    await activateAccount(memberPage, "Segundo Leitor", memberEmail)
    // The accepted invite lands the member inside the release workspace.
    await expect(memberPage).toHaveURL(/\/issues$/)
    await expect
      .soft(memberPage.getByTestId("workspace-switcher").first())
      .toContainText(FIXTURE_WS_NAME)
    await memberPage.goto(viewUrl)
    await memberPage.locator("html[data-hydrated]").waitFor()
    await expect(
      memberPage.getByRole("heading", { name: viewName }),
    ).toBeVisible()
    for (const [title, state] of expected.slice(0, 2)) {
      await expect.soft(releaseRow(memberPage, title)).toHaveCount(1)
      await expect
        .soft(
          releaseRow(memberPage, title).locator('[data-testid="release-pr"]'),
        )
        .toHaveAttribute("data-state", state)
    }
    if (GITHUB_CONFIGURED) {
      await expect
        .soft(
          memberPage.locator(
            'a[href="https://github.com/cinzel-proof/app/pull/41"]',
          ),
        )
        .toHaveCount(1)
    }
    await expect
      .soft(memberPage.getByTestId("release-decisions"))
      .toHaveCount(0)
    // The owner's personal view stays unreachable, and the member's own
    // decision inbox stays empty.
    await memberPage.goto(personalUrl)
    await memberPage.locator("html[data-hydrated]").waitFor()
    await expect(memberPage.getByRole("alert")).toHaveText(
      "View não encontrada",
    )
    await gotoHydrated(memberPage, "/inbox?tab=decisions")
    await expect
      .soft(memberPage.getByTestId("pending-decision-row"))
      .toHaveCount(0)
    await memberContext.close()
  })

  await test.step("nenhuma navegação externa a GitHub foi tentada", async () => {
    expect(attempted).toEqual([])
  })
})
