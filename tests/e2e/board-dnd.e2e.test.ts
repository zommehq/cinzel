import { expect, type Locator, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

const password = "cinzel-dev-password"

// Playwright's `dragTo` drops nothing when the target's centre lies outside
// the viewport (the scroll into view breaks the native drag), so the board
// gets a viewport wide enough for its five status or priority columns.
test.use({ viewport: { height: 900, width: 1800 } })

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
    .fill(`board-${suffix}@example.com`)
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

/** Creates through the composer from the list and returns the issue id. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url().split("/").at(-1) ?? ""
}

function column(page: Page, label: string): Locator {
  return page.locator('[data-slot="board-column"]', {
    has: page.getByRole("heading", { level: 2, name: label, exact: true }),
  })
}

/** `has` is resolved from the card itself, so the inner locator is page-rooted. */
function card(page: Page, scope: Locator | Page, key: string): Locator {
  return scope.locator('[data-slot="board-card"]', {
    has: page.getByText(key, { exact: true }),
  })
}

/**
 * The board now drags through the diceui kanban (dnd-kit), which listens to
 * pointer events with a 2px activation distance — not the native HTML5 drag
 * the board used to expose. So the spec presses on the card, steps past the
 * activation threshold, crosses to the target's centre in small steps (so
 * dnd-kit tracks the pointer and resolves the column under it) and releases
 * there. The assertions on the move itself are unchanged.
 */
async function dragByPointer(page: Page, source: Locator, target: Locator) {
  const from = await source.boundingBox()
  const to = await target.boundingBox()
  if (!from || !to) throw new Error("drag bounding boxes not found")
  const sx = from.x + from.width / 2
  const sy = from.y + from.height / 2
  const tx = to.x + to.width / 2
  const ty = to.y + to.height / 2
  await page.mouse.move(sx, sy)
  await page.mouse.down()
  // Step clearly past the MouseSensor's 2px activation distance first.
  await page.mouse.move(sx + 4, sy + 4, { steps: 2 })
  await page.mouse.move(tx, ty, { steps: 20 })
  await page.waitForTimeout(80)
  await page.mouse.up()
}

/** Picks a focused card up, arrows it toward `arrow` and drops it there. */
async function keyboardMove(page: Page, handle: Locator, arrow = "ArrowRight") {
  await handle.focus()
  await page.keyboard.press("Space")
  await page.waitForTimeout(80)
  await page.keyboard.press(arrow)
  await page.waitForTimeout(80)
  await page.keyboard.press("Space")
}

test("arrastar um card para Concluída persiste, audita e volta em caso de erro", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Card arrastável")
  const secondId = await createIssue(page, "Card que falha")

  await gotoHydrated(page, "/board")
  const todo = column(page, "A fazer")
  const done = column(page, "Concluída")
  await expect(card(page, todo, "PLA-1")).toBeVisible()
  await expect(card(page, todo, "PLA-2")).toBeVisible()
  await expect(todo).toContainText("2")

  // Native HTML5 drag: the drop rewrites the status through the command.
  await dragByPointer(page, card(page, todo, "PLA-1"), done)
  await expect(card(page, done, "PLA-1")).toBeVisible()
  await expect(card(page, todo, "PLA-1")).toHaveCount(0)
  await expect(
    page.locator('[data-slot="board-card"][data-pending]'),
  ).toHaveCount(0)

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(card(page, column(page, "Concluída"), "PLA-1")).toBeVisible()
  await expect(card(page, column(page, "A fazer"), "PLA-1")).toHaveCount(0)

  // The server refuses the second move: the card returns to its column and
  // the reason is shown as a recoverable notice.
  await page.route("**/_serverFn/**", async (route) => {
    const request = route.request()
    if (request.method() === "POST" && request.postData()?.includes(secondId)) {
      await route.fulfill({ body: "boom", status: 500 })
      return
    }
    await route.continue()
  })
  await dragByPointer(
    page,
    card(page, column(page, "A fazer"), "PLA-2"),
    column(page, "Concluída"),
  )
  const notice = page.getByTestId("board-error")
  await expect(notice).toContainText("PLA-2")
  await expect(card(page, column(page, "A fazer"), "PLA-2")).toBeVisible()
  await expect(card(page, column(page, "Concluída"), "PLA-2")).toHaveCount(0)
  await page.unroute("**/_serverFn/**")
  await notice.getByRole("button", { name: "Fechar aviso" }).click()
  await expect(notice).toHaveCount(0)

  // A card is locked only while its command is in flight: with the first
  // POST held at the network edge a second drag on the same card starts
  // nothing; once acked, and even with the reload (the loader GETs) still
  // held, the card moves again from where the user sees it.
  let releaseCommand = () => {}
  const commandHeld = new Promise<void>((resolve) => {
    releaseCommand = resolve
  })
  let releaseRefresh = () => {}
  const refreshHeld = new Promise<void>((resolve) => {
    releaseRefresh = resolve
  })
  const posts: string[] = []
  let refreshes = 0
  await page.route("**/_serverFn/**", async (route) => {
    const request = route.request()
    if (request.method() === "POST" && request.postData()?.includes(secondId)) {
      posts.push(request.postData() ?? "")
      if (posts.length === 1) await commandHeld
    } else if (request.method() === "GET" && posts.length > 0) {
      refreshes += 1
      await refreshHeld
    }
    await route.continue()
  })
  await dragByPointer(
    page,
    card(page, column(page, "A fazer"), "PLA-2"),
    column(page, "Em andamento"),
  )
  const pending = card(page, column(page, "Em andamento"), "PLA-2")
  await expect(pending).toHaveAttribute("data-pending", "")
  await dragByPointer(page, pending, column(page, "Concluída"))
  await expect(pending).toHaveAttribute("data-pending", "")
  expect(posts).toHaveLength(1)

  // Acked, reload held: unlocked, and the next drop plans from the overlay.
  releaseCommand()
  await expect.poll(() => refreshes).toBeGreaterThan(0)
  await expect(pending).not.toHaveAttribute("data-pending", "")
  await dragByPointer(page, pending, column(page, "Concluída"))
  await expect.poll(() => posts.length).toBe(2)
  // seroval writes the `status` key and the string value `done` apart.
  expect(posts[1]).toContain('"status"')
  expect(posts[1]).toContain('"s":"done"')
  await expect(card(page, column(page, "Concluída"), "PLA-2")).toBeVisible()

  releaseRefresh()
  // Let every held GET finish before the route goes away.
  await expect
    .poll(async () => page.evaluate(() => document.readyState))
    .toBe("complete")
  await expect(
    page.locator('[data-slot="board-card"][data-pending]'),
  ).toHaveCount(0)
  await expect(card(page, column(page, "Concluída"), "PLA-2")).toBeVisible()
  await page.waitForLoadState("networkidle")
  await page.unroute("**/_serverFn/**")
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(card(page, column(page, "Concluída"), "PLA-2")).toBeVisible()

  // The status icon still cycles on the board (the touch fallback); it goes
  // through the same protocol as a drop, so the card lands in the column.
  // `exact`: the card handle is a `role=button` whose name embeds this label,
  // so the unqualified match would be ambiguous with the card itself.
  await page
    .getByRole("button", {
      exact: true,
      name: "Avançar status de PLA-2 (Concluída)",
    })
    .click()
  await expect(card(page, column(page, "A fazer"), "PLA-2")).toBeVisible()
  await expect(
    page.locator('[data-slot="board-card"][data-pending]'),
  ).toHaveCount(0)

  // PLA-2's trail has exactly three status events (in progress, done, todo):
  // the failed drop never reached the command and the locked gesture was
  // dropped on the floor.
  await card(page, page, "PLA-2").getByRole("link").click()
  await expect(page).toHaveURL(new RegExp(`/issues/${secondId}$`))
  // The trail lives behind the "Atividade" tab (default is comments).
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o status")).toHaveCount(3)
})

