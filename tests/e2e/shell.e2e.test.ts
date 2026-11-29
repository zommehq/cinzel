import { expect, type Locator, type Page, test } from "@playwright/test"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
} from "./helpers/user-menu"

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
    .fill(`shell-${suffix}@example.com`)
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
    .fill("Acme Shell")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/**
 * Clicks a collapse toggle and waits for the preference write behind it: the
 * UI flips at once, the row lands a request later, and the SSR check below
 * reads the table.
 */
async function toggleAndPersist(page: Page, toggle: Locator) {
  await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === "POST" && response.ok(),
    ),
    toggle.click(),
  ])
}

/**
 * The export behind a server-function URL (`/_serverFn/<base64 json>`), or
 * `""` for anything else: lets a spec count or intercept one function.
 */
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

/** Counts the calls of one server function from now on. */
function countCalls(page: Page, fnName: string) {
  const counter = { calls: 0 }
  page.on("request", (request) => {
    if (serverFnName(request.url()).startsWith(fnName)) counter.calls += 1
  })
  return counter
}

/** The desktop sidebar (the drawer copy is only mounted while open). */
function sidebar(page: Page) {
  return page.locator('[data-slot="sidebar"]').first()
}

test("topo da sidebar: menu do usuário; ⌘K e composer pelo header; time mostra ícone e cor", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // VP-038 / DJA-288: mark + name + chevron show the active
  // workspace and open the switcher, where it is checked; the two quick
  // actions sit beside it.
  // The switcher heads the sidebar (sidebar-07); the signed-in user sits in
  // the footer menu (sidebar-08), which says who is connected.
  const userMenu = sidebar(page).getByTestId("workspace-switcher")
  await expect(userMenu).toHaveAccessibleName("Acme Shell")
  // sidebar-07's switcher: the workspace mark (a 32px square with the
  // initial, the block's `size-8` logo box) in an `lg` sidebar menu button
  // (48px, `nav-item-lg`).
  const mark = userMenu.locator(":scope > div").first()
  await expect(mark).toBeVisible()
  await expect(mark).toHaveText("A")
  const markBox = await mark.boundingBox()
  expect(markBox?.width).toBe(32)
  expect(markBox?.height).toBe(32)
  const switcherBox = await userMenu.boundingBox()
  expect(switcherBox?.height).toBe(48)
  await userMenu.click()
  await expect(
    page.getByRole("menuitem", { name: "Acme Shell Owner Workspace atual" }),
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)
  await sidebar(page).getByTestId("user-menu").click()
  await expect(
    page.getByRole("menu").getByText("Conectado como Piloto"),
  ).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)

  // DJA-457: search and new issue live in the page header, not the sidebar.
  await expect(
    sidebar(page).getByRole("button", { name: "Buscar" }),
  ).toHaveCount(0)
  await page.getByTestId("header-search").click()
  const command = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  await expect(command.getByRole("combobox")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(command).toHaveCount(0)

  await expect(
    sidebar(page).getByRole("button", { name: "Nova issue" }),
  ).toHaveCount(0)
  await page.getByTestId("header-new-issue").click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(composer).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(composer).not.toBeVisible()

  // VP-039: the team row carries the 16px glyph painted with `team.color`.
  const team = sidebar(page).getByTestId("sidebar-team")
  await expect(team).toHaveCount(1)
  const glyph = team.locator('[data-slot="team-glyph"]')
  await expect(glyph).toHaveAttribute("data-icon", "users")
  await expect(glyph).toHaveAttribute(
    "data-color",
    /^(red|orange|amber|green|teal|cyan|blue|indigo|violet|plum|pink|gray)$/,
  )
  const color = await glyph.getAttribute("data-color")
  // The palette fill is painted by the glyph's fallback layer.
  await expect(glyph.locator('[data-slot="avatar-fallback"]')).toHaveClass(
    new RegExp(`bg-avatar-${color}`),
  )
  const box = await glyph.boundingBox()
  expect(box?.width).toBe(16)
  expect(box?.height).toBe(16)

  // The subtree navigates by team scope.
  await team.getByRole("link", { name: "Issues" }).click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)
  await team.getByRole("link", { name: "Ciclos" }).click()
  await expect(page).toHaveURL(/\/cycles\?team=[0-9a-f-]+$/)

  const teamProjects = team.getByTestId("sidebar-team-projects")
  await teamProjects.click()
  await expect(page).toHaveURL(/\/projects\?team=[0-9a-f-]+$/)
  await expect(teamProjects).toHaveAttribute("data-active", "")
  await team.getByRole("link", { name: "Ciclos" }).click()
  await expect(page).toHaveURL(/\/cycles\?team=[0-9a-f-]+$/)

  // "Cycles" folds into the current and the next cycle once they exist:
  // the first created cycle is this week's, the second the following one.
  await expect(team.getByTestId("sidebar-cycle")).toHaveCount(0)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+/)
  const current = team.getByRole("link", { name: /^Atual/ })
  await expect(current).toBeVisible()
  // Only the relative label is shown; the cycle's name stays as a title.
  await expect(current).toHaveText("Atual")
  await expect(current).toHaveAttribute("title", "Ciclo 1")
  await expect(current).toHaveAttribute("data-active", "")

  // Folding the node hides them and is remembered like the sections; the
  // next cycle is created while the node is folded, so opening it again
  // must re-query instead of showing the folded-time snapshot.
  await toggleAndPersist(
    page,
    team.getByRole("button", { name: "Recolher ciclos de Platform" }),
  )
  await expect(team.getByTestId("sidebar-cycle")).toHaveCount(0)
  await team.getByRole("link", { name: "Ciclos" }).click()
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+/)
  await expect(team.getByTestId("sidebar-cycle")).toHaveCount(0)
  const cycleCalls = countCalls(page, "listCyclesFn")
  await team
    .getByRole("button", { name: "Expandir ciclos de Platform" })
    .click()
  await expect(team.getByRole("link", { name: /^Próximo/ })).toHaveAttribute(
    "title",
    "Ciclo 2",
  )
  await expect(team.getByTestId("sidebar-cycle")).toHaveCount(2)
  // The open itself re-queried (the route may reload on its own too).
  expect(cycleCalls.calls).toBeGreaterThanOrEqual(1)

  await toggleAndPersist(
    page,
    team.getByRole("button", { name: "Recolher ciclos de Platform" }),
  )
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(
    team.getByRole("button", { name: "Expandir ciclos de Platform" }),
  ).toHaveAttribute("aria-expanded", "false")
  await team
    .getByRole("button", { name: "Expandir ciclos de Platform" })
    .click()
  await expect(team.getByTestId("sidebar-cycle")).toHaveCount(2)
})

