import { createRequire } from "node:module"
import {
  type Browser,
  expect,
  type Page,
  type Response,
  type Route,
  test,
} from "@playwright/test"
import { and, asc, eq } from "drizzle-orm"
import type { WorkspaceRole } from "@/lib/roles"
import type { WorkspaceActor } from "@/server/commands/actor"
import { setTelegramNotificationPreference } from "@/server/commands/notification-preference"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  startTelegramConnection,
} from "@/server/commands/telegram-connection"
import type { AppDatabase } from "@/server/commands/types"
import * as schema from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import {
  runTelegramTick,
  type TelegramTickResult,
} from "@/server/telegram-cron"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"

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
  const submit = page.getByRole("button", { name: "Continuar" })
  await expect(submit).toBeEnabled()
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await submit.click()
  await expect(page).toHaveURL(/\/[^/]+\/issues$/)
}

async function inviteMember(page: Page, email: string) {
  const settings = new URL(page.url())
  settings.searchParams.set("settings", "members")
  await gotoHydrated(page, settings.href)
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
  return { bia, biaContext, biaEmail, issueUrl }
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

/**
 * CIN-136: the decisions queue pages like the notification list. 202
 * intakes waiting on an answer: the first page holds 100, "load more"
 * reaches the rest, and a decision answered in the meantime is gone from
 * the next load — it does not come back on the page after it. The extra
 * page also fails twice on purpose: a revalidation whose own refetch dies
 * under an in-flight click (F2), and an interrupted request (F1) — both
 * show the alert, keep the button actionable, and the retry lands.
 */
test("fila de decisões pagina; falha de página alerta e o clique seguinte recupera", async ({
  browser,
  page: ana,
}) => {
  test.setTimeout(180_000)
  const { bia, biaContext } = await setupPair(browser, ana)
  try {
    // Bia creates the first intake through the form and the request and the
    // reply of the real creation are captured to replay the rest.
    await bia.getByTestId("sidebar-team-intakes").first().click()
    await bia.getByRole("link", { name: "Novo intake" }).first().click()
    await bia.getByRole("textbox", { name: "Título" }).fill("Intake 0000")
    await bia
      .getByRole("textbox", { name: "Contexto" })
      .fill("Contexto do lote.")
    await bia
      .getByRole("textbox", { name: "Resultado esperado" })
      .fill("Fila de decisões paginada.")
    const [createRequest, createResponse] = await Promise.all([
      bia.waitForRequest((request) =>
        isServerFnCall("createIntakeFn")(new URL(request.url())),
      ),
      bia.waitForResponse((response) =>
        isServerFnCall("createIntakeFn")(new URL(response.url())),
      ),
      bia.getByTestId("intake-submit").click(),
    ])
    await expect(bia).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
    const firstId = new URL(bia.url()).pathname.split("/").at(-1) ?? ""
    const template = createRequest.postData() ?? ""
    const headers = {
      "content-type": "application/json",
      origin: new URL(createRequest.url()).origin,
      referer: createRequest.headers().referer ?? bia.url(),
      "x-server-function-format":
        createRequest.headers()["x-server-function-format"],
    }
    // The server-function reply is a serialized envelope, so the ids are
    // read from the quoted uuids it carries; the ones that repeat in every
    // reply are the team and workspace the intake was created under.
    const uuidsIn = (text: string) =>
      text.match(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      ) ?? []
    const createText = await createResponse.text()
    expect(uuidsIn(createText)).toContain(firstId)
    const fixed = [...new Set(uuidsIn(createText))].filter(
      (id) => id !== firstId,
    )

    // 201 more intakes through the same server function: the app's own
    // write path, only the title changes. Their ids come from each reply.
    const ids = [firstId]
    const batch = 10
    const titles = Array.from(
      { length: 201 },
      (_, index) => `Intake ${String(index + 1).padStart(4, "0")}`,
    )
    for (let start = 0; start < titles.length; start += batch) {
      const responses = await Promise.all(
        titles.slice(start, start + batch).map((title) =>
          bia.request.post(createRequest.url(), {
            data: template.split("Intake 0000").join(title),
            headers,
          }),
        ),
      )
      for (const response of responses) {
        expect(response.status()).toBe(200)
        const created = uuidsIn(await response.text()).filter(
          (id) => !fixed.includes(id),
        )
        if (created.length !== 1)
          throw new Error(
            `createIntake reply ids: ${created.join(",") || "none"}`,
          )
        ids.push(created[0])
      }
    }

    // Ana asks on the first intake through the page, then the same question
    // goes to every other intake: each one becomes a wait for Bia.
    await gotoHydrated(ana, `/intakes/${firstId}`)
    const [askRequest] = await Promise.all([
      ana.waitForRequest((request) =>
        isServerFnCall("requestIntakeClarificationFn")(new URL(request.url())),
      ),
      (async () => {
        await ana
          .getByRole("textbox", { name: "Pergunta" })
          .fill("Qual resultado a equipe espera?")
        await ana.getByRole("button", { name: "Pedir esclarecimento" }).click()
      })(),
    ])
    const askTemplate = askRequest.postData() ?? ""
    const askHeaders = {
      "content-type": "application/json",
      origin: new URL(askRequest.url()).origin,
      referer: ana.url(),
      "x-server-function-format":
        askRequest.headers()["x-server-function-format"],
    }
    for (let start = 1; start < ids.length; start += batch) {
      const responses = await Promise.all(
        ids.slice(start, start + batch).map((id) =>
          ana.request.post(askRequest.url(), {
            data: askTemplate.split(firstId).join(id),
            headers: askHeaders,
          }),
        ),
      )
      for (const response of responses) expect(response.status()).toBe(200)
    }

    // The queue: 100 first rows, then the rest through "load more".
    await gotoHydrated(bia, "/inbox?tab=decisions")
    const queue = bia.getByTestId("pending-decision-rows")
    await expect(queue).toHaveAttribute("data-row-count", "100")
    const loadMore = bia.getByTestId("pending-decisions-load-more")
    await expect(loadMore).toBeVisible()
    // Rows keep linking to the record where the decision happens.
    await expect(
      bia.getByTestId("pending-decision-row").first().getByRole("link"),
    ).toHaveAttribute("href", /\/intakes\//)
    // The answered wait is the first row; its address proves later that a
    // resolved intake never re-enters a page.
    const answeredHref = await bia
      .getByTestId("pending-decision-row")
      .first()
      .getByRole("link")
      .getAttribute("href")

    // Review F2: a "load more" held in flight while the first page
    // revalidates, and the refresh's own refetch of the extra page then
    // fails. The click's page call is held at the network layer; the
    // client router then revalidates the route loader in place — no
    // remount, the section keeps its depth and epoch bookkeeping, and the
    // proof it happened is the refresh itself re-issuing the page call for
    // the new generation (a remounted section, at depth 0, never would).
    // A still-pending old request is no reason to lock the button: the
    // failed refresh hands it back while the old call is still held. The
    // retry from the current cursor then holds its own answer, and only
    // the current response advances the queue.
    const decisionsCall = (url: URL) =>
      isServerFnCall("listPendingDecisionsFn")(url) &&
      url.searchParams.get("payload")?.includes("cursor") === true
    let mode: "hold" | "reject" | "hold-retry" | "free" = "hold"
    let cursorCalls = 0
    const barrier = {
      held: null as (() => void) | null,
      release: null as (() => void) | null,
    }
    const retry = {
      held: null as (() => void) | null,
      release: null as (() => void) | null,
    }
    const held = new Promise<void>((resolve) => {
      barrier.held = resolve
    })
    const released = new Promise<void>((resolve) => {
      barrier.release = resolve
    })
    const retryHeld = new Promise<void>((resolve) => {
      retry.held = resolve
    })
    const retryReleased = new Promise<void>((resolve) => {
      retry.release = resolve
    })
    // Cursor calls carry the same payload, so the requests share one URL:
    // they are told apart by the handler's own call count, and each held
    // answer is captured from its route object.
    let resolveHeldAnswer: (answer: Response | null) => void = () => {}
    const heldAnswer = new Promise<Response | null>((resolve) => {
      resolveHeldAnswer = resolve
    })
    let resolveRetryAnswer: (answer: Response | null) => void = () => {}
    const retryAnswer = new Promise<Response | null>((resolve) => {
      resolveRetryAnswer = resolve
    })
    const holdThenFail = async (route: Route) => {
      cursorCalls += 1
      if (mode === "hold") {
        mode = "reject"
        barrier.held?.()
        barrier.held = null
        void released
          .then(async () => {
            await route.continue()
            return route.request().response()
          })
          .then(resolveHeldAnswer)
        return
      }
      if (mode === "reject") {
        mode = "hold-retry"
        await route.abort()
        return
      }
      if (mode === "hold-retry") {
        mode = "free"
        retry.held?.()
        retry.held = null
        void retryReleased
          .then(async () => {
            await route.continue()
            return route.request().response()
          })
          .then(resolveRetryAnswer)
        return
      }
      await route.continue()
    }
    await bia.route(decisionsCall, holdThenFail)
    try {
      await loadMore.click()
      await held
      const [refreshCall] = await Promise.all([
        bia.waitForRequest((request) => decisionsCall(new URL(request.url()))),
        bia.evaluate(() => {
          const router = window.__TSR_ROUTER__
          if (!router) throw new Error("TanStack client router not available")
          return router.invalidate()
        }),
      ])
      expect(decisionsCall(new URL(refreshCall.url()))).toBe(true)
      // The revalidation re-issued the extra page on its own: a second
      // cursor call, on top of the held one — the section kept its depth
      // through the reload instead of remounting at zero.
      await expect.poll(() => cursorCalls).toBe(2)
      await expect(bia.getByRole("alert")).toHaveText("Algo deu errado")
      await expect(queue).toHaveAttribute("data-row-count", "100")
      // The alert, the reset queue and the actionable button all land
      // while the old request is still pending: a red on the reviewed
      // candidate, whose dead click holds the flag until that answer.
      await expect(loadMore).toBeEnabled()
      // The retry starts from the current first page's cursor and holds
      // its own answer at the network layer.
      const [retryCall] = await Promise.all([
        bia.waitForRequest((request) => decisionsCall(new URL(request.url()))),
        loadMore.click(),
      ])
      expect(decisionsCall(new URL(retryCall.url()))).toBe(true)
      await retryHeld
      await expect(loadMore).toBeDisabled()
      // The superseded answer now arrives out of order. Dropped by the
      // epoch, it neither re-adds rows nor frees the button: only the
      // valid retry holds it, and the queue waits for the current answer.
      if (!barrier.release) throw new Error("held call never armed")
      barrier.release()
      expect((await heldAnswer)?.status()).toBe(200)
      await expect(queue).toHaveAttribute("data-row-count", "100")
      await expect(loadMore).toBeDisabled()
      // Only the current response advances the queue and clears the error.
      if (!retry.release) throw new Error("retry call never armed")
      retry.release()
      expect((await retryAnswer)?.status()).toBe(200)
      await expect(queue).toHaveAttribute("data-row-count", "200")
      await expect(bia.getByRole("alert")).toHaveCount(0)
      await expect(loadMore).toBeEnabled()
    } finally {
      barrier.release?.()
      retry.release?.()
      await bia.unrouteAll({ behavior: "wait" })
    }

    // Review F3: refresh both extra pages successfully after a decision on
    // the third page is answered elsewhere. The updated count can only come
    // from applying the refreshed pages and following the second cursor.
    await loadMore.click()
    await expect(queue).toHaveAttribute("data-row-count", "202")
    await expect(loadMore).toHaveCount(0)
    const thirdPageId = ids.at(-1)
    if (!thirdPageId) throw new Error("Missing intake on the third page")
    const resolver = await biaContext.newPage()
    try {
      await gotoHydrated(resolver, `/intakes/${thirdPageId}`)
      const response = "Resposta da última página."
      await resolver.getByRole("textbox", { name: "Resposta" }).fill(response)
      await resolver.getByRole("button", { name: "Registrar resposta" }).click()
      await expect(resolver.getByTestId("intake-clarification")).toContainText(
        response,
      )
    } finally {
      await resolver.close()
    }
    await expect(queue).toHaveAttribute("data-row-count", "202")
    await bia.evaluate(() => {
      const router = window.__TSR_ROUTER__
      if (!router) throw new Error("TanStack client router not available")
      return router.invalidate()
    })
    await expect(queue).toHaveAttribute("data-row-count", "201")
    await expect(loadMore).toHaveCount(0)
    await expect(bia.getByRole("alert")).toHaveCount(0)

    // Answer the first visible wait from its own row: the decision happens
    // on the intake page, and the queue only reads the result.
    await bia
      .getByTestId("pending-decision-row")
      .first()
      .getByRole("link")
      .click()
    await expect(bia.getByTestId("intake-status")).toHaveText(
      "Precisa de informação",
    )
    await bia
      .getByRole("textbox", { name: "Resposta" })
      .fill("Resposta do lote.")
    await bia.getByRole("button", { name: "Registrar resposta" }).click()

    // Back to the queue by the sidebar link: the answered intake is gone
    // for good and the remounted section re-reads the first page at 100.
    await bia.getByRole("link", { name: "Inbox", exact: true }).first().click()
    await bia.getByTestId("inbox-tab-decisions").click()
    await expect(queue).toHaveAttribute("data-row-count", "100")
    await expect(loadMore).toBeVisible()

    // Review F1: a transport failure of the extra-page call, interrupted
    // for real. The alert carries the catalog message, the count does not
    // advance on the failure, and the button becomes clickable again; the
    // next attempt loads the page and clears the error.
    const failCursorCall = (route: Route) => route.abort()
    await bia.route(decisionsCall, failCursorCall)
    try {
      await loadMore.click()
      await expect(bia.getByRole("alert")).toHaveText("Algo deu errado")
      await expect(queue).toHaveAttribute("data-row-count", "100")
      await expect(loadMore).toBeEnabled()
      await bia.unroute(decisionsCall, failCursorCall)
      await loadMore.click()
      await expect(queue).toHaveAttribute("data-row-count", "200")
      await expect(bia.getByRole("alert")).toHaveCount(0)
      await expect(loadMore).toHaveCount(0)
      await expect(
        bia
          .getByTestId("pending-decision-row")
          .filter({ has: bia.locator(`a[href="${answeredHref}"]`) }),
      ).toHaveCount(0)
    } finally {
      await bia.unrouteAll({ behavior: "wait" })
    }

    // Leaving the tab and coming back re-reads the first page cleanly.
    await bia.getByTestId("inbox-tab-all").click()
    await bia.getByTestId("inbox-tab-decisions").click()
    await expect(queue).toHaveAttribute("data-row-count", "100")
  } finally {
    await biaContext.close()
  }
})

// ─── CIN-140: prova navegador do link de decisão entregue ────────────────────
//
// The browser owns the product path (intake, pedido de esclarecimento,
// resposta, navegação pelo link); the only simulation is the Bot API
// transport behind `runTelegramTick({ fetchImpl, ... })`. The synthetic bot
// pair lives solely in the fixture's `AppEnv`, so this spec runs on the
// regular CI shard where the dev server itself stays without Telegram.

const require = createRequire(import.meta.url)

interface LibsqlModule {
  createClient: (options: { timeout: number; url: string }) => {
    close: () => void
  }
}

interface DrizzleModule {
  drizzle: (client: unknown, config: { schema: typeof schema }) => AppDatabase
}

// The dev server fills this exact secret when the environment has none
// (scripts/e2e.ts); an exported `BETTER_AUTH_SECRET` is seen by both
// processes, so the cipher opens alike here as in settings.e2e.test.ts.
const proofAuthSecret =
  process.env.BETTER_AUTH_SECRET ?? "cinzel-e2e-secret-min-32-chars-local-only"
const PROOF_BOT_ID = "7721345678"
const PROOF_BOT_TOKEN = `${PROOF_BOT_ID}:proof-secret_abc`
const PROOF_BOT_USERNAME = "cinzel_proof_bot"
const PROOF_CHAT_ID = "6987654321"

/**
 * The fake Bot API transport: records every call and answers the two
 * expected methods (an empty update page, an accepted send). Any other
 * destination is rejected here — nothing falls through to a real fetch.
 */
function fakeBotTransport() {
  const calls: Array<{ body: Record<string, unknown>; method: string }> = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    const method = url.slice(url.lastIndexOf("/") + 1)
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    } catch {
      // An unparseable body stays `{}`; the link assertions catch it.
    }
    calls.push({ body, method })
    if (
      !url.startsWith(`https://api.telegram.org/bot${PROOF_BOT_TOKEN}/`) ||
      (method !== "getUpdates" && method !== "sendMessage")
    ) {
      throw new Error(`destino nao previsto: ${method}`)
    }
    const result = method === "getUpdates" ? [] : { message_id: calls.length }
    return new Response(JSON.stringify({ ok: true, result }), {
      headers: { "content-type": "application/json" },
      status: 200,
    })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

/** One intake through the page's own form; returns its id and url. */
async function createIntake(page: Page, title: string) {
  await page.getByTestId("sidebar-team-intakes").first().click()
  await page.getByRole("link", { name: "Novo intake" }).first().click()
  const titleField = page.getByRole("textbox", { name: "Título" })
  const submit = page.getByTestId("intake-submit")
  await expect(async () => {
    await titleField.fill(title)
    await expect(submit).toBeEnabled({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
  await page
    .getByRole("textbox", { name: "Contexto" })
    .fill("Contexto da prova do link.")
  await page
    .getByRole("textbox", { name: "Resultado esperado" })
    .fill("O link entregue abre a decisão.")
  await submit.click()
  await expect(page).toHaveURL(/\/intakes\/[0-9a-f-]+/)
  const url = page.url()
  const id = new URL(url).pathname.split("/").at(-1) ?? ""
  return { id, title, url }
}

/** Ana asks on the intake through the page; it enters the waiting state. */
async function askClarification(page: Page, intakeUrl: string) {
  await gotoHydrated(page, intakeUrl)
  await page
    .getByRole("textbox", { name: "Pergunta" })
    .fill("Qual resultado a equipe espera?")
  await page.getByRole("button", { name: "Pedir esclarecimento" }).click()
  await expect(page.getByTestId("intake-status")).toHaveText(
    "Precisa de informação",
  )
}

test("Telegram só envia decisões pendentes", async ({ browser, page: ana }) => {
  test.setTimeout(180_000)
  const { bia, biaContext, biaEmail } = await setupPair(browser, ana)
  // Unchecked casts: the libsql client ships no types under this spec's
  // tsconfig (same pattern as settings.e2e.test.ts).
  const { createClient } = require("@libsql/client") as LibsqlModule
  const orm = require("drizzle-orm/libsql") as DrizzleModule
  // timeout: a fixture writes while the dev server's own connection holds
  // short write locks (sessions, activity) on the same file — wait for them.
  const client = createClient({
    timeout: 5_000,
    url: resolveE2eDatabaseUrl(),
  })
  const db = orm.drizzle(client, { schema })
  let telegramActor: WorkspaceActor | undefined
  try {
    // Bia's real actor, read from the server's own database.
    const [member] = await db
      .select({
        role: schema.workspaceMembership.role,
        userId: schema.user.id,
        workspaceId: schema.workspaceMembership.workspaceId,
      })
      .from(schema.workspaceMembership)
      .innerJoin(
        schema.user,
        eq(schema.user.id, schema.workspaceMembership.userId),
      )
      .where(eq(schema.user.email, biaEmail))
    if (!member) throw new Error("membresia da Bia ausente no banco do e2e")
    const actor: WorkspaceActor = {
      email: biaEmail,
      kind: "human",
      role: member.role as WorkspaceRole,
      userId: member.userId,
      workspaceId: member.workspaceId,
    }
    // Vínculo e preferência pelos comandos reais, em chat sintético.
    const { code, connectionId } = await startTelegramConnection(db, actor, {})
    telegramActor = actor
    await confirmTelegramConnection(db, {
      authSecret: proofAuthSecret,
      chatId: PROOF_CHAT_ID,
      code,
    })
    await setTelegramNotificationPreference(db, actor, {
      enabled: true,
      event: "intake_clarification",
    })

    // Two clarification requests, both queued for the same synthetic chat.
    const pending = await createIntake(bia, "Decisão ainda pendente")
    const resolved = await createIntake(bia, "Decisão respondida antes do cron")
    await askClarification(ana, pending.url)
    await askClarification(ana, resolved.url)

    // Both occurrences are queued BEFORE the answer, for Bia alone.
    const readDeliveries = () =>
      db
        .select({
          eventId: schema.telegramDelivery.eventId,
          id: schema.telegramDelivery.id,
          status: schema.telegramDelivery.status,
          targetId: schema.activityEvent.targetId,
        })
        .from(schema.telegramDelivery)
        .innerJoin(
          schema.activityEvent,
          and(
            eq(schema.activityEvent.id, schema.telegramDelivery.eventId),
            eq(
              schema.activityEvent.workspaceId,
              schema.telegramDelivery.workspaceId,
            ),
          ),
        )
        .where(eq(schema.telegramDelivery.connectionId, connectionId))
        .orderBy(asc(schema.telegramDelivery.id))
    const queued = await readDeliveries()
    expect(queued).toHaveLength(2)
    expect(queued).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "pending", targetId: pending.id }),
        expect.objectContaining({ status: "pending", targetId: resolved.id }),
      ]),
    )

    // Bia answers the second intake through the real controls; its queue
    // row stays behind, so the cron decides what goes to the transport.
    await gotoHydrated(bia, resolved.url)
    await bia
      .getByRole("textbox", { name: "Resposta" })
      .fill("A equipe já respondeu por aqui.")
    await bia.getByRole("button", { name: "Registrar resposta" }).click()
    await expect(bia.getByTestId("intake-clarification")).toContainText(
      "A equipe já respondeu por aqui.",
    )
    expect(await readDeliveries()).toEqual(queued)

    // The tick runs the real commands over this database with a synthetic
    // AppEnv; origin = the browser's own server, so the delivered link must
    // point back here. Same chat for both rows: one send fits each batch, so
    // three deterministic ticks (past the gate cooldown) drain both.
    const origin = new URL(bia.url()).origin
    const env = {
      APP_URL: origin,
      BETTER_AUTH_SECRET: proofAuthSecret,
      ENV: "test",
      TELEGRAM_BOT_TOKEN: PROOF_BOT_TOKEN,
      TELEGRAM_BOT_USERNAME: PROOF_BOT_USERNAME,
    } as unknown as AppEnv
    const transport = fakeBotTransport()
    let clockMs = Date.now()
    const ticks: TelegramTickResult[] = []
    for (let round = 0; round < 3; round += 1) {
      ticks.push(
        await runTelegramTick({
          db: () => db,
          env,
          fetchImpl: transport.fetchImpl,
          now: () => new Date(clockMs),
        }),
      )
      clockMs += 2_000
    }
    const tickSummaries = ticks
      .map((tick) =>
        tick.status === "ran" ? JSON.stringify(tick.delivery) : tick.status,
      )
      .join(" | ")
    console.log(`cin140-prova ticks: ${tickSummaries}`)

    const sends = transport.calls.filter(
      (call) => call.method === "sendMessage",
    )
    // The Bot API carried the chat id as JSON; compare it as text.
    for (const send of sends) {
      expect(String(send.body.chat_id)).toBe(PROOF_CHAT_ID)
      expect(send.body.parse_mode).toBe("MarkdownV2")
    }
    const links = sends.flatMap((send) =>
      Array.from(
        String(send.body.text).matchAll(/\]\(([^)]+)\)/g),
        ([, href]) => href ?? "",
      ),
    )
    // O vermelho discriminante mora aqui: no base, a ocorrência resolvida
    // segue para o transporte e esta asserção falha com o link capturado.
    const resolvedLinks = links.filter((link) => link.includes(resolved.id))
    expect(
      resolvedLinks,
      `a ocorrência resolvida seguiu para o transporte: ${resolvedLinks.join(", ")} — ticks: ${tickSummaries}`,
    ).toEqual([])
    expect(sends).toHaveLength(1)
    const expectedLink = new URL(new URL(pending.url).pathname, origin).href
    expect(links).toEqual([expectedLink])

    // O destinatário real navega pelo link canônico recebido.
    const [delivered] = links
    if (!delivered) throw new Error("aviso sem link")
    await gotoHydrated(bia, delivered)
    await expect(bia.getByTestId("intakes-detail")).toBeVisible()
    await expect(bia.locator('[data-slot="page-header"]')).toContainText(
      pending.title,
    )
    await expect(bia.getByTestId("intake-status")).toHaveText(
      "Precisa de informação",
    )
    await expect(bia.getByRole("textbox", { name: "Resposta" })).toBeVisible()

    // The decisions queue holds exactly the delivered occurrence, and the
    // queue itself closed the answered one without a send.
    await gotoHydrated(bia, "/inbox?tab=decisions")
    await expect(bia.getByTestId("pending-decision-row")).toHaveCount(1)
    await expect(bia.getByTestId("pending-decision-row")).toContainText(
      pending.title,
    )
    expect(await readDeliveries()).toEqual(
      queued.map((row) => ({
        ...row,
        status: row.targetId === pending.id ? "succeeded" : "failed",
      })),
    )
  } finally {
    try {
      if (telegramActor) await disconnectTelegramConnection(db, telegramActor)
    } finally {
      client.close()
      await biaContext.close()
    }
  }
})
