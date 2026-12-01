import {
  type Browser,
  expect,
  type Page,
  type Route,
  test,
} from "@playwright/test"

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `${prefix}-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function developmentCode(page: Page) {
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  return code
}

/** Sign-up and activation; where the user lands depends on pending invites. */
async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const code = await developmentCode(page)
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
}

async function createWorkspace(page: Page, name: string) {
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function inviteMember(page: Page, email: string) {
  await gotoHydrated(page, "/settings/members")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(email)
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url()
}

async function commentOn(page: Page, issueUrl: string, body: string) {
  await gotoHydrated(page, issueUrl)
  const textbox = page.getByRole("textbox", { name: "Escreva um comentário…" })
  const submit = page.getByRole("button", { name: "Comentar" })
  // On slow runners the composer can re-render right after hydration and
  // drop a fill that landed first; fill again until the button enables.
  await expect(async () => {
    await textbox.fill(body)
    await expect(submit).toBeEnabled({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
  await submit.click()
  await expect(page.getByText(body)).toBeVisible()
}

function rows(page: Page) {
  return page.getByTestId("notification-row")
}

/**
 * The inbox list virtualizes past 50 rows: only the rows near its visible
 * window are mounted, so long-list counts are read from the list itself.
 */
async function expectRowCount(page: Page, count: number) {
  await expect(page.getByTestId("inbox-rows")).toHaveAttribute(
    "data-row-count",
    String(count),
  )
}

/**
 * Scrolls the list's own scroller to one edge until the row there is
 * mounted (the spacer on that edge is gone or empty); measured heights can
 * grow the list after the first scroll, hence the retry.
 */
async function scrollRows(page: Page, edge: "end" | "start") {
  const list = page.getByTestId("inbox-rows")
  await expect(async () => {
    const atEdge = await list.evaluate((element, to) => {
      element.scrollTop = to === "end" ? element.scrollHeight : 0
      const spacer =
        to === "end" ? element.lastElementChild : element.firstElementChild
      return (
        spacer?.getAttribute("data-slot") !== "virtual-spacer" ||
        spacer.getBoundingClientRect().height === 0
      )
    }, edge)
    expect(atEdge).toBe(true)
  }).toPass({ timeout: 5_000 })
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

/** A project led by `leadName` with one posted update, as the page's user. */
async function postProjectUpdate(page: Page, name: string, leadName: string) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page.locator("#create-project-lead").click()
  await page.getByRole("option", { exact: true, name: leadName }).click()
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await page.locator("#post-update-button").click()
  await page.locator("#project-update-health").click()
  await page.getByRole("option", { exact: true, name: "No caminho" }).click()
  await page.locator("#project-update-body").fill("Primeiro update do projeto.")
  await page.locator("#project-update-submit").click()
  await expect(page.locator("[data-project-update-composer]")).toHaveCount(0)
}

/** Ana owns the workspace, Bia is invited and creates one issue. */
async function setupPair(browser: Browser, ana: Page) {
  const biaEmail = uniqueEmail("bia")
  await activateAccount(ana, "Ana", uniqueEmail("ana"))
  await createWorkspace(ana, "Acme Inbox")
  await inviteMember(ana, biaEmail)
  const biaContext = await browser.newContext({ locale: "pt-BR" })
  const bia = await biaContext.newPage()
  await activateAccount(bia, "Bia", biaEmail)
  await expect(bia).toHaveURL(/\/issues$/)
  const issueUrl = await createIssue(bia, "Issue da Bia")
  return { bia, biaContext, issueUrl }
}

/**
 * Posts `count` comments as the page's user by replaying the request of one
 * real comment: the same server-function URL and JSON envelope, only the
 * body changes. Faster than the form and still the app's own write path.
 */
async function commentMany(
  page: Page,
  issueUrl: string,
  prefix: string,
  count: number,
) {
  await gotoHydrated(page, issueUrl)
  await page
    .getByRole("textbox", { name: "Escreva um comentário…" })
    .fill(`${prefix} 0`)
  const [request] = await Promise.all([
    page.waitForRequest(
      (candidate) =>
        candidate.method() === "POST" &&
        candidate.url().includes("/_serverFn/"),
    ),
    page.getByRole("button", { name: "Comentar" }).click(),
  ])
  await expect(page.getByText(`${prefix} 0`)).toBeVisible()
  const template = request.postData() ?? ""
  const headers = {
    "content-type": "application/json",
    origin: new URL(request.url()).origin,
    referer: request.headers().referer ?? issueUrl,
    "x-server-function-format": request.headers()["x-server-function-format"],
  }
  const batch = 10
  for (let start = 1; start < count; start += batch) {
    const end = Math.min(start + batch, count)
    const responses = await Promise.all(
      Array.from({ length: end - start }, (_, offset) =>
        page.request.post(request.url(), {
          data: template.replace(`${prefix} 0`, `${prefix} ${start + offset}`),
          headers,
        }),
      ),
    )
    for (const response of responses) expect(response.status()).toBe(200)
  }
}

test("comentário de A na issue de B chega só na inbox de B; abrir, ler, marcar todas e apagar", async ({
  browser,
  page,
}) => {
  // This two-user lifecycle also creates a project and exercises its inbox pane.
  test.slow()
  // Ana owns the workspace and invites Bia, who lands straight in it and
  // creates the issue; Ana comments on it. The creator is a recipient, the
  // actor never is.
  const { bia, biaContext, issueUrl } = await setupPair(browser, page)
  await commentOn(page, issueUrl, "Ana passou por aqui")

  await gotoHydrated(page, "/inbox")
  await expect(page.getByText("Sua inbox está vazia.")).toBeVisible()
  await expect(rows(page)).toHaveCount(0)
  const inboxHeader = page.locator("[data-slot=page-header] header")
  for (const width of [1280, 390]) {
    await page.setViewportSize({ height: 800, width })
    await expect
      .poll(async () =>
        inboxHeader.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      )
      .toBe(true)
  }
  await page.setViewportSize({ height: 720, width: 1280 })

  await gotoHydrated(bia, "/inbox")
  const row = rows(bia).first()
  await expect(rows(bia)).toHaveCount(1)
  await expect(row).toHaveAttribute("data-unread", "true")
  await expect(row).toContainText("Ana comentou em PLA-1")
  await expect(row).toContainText("PLA-1 · Issue da Bia")
  await expect(bia.getByText("Selecione uma notificação.")).toBeVisible()
  await expect(bia.getByText("Tudo em dia")).toHaveCount(0)
  await expect(bia.getByText("1 não lida", { exact: true })).toBeVisible()

  // Opening marks the row read and shows the issue beside it, with the
  // comment and the property pickers of the detail page.
  await row.getByRole("link").click()
  await expect(bia).toHaveURL(/\/inbox\?.*issue=[0-9a-f-]+/)
  await expect(row).toHaveAttribute("data-unread", "false")
  await expect(row).toHaveAttribute("data-active", "true")
  const detail = bia.getByTestId("inbox-issue")
  await expect(
    detail.getByRole("heading", { name: "Issue da Bia" }),
  ).toBeVisible()
  await expect(detail.getByTestId("inbox-comment")).toContainText(
    "Ana passou por aqui",
  )
  await expect(detail.getByTestId("picker-status")).toBeVisible()
  await expect(
    detail.getByRole("link", { name: "Abrir issue" }),
  ).toHaveAttribute("href", /\/issues\/[0-9a-f-]+$/)

  // `U` toggles the open row back to unread, and the button toggles again.
  await bia.keyboard.press("u")
  await expect(row).toHaveAttribute("data-unread", "true")
  await row.hover()
  await row.getByRole("button", { name: "Marcar como lida" }).click()
  await expect(row).toHaveAttribute("data-unread", "false")

  // A reply from the inbox reaches the issue and notifies Ana this time:
  // she commented before, Bia is the actor.
  await detail
    .getByRole("textbox", { name: "Escreva um comentário…" })
    .fill("Bia respondeu da inbox")
  await detail.getByRole("button", { name: "Comentar" }).click()
  await expect(detail.getByTestId("inbox-comment")).toHaveCount(2)
  await gotoHydrated(page, "/inbox")
  await expect(rows(page)).toHaveCount(1)
  await expect(rows(page).first()).toContainText("Bia comentou em PLA-1")

  // A second event for Bia; "mark all" clears every dot and disables itself.
  await commentOn(page, issueUrl, "Ana de novo")
  await gotoHydrated(bia, "/inbox")
  await expect(rows(bia)).toHaveCount(2)
  await expect(
    bia.locator("[data-testid='notification-row'][data-unread='true']"),
  ).toHaveCount(1)
  const markAll = bia.getByTestId("inbox-mark-all-read")
  await expect(markAll).toBeEnabled()
  await markAll.click()
  await expect(
    bia.locator("[data-testid='notification-row'][data-unread='true']"),
  ).toHaveCount(0)
  await expect(bia.getByText("Tudo em dia")).toBeVisible()
  await expect(bia.getByText("1 não lida", { exact: true })).toHaveCount(0)
  await expect(markAll).toBeDisabled()

  // The unread filter is empty now; "all" still lists both.
  const header = bia.locator('[data-slot="page-header"]')
  await header.getByRole("tab", { exact: true, name: "Não lidas" }).click()
  await expect(bia).toHaveURL(/filter=unread/)
  await expect(bia.getByText("Nenhuma notificação não lida.")).toBeVisible()
  await header.getByRole("tab", { exact: true, name: "Todas" }).click()
  await expect(rows(bia)).toHaveCount(2)

  // 390px: list first, then the detail alone with a way back.
  await bia.setViewportSize({ height: 844, width: 390 })
  await gotoHydrated(bia, "/inbox")
  await expect(bia.getByTestId("inbox-list")).toBeVisible()
  await expect(bia.getByTestId("inbox-detail")).toBeHidden()
  await rows(bia).first().getByRole("link").click()
  await expect(bia.getByTestId("inbox-detail")).toBeVisible()
  await expect(bia.getByTestId("inbox-list")).toBeHidden()
  await expect(bia.getByTestId("header-search")).toBeVisible()
  await expect(bia.getByTestId("header-new-issue")).toBeVisible()
  await expect(bia.locator('[data-slot="page-header"]')).toHaveCount(1)
  await expect(
    detail.getByRole("heading", { name: "Issue da Bia" }),
  ).toBeVisible()
  await bia.getByTestId("inbox-back").click()
  await expect(bia.getByTestId("inbox-list")).toBeVisible()
  await expect(bia.getByTestId("inbox-detail")).toBeHidden()
  await expect(bia).not.toHaveURL(/n=/)
  await bia.setViewportSize({ height: 720, width: 1280 })

  // Delete from the row button, then the open one with Backspace.
  await gotoHydrated(bia, "/inbox")
  await rows(bia).first().hover()
  await rows(bia).first().getByRole("button", { name: "Apagar" }).click()
  await expect(rows(bia)).toHaveCount(1)
  await rows(bia).first().getByRole("link").click()
  await expect(rows(bia).first()).toHaveAttribute("data-active", "true")
  await bia.keyboard.press("Backspace")
  await expect(rows(bia)).toHaveCount(0)
  await expect(bia.getByText("Sua inbox está vazia.")).toBeVisible()
  await expect(bia).not.toHaveURL(/n=/)

  // A project update notifies the lead; opening it shows the project pane
  // and focus lands on its heading.
  await postProjectUpdate(page, "Projeto da Ana", "Bia")
  await gotoHydrated(bia, "/inbox")
  await expect(rows(bia)).toHaveCount(1)
  await expect(rows(bia).first()).toContainText(
    "Ana publicou um update em Projeto da Ana",
  )
  await rows(bia).first().getByRole("link").click()
  await expect(bia.getByTestId("inbox-project")).toBeVisible()
  await expect(bia.getByTestId("inbox-project-title")).toHaveText(
    "Projeto da Ana",
  )
  await expect(bia.getByTestId("inbox-project-title")).toBeFocused()
  await expect(
    bia.getByRole("link", { name: "Abrir projeto" }),
  ).toHaveAttribute("href", /\/projects\/[0-9a-f-]+$/)
  await expect(rows(bia).first()).toHaveAttribute("data-unread", "false")

  await biaContext.close()
})

test("notificação aberta sobrevive ao filtro de não lidas e 'carregar mais' alcança a 101ª", async ({
  browser,
  page,
}) => {
  test.setTimeout(150_000)
  const { bia, biaContext, issueUrl } = await setupPair(browser, page)
  // Solid 2 reactivity diagnostics are console warnings; none may fire on
  // the arrival-by-URL flow (or anywhere else in this scenario).
  const diagnostics: string[] = []
  bia.on("console", (message) => {
    if (message.text().includes("STRICT_READ_UNTRACKED")) {
      diagnostics.push(message.text())
    }
  })
  await commentOn(page, issueUrl, "Primeira da Ana")
  await commentOn(page, issueUrl, "Segunda da Ana")

  // Under the unread filter, opening reads the row and it leaves the list;
  // the detail stays open and `U` still targets it, bringing it back.
  await gotoHydrated(bia, "/inbox?filter=unread")
  await expect(rows(bia)).toHaveCount(2)
  const openedId = await rows(bia).first().getAttribute("data-notification-id")
  const opened = bia.locator(`[data-notification-id="${openedId}"]`)
  await rows(bia).first().getByRole("link").click()
  await expect(bia).toHaveURL(new RegExp(`n=${openedId}`))
  await expect(opened).toHaveCount(0)
  await expect(rows(bia)).toHaveCount(1)
  await expect(bia.getByTestId("inbox-issue")).toBeVisible()
  await bia.keyboard.press("u")
  await expect(opened).toHaveAttribute("data-unread", "true")
  await expect(opened).toHaveAttribute("data-active", "true")
  await expect(rows(bia)).toHaveCount(2)

  // Arriving by URL on that unread row reads it on arrival (it leaves the
  // unread list again); `U` and `Backspace` keep working on it.
  await gotoHydrated(bia, bia.url())
  await expect(opened).toHaveCount(0)
  await bia.keyboard.press("u")
  await expect(opened).toHaveAttribute("data-unread", "true")
  await bia.keyboard.press("u")
  await expect(opened).toHaveCount(0)
  await bia.keyboard.press("Backspace")
  await expect(bia).not.toHaveURL(/n=/)
  await expect(rows(bia)).toHaveCount(1)
  const header = bia.locator('[data-slot="page-header"]')
  await header.getByRole("tab", { exact: true, name: "Todas" }).click()
  await expect(rows(bia)).toHaveCount(1)
  const survivorId = await rows(bia)
    .first()
    .getAttribute("data-notification-id")

  // 101 more comments: page one holds 100, "load more" reaches the rest
  // and survives the reloads that mutations trigger.
  await commentMany(page, issueUrl, "Comentário em lote", 101)
  await gotoHydrated(bia, "/inbox")
  await expectRowCount(bia, 100)
  const loadMore = bia.getByTestId("inbox-load-more")
  await loadMore.click()
  await expectRowCount(bia, 102)
  await expect(loadMore).toHaveCount(0)
  await scrollRows(bia, "end")
  const oldest = rows(bia).last()
  await expect(oldest).toHaveAttribute("data-notification-id", survivorId ?? "")
  await oldest.scrollIntoViewIfNeeded()
  await oldest.getByRole("link").click()
  await expect(oldest).toHaveAttribute("data-active", "true")
  await expect(oldest).toHaveAttribute("data-unread", "false")
  await expectRowCount(bia, 102)
  await bia.keyboard.press("u")
  await expect(oldest).toHaveAttribute("data-unread", "true")
  await expectRowCount(bia, 102)

  // The same URL after a reload: the row is beyond the first page, so it
  // is resolved by id; arrival reads it and `U` still toggles it.
  const article = bia.getByTestId("inbox-issue")
  await gotoHydrated(bia, bia.url())
  await expectRowCount(bia, 100)
  await scrollRows(bia, "end")
  await expect(oldest).not.toHaveAttribute(
    "data-notification-id",
    survivorId ?? "",
  )
  await expect(article).toHaveAttribute("data-notification-read", "true")
  await bia.keyboard.press("u")
  await expect(article).toHaveAttribute("data-notification-read", "false")
  await bia.keyboard.press("u")
  await expect(article).toHaveAttribute("data-notification-read", "true")

  // Keyboard under the unread filter: `U` on the focused row moves focus to
  // the next row; opening a row moves it to the issue title.
  await gotoHydrated(bia, "/inbox?filter=unread")
  await expectRowCount(bia, 100)
  await bia.getByTestId("inbox-load-more").click()
  await expectRowCount(bia, 101)
  const focusedId = await rows(bia).nth(1).getAttribute("data-notification-id")
  const nextId = await rows(bia).nth(2).getAttribute("data-notification-id")
  await rows(bia).nth(1).getByRole("link").focus()
  await bia.keyboard.press("u")
  await expectRowCount(bia, 100)
  await expect(
    bia.locator(`[data-notification-id="${focusedId}"]`),
  ).toHaveCount(0)
  await expect(
    bia.locator(`[data-notification-id="${nextId}"] a`),
  ).toBeFocused()
  await rows(bia).first().getByRole("link").click()
  await expectRowCount(bia, 99)
  await expect(bia.getByTestId("inbox-issue-title")).toBeFocused()

  // "Mark all" with extra pages loaded under the unread filter empties the
  // whole list, not only the first page, and the global count disables it.
  await bia.getByTestId("inbox-mark-all-read").click()
  await expect(rows(bia)).toHaveCount(0)
  await expect(bia.getByText("Nenhuma notificação não lida.")).toBeVisible()
  await expect(bia.getByTestId("inbox-mark-all-read")).toBeDisabled()
  await expect(bia.getByTestId("inbox-load-more")).toHaveCount(0)
  await header.getByRole("tab", { exact: true, name: "Todas" }).click()
  await expectRowCount(bia, 100)
  await expect(bia.getByTestId("inbox-mark-all-read")).toBeDisabled()

  // A "load more" still in flight when the first page reloads with a new
  // notification: its rows start at a boundary that moved, so they are
  // discarded; the next "load more" starts at the new boundary and the row
  // that sat on the old one shows exactly once.
  await gotoHydrated(bia, "/inbox")
  await expectRowCount(bia, 100)
  await scrollRows(bia, "end")
  const boundaryId = await rows(bia).last().getAttribute("data-notification-id")
  await scrollRows(bia, "start")
  const isExtraPage = (url: URL) =>
    isServerFnCall("listNotificationsFn")(url) && url.href.includes("before")
  // Barrier, no fixed wait: the first extra-page request is held at the
  // network layer until the test releases it; every later one runs free.
  const barrier = {
    held: null as (() => void) | null,
    release: null as (() => void) | null,
  }
  const held = new Promise<void>((resolve) => {
    barrier.held = resolve
  })
  const released = new Promise<void>((resolve) => {
    barrier.release = resolve
  })
  const holdFirstExtraPage = async (route: Route) => {
    if (barrier.held) {
      barrier.held()
      barrier.held = null
      await released
    }
    await route.continue()
  }
  await bia.route(isExtraPage, holdFirstExtraPage)
  try {
    await bia.getByTestId("inbox-load-more").click()
    await held
    await expect(bia.getByTestId("inbox-load-more")).toBeDisabled()
    await commentOn(page, issueUrl, "Chegou durante o carregar mais")
    await rows(bia).first().hover()
    await rows(bia)
      .first()
      .getByRole("button", { name: "Marcar como não lida" })
      .click()
    // The first page has reloaded once the boundary row is no longer the
    // hundredth: the new notification pushed it out of the page.
    await expect(rows(bia).first()).toHaveAttribute("data-unread", "true")
    await scrollRows(bia, "end")
    await expect(rows(bia).last()).not.toHaveAttribute(
      "data-notification-id",
      boundaryId ?? "",
    )
  } finally {
    // Never leave the held request or the route behind, even on failure.
    barrier.release?.()
    await bia.unrouteAll({ behavior: "wait" })
  }
  await expect(bia.getByTestId("inbox-load-more")).toBeEnabled()
  await expectRowCount(bia, 100)
  await bia.getByTestId("inbox-load-more").click()
  await expectRowCount(bia, 103)
  // The boundary row now sits third from last, inside the window at the
  // end of the list: it shows exactly once.
  await scrollRows(bia, "end")
  await expect(
    bia.locator(`[data-notification-id="${boundaryId}"]`),
  ).toHaveCount(1)
  await expect(bia.getByTestId("inbox-load-more")).toHaveCount(0)

  expect(diagnostics).toEqual([])
  await biaContext.close()
})

test("responde pelo Inbox a um intake já aberto na sessão", async ({
  browser,
  page: ana,
}) => {
  test.setTimeout(120_000)
  const { bia, biaContext } = await setupPair(browser, ana)
  try {
    await bia.getByTestId("sidebar-team-intakes").first().click()
    await bia.getByRole("link", { name: "Novo intake" }).first().click()
    const title = "Dúvida sobre o intake da Bia"
    await bia.getByRole("textbox", { name: "Título" }).fill(title)
    await bia
      .getByRole("textbox", { name: "Contexto" })
      .fill("Fluxo de revisão.")
    await bia
      .getByRole("textbox", { name: "Resultado esperado" })
      .fill("Resposta preservada no histórico.")
    await bia.getByTestId("intake-submit").click()
    await expect(bia).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
    const intakeUrl = bia.url()
    await expect(bia.getByTestId("intake-status")).toHaveText("Aberto")

    await gotoHydrated(ana, intakeUrl)
    await ana
      .getByRole("textbox", { name: "Pergunta" })
      .fill("Qual resultado a equipe espera?")
    await ana.getByRole("button", { name: "Pedir esclarecimento" }).click()
    await expect(ana.getByTestId("intake-status")).toHaveText(
      "Precisa de informação",
    )

    await bia.getByRole("link", { name: "Inbox", exact: true }).first().click()
    const questionNotice = rows(bia).filter({ hasText: "pediu informação" })
    await expect(questionNotice).toHaveCount(1)
    await questionNotice.hover()
    await questionNotice.getByTestId("notification-toggle-read").click()
    await expect(questionNotice).toHaveAttribute("data-unread", "false")
    await questionNotice.getByRole("link").click()
    const noticeLink = bia.getByTestId("inbox-decision-link")
    await expect(noticeLink).toHaveAccessibleName("Abrir o intake")
    await expect(noticeLink).toHaveAttribute(
      "href",
      new URL(intakeUrl).pathname,
    )

    const decisionsTab = bia.getByTestId("inbox-tab-decisions")
    const decision = bia.getByTestId("pending-decision-row").filter({
      hasText: title,
    })
    await decisionsTab.click()
    await expect(decision).toHaveCount(1)
    await decision.getByRole("link").click()
    await expect(bia.getByTestId("intake-status")).toHaveText(
      "Precisa de informação",
    )
    const response = "A equipe espera uma resposta registrada."
    await bia.getByRole("textbox", { name: "Resposta" }).fill(response)
    await bia.getByRole("button", { name: "Registrar resposta" }).click()
    await expect(bia.getByTestId("intake-clarification")).toContainText(
      response,
    )

    await bia.getByRole("link", { name: "Inbox", exact: true }).first().click()
    await decisionsTab.click()
    await expect(decision).toHaveCount(0)
  } finally {
    await biaContext.close()
  }
})