test("ciclos só são pedidos para times visíveis: zero com 'Seus times' recolhido, um por time aberto", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const teamsHeader = sidebar(page).getByRole("button", {
    exact: true,
    name: "Seus times",
  })
  const inbox = sidebar(page).getByRole("link", { name: "Inbox" })
  const all = sidebar(page).getByRole("link", { name: "Todas as issues" })

  // The sidebar loads on mount and after writes (navigations inside its
  // freshness window reuse the data), so a reload stands for a shell load.
  // Open by default: the load asks for the one team's cycles once.
  const open = countCalls(page, "listCyclesFn")
  const views = countCalls(page, "listViewsFn")
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect.poll(() => views.calls).toBeGreaterThanOrEqual(1)
  await expect
    .poll(() => open.calls > 0 && open.calls === views.calls)
    .toBe(true)

  // Folded section: a shell load reloads views and unread, never cycles.
  await toggleAndPersist(page, teamsHeader)
  const folded = countCalls(page, "listCyclesFn")
  const foldedViews = countCalls(page, "listViewsFn")
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect.poll(() => foldedViews.calls).toBeGreaterThanOrEqual(1)
  await all.click()
  await expect(page).toHaveURL(/\/issues$/)
  await inbox.click()
  await expect(page).toHaveURL(/\/inbox$/)
  expect(folded.calls).toBe(0)

  // Opening the section loads the teams whose nodes are open, on the spot.
  const reopened = countCalls(page, "listCyclesFn")
  await toggleAndPersist(page, teamsHeader)
  await expect.poll(() => reopened.calls).toBeGreaterThanOrEqual(1)
  await expect(sidebar(page).getByTestId("sidebar-team")).toHaveCount(1)
})

test("falha da última escrita volta ao último valor confirmado, não ao snapshot", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const header = sidebar(page).getByRole("button", {
    exact: true,
    name: "Seus times",
  })
  await expect(header).toHaveAttribute("aria-expanded", "true")

  // First write lands (collapsed = true); the second one is dropped on the
  // wire. The UI must come back to the confirmed `true`, not to the loaded
  // `false`, and the reload agrees with it.
  let writes = 0
  await page.route(
    (url) => serverFnName(url.href).startsWith("setPreferenceFn"),
    async (route) => {
      if (
        !(route.request().postData() ?? "").includes("sidebar.collapsed.teams")
      ) {
        return route.continue()
      }
      writes += 1
      if (writes === 2) return route.abort()
      return route.continue()
    },
  )
  await toggleAndPersist(page, header)
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await header.click()
  await expect.poll(() => writes).toBe(2)
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await page.unroute((url) =>
    serverFnName(url.href).startsWith("setPreferenceFn"),
  )

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(header).toHaveAttribute("aria-expanded", "false")
})