// dnd-kit's keyboard gesture: the card handle is focusable, space picks it
// up, an arrow crosses to the next column and space drops it. Escape puts a
// picked-up card back where it was.
test("o teclado pega o card, o move entre colunas e solta", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Card do teclado")

  await gotoHydrated(page, "/board")
  const todo = column(page, "A fazer")
  const inProgress = column(page, "Em andamento")
  const handle = card(page, todo, "PLA-1")

  // The columns run [Em andamento, A fazer, Backlog, Concluída], so the
  // forward status move (todo → in progress) is to the LEFT.
  await keyboardMove(page, handle, "ArrowLeft")
  await expect(card(page, inProgress, "PLA-1")).toBeVisible()
  await expect(card(page, todo, "PLA-1")).toHaveCount(0)
  await expect(
    page.locator('[data-slot="board-card"][data-pending]'),
  ).toHaveCount(0)

  // Escape cancels: the picked-up card stays in its column. The handle is
  // now in the column the drop landed in, so re-target it there.
  const movedHandle = card(page, inProgress, "PLA-1")
  await movedHandle.focus()
  await page.keyboard.press("Space")
  await page.waitForTimeout(80)
  await page.keyboard.press("ArrowRight")
  await page.waitForTimeout(80)
  await page.keyboard.press("Escape")
  await expect(card(page, inProgress, "PLA-1")).toBeVisible()
  await expect(
    page.locator('[data-slot="board-card"][data-pending]'),
  ).toHaveCount(0)

  // The move persisted: a reload keeps the card where the drop left it.
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(card(page, column(page, "Em andamento"), "PLA-1")).toBeVisible()
})