test("escrita do novo workspace não espera um POST pendente do anterior", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const header = sidebar(page).getByRole("button", {
    exact: true,
    name: "Seus times",
  })
  const userMenu = sidebar(page).getByTestId("workspace-switcher")
  // Menu items carry the avatar initials and the slug shortcut besides the
  // name, so they are matched by the name they contain.
  const workspaceItem = (name: string) =>
    page.getByRole("menuitem", { name: new RegExp(`(^|\\s)${name}(\\s|$)`) })

  // A second workspace; it becomes the active one right away.
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Workspaces", exact: true }).click()
  await settings
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Design Ops")
  await settings.getByRole("button", { name: "Criar workspace" }).click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  // The settings modal makes the page behind inert; the switcher is usable
  // again once it closes. The URL's workspace wins over the cookie the
  // creation set: back in the app, the switcher moves to Design Ops.
  await closeSettings(page)
  await expect(page).toHaveURL(/\/issues$/)
  await userMenu.click()
  await workspaceItem("Design Ops").click()
  await expect(page).toHaveURL(/\/design-ops(-\d+)?\/issues$/)
  await userMenu.click()
  await expect(
    page.getByRole("menuitem", { name: "Design Ops Owner Workspace atual" }),
  ).toBeVisible()
  await page.keyboard.press("Escape")

  // Hold the first preference write of Design Ops on the wire.
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let writes = 0
  await page.route(
    (url) => serverFnName(url.href).startsWith("setPreferenceFn"),
    async (route) => {
      writes += 1
      if (writes === 1) await held
      return route.continue()
    },
  )
  await header.click()
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await expect.poll(() => writes).toBe(1)

  // Switch to the first workspace while that write is pending: its own
  // sections come back expanded, and collapsing one writes at once.
  await userMenu.click()
  await workspaceItem("Acme Shell").click()
  // DJA-288: the trigger follows the switch (the shell stays mounted).
  await expect(userMenu).toContainText("Acme Shell")
  await expect(header).toHaveAttribute("aria-expanded", "true")
  await toggleAndPersist(page, header)
  expect(writes).toBe(2)
  await expect(header).toHaveAttribute("aria-expanded", "false")

  // The late answer of Design Ops changes nothing here, and both workspaces
  // keep their own value.
  const late = page.waitForResponse(
    (response) =>
      serverFnName(response.url()).startsWith("setPreferenceFn") &&
      // seroval encodes the boolean `true` as `{"t":2,"s":2}`.
      (response.request().postData() ?? "").includes('{"t":2,"s":2}'),
  )
  release()
  await late
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await page.unroute((url) =>
    serverFnName(url.href).startsWith("setPreferenceFn"),
  )
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await userMenu.click()
  await expect(
    page.getByRole("menuitem", { name: "Acme Shell Owner Workspace atual" }),
  ).toBeVisible()
  await workspaceItem("Design Ops").click()
  await expect(header).toHaveAttribute("aria-expanded", "false")
})

test("assignee=me não acende 'Minhas issues'; /my-issues acende", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const mine = sidebar(page).getByRole("link", { name: "Minhas issues" })
  const all = sidebar(page).getByRole("link", { name: "Todas as issues" })
  // The active state is the menu button's `data-active`, which is what
  // paints the active fill.

  // A filtered list is still All issues, whether the filter is "me" or not.
  await gotoHydrated(page, "/issues?assignee=me")
  await expect(mine).not.toHaveAttribute("data-active", "")
  await expect(all).toHaveAttribute("data-active", "")

  await gotoHydrated(page, "/issues?assignee=me&not=assignee")
  await expect(mine).not.toHaveAttribute("data-active", "")
  await expect(all).toHaveAttribute("data-active", "")

  await gotoHydrated(page, "/my-issues")
  await expect(page).toHaveURL(/\/my-issues/)
  await expect(mine).toHaveAttribute("data-active", "")
  await expect(all).not.toHaveAttribute("data-active", "")
})

test("cliques rápidos na mesma seção persistem o último estado", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const header = sidebar(page).getByRole("button", {
    exact: true,
    name: "Seus times",
  })
  await expect(header).toHaveAttribute("aria-expanded", "true")

  // Three clicks before any answer: the writes queue per key, so the row
  // ends on the last click (collapsed) — never on an earlier one.
  const writes: string[] = []
  page.on("response", (response) => {
    if (response.request().method() === "POST" && response.ok()) {
      writes.push(response.url())
    }
  })
  await header.click()
  await header.click()
  await header.click()
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await expect
    .poll(() => writes.length, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(3)

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await expect(sidebar(page).getByTestId("sidebar-team")).toHaveCount(0)
})

test("colapso de seção e de time persiste após reload, já no SSR", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  const workspaceHeader = sidebar(page).getByRole("button", {
    exact: true,
    name: "Workspace",
  })
  const teamToggle = sidebar(page).getByRole("button", {
    name: "Recolher Platform",
  })
  await expect(workspaceHeader).toHaveAttribute("aria-expanded", "true")
  await expect(
    sidebar(page)
      .getByTestId("sidebar-workspace")
      .getByRole("link", { name: "Projetos" }),
  ).toBeVisible()

  await toggleAndPersist(page, workspaceHeader)
  await expect(workspaceHeader).toHaveAttribute("aria-expanded", "false")
  await expect(
    sidebar(page)
      .getByTestId("sidebar-workspace")
      .getByRole("link", { name: "Projetos" }),
  ).toHaveCount(0)
  await toggleAndPersist(page, teamToggle)
  const expandTeam = sidebar(page).getByRole("button", {
    name: "Expandir Platform",
  })
  await expect(expandTeam).toHaveAttribute("aria-expanded", "false")
  await expect(
    sidebar(page)
      .getByTestId("sidebar-team")
      .getByRole("link", { name: "Issues" }),
  ).toHaveCount(0)

  // The first HTML already carries the collapsed state: no flash after
  // hydration, and the preference survives a full document request.
  const response = await page.request.get("/issues")
  const html = await response.text()
  expect(html).toMatch(/data-collapsed=""[^>]*data-testid="sidebar-workspace"/)
  expect(html).toMatch(/data-collapsed=""[^>]*data-testid="sidebar-team"/)

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(workspaceHeader).toHaveAttribute("aria-expanded", "false")
  await expect(expandTeam).toHaveAttribute("aria-expanded", "false")
  await expect(
    sidebar(page).getByRole("button", { exact: true, name: "Seus times" }),
  ).toHaveAttribute("aria-expanded", "true")

  // And it reopens the same way.
  await workspaceHeader.click()
  await expect(
    sidebar(page)
      .getByTestId("sidebar-workspace")
      .getByRole("link", { name: "Projetos" }),
  ).toBeVisible()
  await expandTeam.click()
  await expect(
    sidebar(page)
      .getByTestId("sidebar-team")
      .getByRole("link", { name: "Issues" }),
  ).toBeVisible()
})

test("em 390px a sidebar fica off-canvas e a faixa do painel abre composer e navegação", async ({
  page,
}) => {
  await page.setViewportSize({ height: 844, width: 390 })
  await signUpWithWorkspace(page)

  await expect(sidebar(page)).toBeHidden()

  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(composer).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(composer).not.toBeVisible()

  const openNav = page.getByTestId("mobile-nav-toggle")
  await openNav.click()
  const drawer = page.locator('[data-slot="sidebar"][data-mobile="true"]')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByTestId("sidebar-team")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(drawer).toHaveCount(0)
  await expect(openNav).toBeFocused()

  await openNav.click()
  await expect(drawer).toBeVisible()
  await drawer.getByRole("link", { name: "Inbox" }).click()
  await expect(page).toHaveURL(/\/inbox$/)
  await expect(drawer).toHaveCount(0)
})

test("em 390px Esc no menu do usuário fecha só o menu e o drawer fica", async ({
  page,
}) => {
  await page.setViewportSize({ height: 844, width: 390 })
  await signUpWithWorkspace(page)

  const openNav = page.getByTestId("mobile-nav-toggle")
  await openNav.click()
  const drawer = page.locator('[data-slot="sidebar"][data-mobile="true"]')
  await expect(drawer).toBeVisible()
  await drawer.getByTestId("workspace-switcher").click()
  // The menu is portaled out of the drawer.
  const menu = page.getByRole("menu")
  await expect(menu).toBeVisible()

  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
  await expect(drawer).toBeVisible()
  await expect(openNav).not.toBeFocused()

  await page.keyboard.press("Escape")
  await expect(drawer).toHaveCount(0)
  await expect(openNav).toBeFocused()
})