test("quadro e lista compartilham a query, colunas seguem o agrupamento e canceladas ficam ocultas", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "Primeira")
  await createIssue(page, "Segunda")

  await gotoHydrated(page, "/board")
  // Filters live in the URL exactly as on the list.
  await page.getByTestId("issue-filters-trigger").click()
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Status" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Status" })
      .getByRole("menuitemcheckbox", { name: /^A fazer/ }),
  )
  await expect(page).toHaveURL(/\/board\?.*status=todo/)
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("issue-filter-chips")).toContainText("A fazer")

  // Group by priority: columns become the priority scale and the drop
  // rewrites the priority.
  await page.getByTestId("issue-display-trigger").click()
  // "Prioridade" is both a grouping and an order; the grouping list comes first.
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("menuitemradio", { name: "Prioridade", checked: false })
    .first()
    .click()
  await expect(page).toHaveURL(/group=priority/)
  await expect(page).toHaveURL(/status=todo/)
  await page.keyboard.press("Escape")
  const none = column(page, "Nenhuma")
  const urgent = column(page, "Urgente")
  await expect(card(page, none, "PLA-1")).toBeVisible()
  await dragByPointer(page, card(page, none, "PLA-1"), urgent)
  await expect(card(page, urgent, "PLA-1")).toBeVisible()
  // Let the priority write settle (leave the pending state) before the
  // reload, or the reload aborts the in-flight command and the move is lost.
  await expect(
    page.locator('[data-slot="board-card"][data-pending]'),
  ).toHaveCount(0)
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(card(page, column(page, "Urgente"), "PLA-1")).toBeVisible()

  // Board → list keeps filter and grouping in the URL.
  await page.getByRole("button", { name: "Lista", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\?/)
  await expect(page).toHaveURL(/group=priority/)
  await expect(page).toHaveURL(/status=todo/)
  await expect(page.getByTestId("issue-filter-chips")).toContainText("A fazer")

  // Back on the status board: canceled is hidden until asked for, and a
  // card dropped there disappears with the column.
  await gotoHydrated(page, "/board")
  await expect(column(page, "Cancelada")).toHaveCount(0)
  const toggle = page.getByTestId("board-toggle-canceled")
  await expect(toggle).toHaveText("Mostrar canceladas")
  await toggle.click()
  await expect(column(page, "Cancelada")).toBeVisible()
  await dragByPointer(
    page,
    card(page, column(page, "A fazer"), "PLA-2"),
    column(page, "Cancelada"),
  )
  await expect(card(page, column(page, "Cancelada"), "PLA-2")).toBeVisible()
  await toggle.click()
  await expect(column(page, "Cancelada")).toHaveCount(0)
  await expect(toggle).toContainText("Mostrar canceladas")
  await expect(toggle).toContainText("1")
  await expect(card(page, page, "PLA-2")).toHaveCount(0)

  // The column menu toggles the same column when the filter does not force it.
  const todoColumn = column(page, "A fazer")
  await todoColumn.hover()
  await todoColumn.getByTestId("board-column-menu").click()
  // The menu item is portaled out of the column.
  const columnToggle = page.getByTestId("board-column-toggle-canceled")
  await expect(columnToggle).toContainText("Mostrar canceladas")
  await columnToggle.click()
  await expect(column(page, "Cancelada")).toBeVisible()
  await todoColumn.hover()
  await todoColumn.getByTestId("board-column-menu").click()
  await expect(columnToggle).toHaveText("Ocultar canceladas")
  await columnToggle.click()
  await expect(column(page, "Cancelada")).toHaveCount(0)
  await expect(toggle).toContainText("Mostrar canceladas")

  // The column `+` seeds the composer with the column's status, which the
  // composer writes right after the create.
  const inProgress = column(page, "Em andamento")
  await inProgress.hover()
  await inProgress
    .getByRole("button", { name: "Criar issue em Em andamento" })
    .click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer
    .getByRole("textbox", { name: "Título" })
    .fill("Nascida em andamento")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  // The status is written right after the create; wait for the detail to
  // show it before leaving, or the navigation aborts that request.
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")
  await gotoHydrated(page, "/board")
  await expect(card(page, column(page, "Em andamento"), "PLA-3")).toBeVisible()

  // A status filter that includes canceled forces that column. Hide is a
  // no-op there, so neither the toolbar nor the column menu offers it.
  await gotoHydrated(page, "/board?status=canceled")
  await expect(column(page, "Cancelada")).toBeVisible()
  await expect(card(page, column(page, "Cancelada"), "PLA-2")).toBeVisible()
  await expect(page.getByTestId("board-toggle-canceled")).toHaveCount(0)
  await expect(page.getByTestId("board-column-menu")).toHaveCount(0)
  await expect(page.getByTestId("board-column-toggle-canceled")).toHaveCount(0)

  // List → board through the display options keeps filter and grouping.
  await gotoHydrated(page, "/issues?status=in_progress&group=priority")
  await page.getByTestId("issue-display-trigger").click()
  await page
    .getByRole("menu", { name: "Exibição" })
    .getByRole("tab", { name: "Quadro" })
    .click()
  await expect(page).toHaveURL(/\/board\?/)
  await expect(page).toHaveURL(/status=in_progress/)
  await expect(page).toHaveURL(/group=priority/)
  await expect(page.getByTestId("issue-filter-chips")).toContainText(
    "Em andamento",
  )
  await expect(card(page, column(page, "Nenhuma"), "PLA-3")).toBeVisible()
  await expect(card(page, page, "PLA-1")).toHaveCount(0)
})

test("Limpar filtro só aparece com filtro além do time e mantém o time", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, "No quadro")
  await page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByRole("link", { name: "Quadro", exact: true })
    .click()
  await expect(page).toHaveURL(/\/board\?team=/)
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)

  await page.getByTestId("issue-filters-trigger").click()
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Status" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Status" })
      .getByRole("menuitemcheckbox", { name: /^A fazer/ }),
  )
  await expect(page).toHaveURL(/team=/)
  await expect(page).toHaveURL(/status=todo/)
  await page.keyboard.press("Escape")

  const clear = page.getByRole("button", { name: "Limpar filtros" })
  await expect(clear).toBeVisible()
  await clear.click()
  await expect(page).toHaveURL(/\/board\?team=/)
  await expect(page).not.toHaveURL(/status=/)
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)
  await expect(card(page, page, "PLA-1")).toBeVisible()
})
