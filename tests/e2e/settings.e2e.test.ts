import { createRequire } from "node:module"
import {
  expect,
  type Locator,
  type Page,
  type Request,
  type Route,
  test,
} from "@playwright/test"
import { confirmTelegramConnection } from "@/server/commands/telegram-connection"
import type { AppDatabase } from "@/server/commands/types"
import * as schema from "@/server/db/schema"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"
import { chooseOption } from "./helpers/select"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
} from "./helpers/user-menu"

const password = "cinzel-dev-password"

function inboxComments(page: Page) {
  return settingsDialog(page).getByRole("switch", {
    name: "Comentários",
    exact: true,
  })
}

function notificationStatus(page: Page, message: string) {
  const dialog = settingsDialog(page)
  return dialog
    .getByRole("status")
    .and(dialog.getByText(message, { exact: true }))
}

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
    .fill("Acme Engineering")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

test("settings abre como modal sobre a página: nav à esquerda, select em 390", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  // The old deep link redirects to the app with the modal open.
  await gotoHydrated(page, "/settings/profile")
  await expect(page).toHaveURL(/\/issues\?settings=profile$/)

  // The document is the normal app (sidebar included); the modal is
  // portaled on the client, so SSR never renders it.
  const documentHtml = await (
    await page.request.get("/settings/profile")
  ).text()
  expect(documentHtml).toContain('data-slot="sidebar"')
  expect(documentHtml).not.toContain('data-testid="settings-dialog"')

  await page.setViewportSize({ height: 800, width: 1280 })
  const dialog = settingsDialog(page)
  await expect(dialog).toBeVisible()
  await expect(
    dialog.getByRole("heading", { name: "Configurações" }),
  ).toBeVisible()
  // The page behind stays rendered under the overlay.
  await expect(page.locator('[data-slot="sidebar"]').first()).toBeAttached()
  const nav = dialog.getByTestId("settings-nav")
  await expect(nav).toBeVisible()
  await expect(nav.getByRole("link", { name: "Perfil" })).toHaveAttribute(
    "aria-current",
    "page",
  )
  await expect(nav.getByRole("link", { name: "Notificações" })).toHaveAttribute(
    "href",
    /^\/[^/]+\/issues\?settings=notifications$/,
  )
  await expect
    .poll(async () => Math.round((await nav.boundingBox())?.width ?? 0))
    .toBe(220)
  // max-w-4xl (896px) and 80vh (640px of 800), once the open animation and
  // the viewport resize have settled.
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox()
      return [Math.round(box?.width ?? 0), Math.round(box?.height ?? 0)]
    })
    .toEqual([896, 640])

  await page.setViewportSize({ height: 844, width: 390 })
  await expect(nav).toBeHidden()
  const section = dialog.getByRole("combobox", { name: "Seção" })
  await expect(section).toBeVisible()
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox()
      return [Math.round(box?.width ?? 0), Math.round(box?.height ?? 0)]
    })
    .toEqual([390, 844])
  const select = await section.boundingBox()
  const name = await dialog.locator("#account-name").boundingBox()
  expect(select).not.toBeNull()
  expect(name).not.toBeNull()
  expect(name?.y ?? 0).toBeGreaterThan(
    (select?.y ?? 0) + (select?.height ?? 0) - 1,
  )
  await expect
    .poll(async () =>
      dialog
        .getByTestId("settings-content")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true)
  await chooseOption(section, "Notificações")
  await expect(page).toHaveURL(/\/issues\?settings=notifications$/)
  await expect(
    dialog.getByText("Quais eventos entram na sua caixa de entrada."),
  ).toBeVisible()

  await page.setViewportSize({ height: 800, width: 1280 })
  await closeSettings(page)
  await expect(page).toHaveURL(/\/issues$/)
  await expect(page.locator('[data-slot="sidebar"]').first()).toBeVisible()
})

test("nome vazio da conta mostra alerta ao sair e ao salvar", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/profile")

  const form = page.locator("form").filter({
    has: page.locator("#account-name"),
  })
  const name = form.locator("#account-name")
  const alert = form.getByRole("alert")

  const saveName = form.getByRole("button", { name: "Salvar nome" })
  await name.fill("")
  await expect(alert).toHaveText("Nome é obrigatório")
  await expect(saveName).toBeDisabled()

  await name.blur()
  await expect(alert).toHaveText("Nome é obrigatório")
  await expect(name).toHaveValue("")
  await expect(page.getByText("Nome atualizado.")).toHaveCount(0)

  await name.fill("   ")
  await expect(alert).toHaveText("Nome é obrigatório")
  await expect(saveName).toBeDisabled()

  await name.fill("Piloto Renomeado")
  await expect(alert).toHaveCount(0)
  await expect(saveName).toBeEnabled()
  await saveName.click()
  await expect(page.getByText("Nome atualizado.")).toBeVisible()
  await expect(alert).toHaveCount(0)
})

test("notificações lista eventos do Inbox e o toggle persiste após reload", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")

  const dialog = settingsDialog(page)
  const nav = dialog.getByTestId("settings-nav")
  const item = nav.getByRole("link", { name: "Notificações" })
  await expect(item).toBeVisible()
  await expect(item).toHaveAttribute("aria-current", "page")
  await expect(
    dialog.getByText("Quais eventos entram na sua caixa de entrada."),
  ).toBeVisible()

  const names = [
    "Atribuição",
    "Comentários",
    "Mudança de status",
    "Updates de projeto",
    "Updates de iniciativa",
  ] as const
  for (const name of names) {
    await expect(
      dialog.getByRole("switch", { name, exact: true }),
    ).toBeChecked()
  }

  const comments = inboxComments(page)
  await comments.click()
  await expect(comments).not.toBeChecked()
  await expect(
    notificationStatus(page, "Comentários: desativado."),
  ).toBeVisible()

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(inboxComments(page)).not.toBeChecked()
  await expect(
    dialog.getByRole("switch", { name: "Atribuição", exact: true }),
  ).toBeChecked()

  await page.setViewportSize({ height: 844, width: 390 })
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true)
})

test("notificações mantém a preferência de comentários separada por canal", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")
  const inbox = inboxComments(page)
  const telegram = settingsDialog(page).getByRole("switch", {
    name: "Comentários (Telegram)",
    exact: true,
  })
  await expect(inbox).toBeChecked()
  await expect(telegram).not.toBeChecked()

  await telegram.click()
  await expect(notificationStatus(page, "Comentários: ativado.")).toBeVisible()
  await expect(inbox).toBeChecked()

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(telegram).toBeChecked()
  await inbox.click()
  await expect(
    notificationStatus(page, "Comentários: desativado."),
  ).toBeVisible()
  await expect(telegram).toBeChecked()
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

test("o modal abre sobre a rota de origem e fechar volta a ela", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/inbox")
  await expect(page).toHaveURL(/\/inbox\/?$/)

  await openSettingsFromUserMenu(page)
  await expect(page).toHaveURL(/\/inbox\/?\?settings=profile$/)
  await closeSettings(page)
  await expect(page).toHaveURL(/\/inbox\/?$/)
  await expect(page.locator('[data-slot="sidebar"]').first()).toBeVisible()

  // Back closes the modal too: opening it pushed one history entry.
  await openSettingsFromUserMenu(page)
  await page.goBack()
  await expect(settingsDialog(page)).toHaveCount(0)
  await expect(page).toHaveURL(/\/inbox\/?$/)

  // Closing pops the entry that opening pushed, also after switching
  // sections: the next Back leaves the page instead of landing on a copy
  // of it.
  await openSettingsFromUserMenu(page)
  await settingsDialog(page)
    .getByTestId("settings-nav")
    .getByRole("link", { name: "Notificações" })
    .click()
  await expect(page).toHaveURL(/\/inbox\/?\?settings=notifications$/)
  await closeSettings(page)
  await expect(page).toHaveURL(/\/inbox\/?$/)

  // Forward onto the closed entry reopens the modal on the same history
  // entry; closing it again still works.
  await page.goForward()
  await expect(page).toHaveURL(/\/inbox\/?\?settings=notifications$/)
  await expect(settingsDialog(page)).toBeVisible()
  await closeSettings(page)
  await expect(page).toHaveURL(/\/inbox\/?$/)

  await page.goBack()
  await expect(page).toHaveURL(/\/issues\/?$/)
})

test("o modal preserva a query da lista", async ({ page }) => {
  await signUpWithWorkspace(page)
  await page.getByRole("link", { name: "PLA · Platform" }).click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)
  const team = new URL(page.url()).searchParams.get("team")
  if (!team) throw new Error("team query missing")
  const origin = `/issues?team=${team}`

  await openSettingsFromUserMenu(page)
  // Switching sections keeps the page's own query.
  const nav = settingsDialog(page).getByTestId("settings-nav")
  await expect(nav.getByRole("link", { name: "Notificações" })).toHaveAttribute(
    "href",
    new RegExp(`^/[^/]+${origin.replace("?", "\\?")}&settings=notifications$`),
  )
  await closeSettings(page)
  await expect
    .poll(async () => {
      const url = new URL(page.url())
      return `${url.pathname}${url.search}`
    })
    // Back in the app, the address bar carries the workspace slug first.
    .toMatch(new RegExp(`^/[^/]+${origin.replace("?", "\\?")}$`))
})

test("falha no toggle reverte ao valor confirmado", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")
  const comments = inboxComments(page)
  await expect(comments).toBeChecked()

  let releaseFirst: () => void = () => {}
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  await page.route(
    isServerFnCall("setNotificationPreferenceFn"),
    async (route) => {
      calls += 1
      if (calls === 1) await firstHeld
      await route.abort()
    },
  )

  await comments.click()
  await expect(comments).not.toBeChecked()
  await comments.click()
  releaseFirst()
  await expect(comments).toBeChecked()
  await expect(notificationStatus(page, "Algo deu errado")).toBeVisible()
})

test("dois cliques rápidos no toggle ficam no valor do último", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")
  const comments = inboxComments(page)
  await expect(comments).toBeChecked()
  await comments.click()
  await comments.click()
  await expect(comments).toBeChecked()
  await expect(notificationStatus(page, "Comentários: ativado.")).toBeVisible()
})

// ─── Telegram: ciclo de vida do link pendente (F1/F2 do parecer) ───────────
//
// The specs below drive the link block of the Telegram card end to end: the
// dev server runs with the synthetic bot settings the focused CI step exports
// (`TELEGRAM_BOT_TOKEN`/`TELEGRAM_BOT_USERNAME` — no Bot API call happens on
// this path, the link is never opened and no real Telegram is contacted), and
// the confirmation goes through the real `confirmTelegramConnection` command
// straight against the same e2e database the server holds, the way the
// internal update consumer does. The focused release step (CI `e2e`, first
// shard) also exports `E2E_TELEGRAM_FIXTURE=1`: with the request flag set, a
// missing pair fails the run instead of skipping it silently. Without the
// pair — the regular shards — the lifecycle specs skip and the off-mode spec
// below proves the section reads the channel unavailable.

const require = createRequire(import.meta.url)

interface LibsqlModule {
  createClient: (options: { url: string }) => { close: () => void }
}

interface DrizzleModule {
  drizzle: (client: unknown, config: { schema: typeof schema }) => AppDatabase
}

const telegramBotUsername = process.env.TELEGRAM_BOT_USERNAME?.trim() ?? ""
const telegramFixture = Boolean(
  process.env.TELEGRAM_BOT_TOKEN?.trim() && telegramBotUsername,
)
// The focused CI step asks for the configured run explicitly: losing the
// fixture pair there must fail, never turn the block into a silent skip.
const telegramFixtureRequested = process.env.E2E_TELEGRAM_FIXTURE === "1"
// The dev server fills this exact secret when the environment has none
// (scripts/e2e.ts); an exported `BETTER_AUTH_SECRET` is seen by both
// processes and wins in each of them, so the digest is computed alike.
const e2eAuthSecret =
  process.env.BETTER_AUTH_SECRET ?? "cinzel-e2e-secret-min-32-chars-local-only"
const telegramChatId = "6123456789"

/** Confirms a pending code through the real command, on the server's own db. */
async function confirmTelegramCode(code: string): Promise<void> {
  // Unchecked casts: the libsql client ships no types under this spec's
  // tsconfig (same pattern as `issue-list-deferred.e2e.test.ts`).
  const { createClient } = require("@libsql/client") as LibsqlModule
  const orm = require("drizzle-orm/libsql") as DrizzleModule
  const client = createClient({ url: resolveE2eDatabaseUrl() })
  try {
    await confirmTelegramConnection(orm.drizzle(client, { schema }), {
      authSecret: e2eAuthSecret,
      chatId: telegramChatId,
      code,
    })
  } finally {
    client.close()
  }
}

function telegramLink(page: Page) {
  return settingsDialog(page).getByRole("link", { name: "Abrir o Telegram" })
}

/** The one-shot `start` parameter of the link the block currently shows. */
async function startCodeOf(link: Locator): Promise<string> {
  const href = await link.getAttribute("href")
  const url = new URL(href ?? "")
  expect(href).toMatch(`https://t.me/${telegramBotUsername}?start=`)
  const code = url.searchParams.get("start")
  if (!code) throw new Error(`link sem parâmetro start: ${href}`)
  return code
}

/** Counts the section's reads of the telegram view (loader and polls). */
function telegramReadCounter(page: Page) {
  let count = 0
  const matches = isServerFnCall("getTelegramNotificationsFn")
  page.on("request", (request) => {
    if (matches(new URL(request.url()))) count += 1
  })
  return () => count
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Re-answers an intercepted read with the live body, rewritten. */
async function fulfillRewritten(
  route: Route,
  rewrite: (body: string) => string,
) {
  const original = await route.fetch()
  const body = await original.text()
  const headers = { ...original.headers() } as Record<string, string>
  // The rewritten body has a different length; let the transport recount.
  delete headers["content-length"]
  delete headers["content-encoding"]
  await route.fulfill({
    body: rewrite(body),
    headers,
    status: original.status(),
  })
}

test.describe("Telegram: ciclo de vida do link pendente", () => {
  test.beforeEach(() => {
    if (telegramFixtureRequested && !telegramFixture) {
      throw new Error(
        "execução configurada do bloco Telegram pedida (E2E_TELEGRAM_FIXTURE=1) sem o par TELEGRAM_BOT_TOKEN/TELEGRAM_BOT_USERNAME",
      )
    }
    test.skip(
      !telegramFixture,
      "sem TELEGRAM_BOT_TOKEN/USERNAME no ambiente do e2e",
    )
  })

  test("gerar novo link após recarga confirma sem nova recarga", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const oldCode = await startCodeOf(link)

    // A reload keeps the pending challenge server-side but the one-shot link
    // is gone with the local state: only regeneration is offered.
    await page.reload()
    await page.locator("html[data-hydrated]").waitFor()
    await expect(
      dialog.getByRole("button", { name: "Gerar novo link" }),
    ).toBeVisible()
    await dialog.getByRole("button", { name: "Gerar novo link" }).click()
    await expect(link).toBeVisible()
    const newCode = await startCodeOf(link)
    expect(newCode).not.toBe(oldCode)

    // The superseded code no longer confirms anything; the fresh one does,
    // through the real command, without opening Telegram.
    await expect(confirmTelegramCode(oldCode)).rejects.toMatchObject({
      key: "errors.telegramConnection.codeInvalid",
    })
    await confirmTelegramCode(newCode)

    // The polling of the regenerated challenge is alive: the confirmation
    // surfaces without another reload, and the link retires with it.
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
    await expect(link).toHaveCount(0)
  })

  test("a enquete continua entre leituras pendentes", async ({ page }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    const reads = telegramReadCounter(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const readsAtStart = reads()

    // Two poll cycles answer `pending → pending`: each fresh view object must
    // keep the interval alive, not resubscribe or stop it.
    await page.waitForTimeout(7_500)
    expect(reads() - readsAtStart).toBeGreaterThanOrEqual(2)
    await expect(
      dialog.getByText("Abra o Telegram para confirmar o vínculo."),
    ).toBeVisible()
    await expect(link).toBeVisible()

    await confirmTelegramCode(await startCodeOf(link))
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
  })

  test("confirmação aceita antes do prazo local aparece conectada sem recarga", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const code = await startCodeOf(link)

    // Virtual clock: the next read reports a deadline 2.5 s ahead while the
    // server keeps the challenge for the full TTL. The window between that
    // last pending sample and the local deadline is exactly the F1 race —
    // no real duration is waited for it.
    const releaseReads = deferred()
    let intercepted = false
    let deadlineDelivered = false
    await page.route(
      isServerFnCall("getTelegramNotificationsFn"),
      async (route) => {
        if (intercepted) {
          await releaseReads.promise
          await route.fallback()
          return
        }
        intercepted = true
        await fulfillRewritten(route, (body) => {
          expect(body).toContain('"pending"')
          const shortened = body.replace(
            /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
            new Date(Date.now() + 2_500).toISOString(),
          )
          expect(shortened).not.toBe(body)
          return shortened
        })
        deadlineDelivered = true
      },
    )
    await expect.poll(() => deadlineDelivered, { timeout: 12_000 }).toBe(true)

    // The server accepts confirmation before its actual deadline, after the
    // pending sample has been delivered. Keep later reads waiting until the
    // shortened local deadline has retired the URL.
    await confirmTelegramCode(code)
    await expect(link).toHaveCount(0, { timeout: 10_000 })
    releaseReads.resolve()
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
    await expect(
      dialog.getByText(
        "O link expirou antes da confirmação. Gere um novo link.",
      ),
    ).toHaveCount(0)
    await expect(
      dialog.getByRole("button", { name: "Desconectar" }),
    ).toBeVisible()
  })

  test("falha transitória na reconciliação do vencimento recupera pela enquete", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const code = await startCodeOf(link)

    // Virtual clock as above; the read the local deadline triggers fails.
    // A read the screen never got cannot confirm an expiry: the URL retires
    // at the deadline, but no verdict is painted and the polling stays
    // armed to retry on its own cadence.
    let intercepted = 0
    await page.route(
      isServerFnCall("getTelegramNotificationsFn"),
      async (route) => {
        intercepted += 1
        if (intercepted === 1) {
          await fulfillRewritten(route, (body) =>
            body.replace(
              /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
              new Date(Date.now() + 2_500).toISOString(),
            ),
          )
          return
        }
        if (intercepted === 2) {
          await route.abort("connectionrefused")
          return
        }
        await route.fallback()
      },
    )
    await expect
      .poll(() => intercepted, { timeout: 8_000 })
      .toBeGreaterThanOrEqual(2)

    // The block stays usable while the verdict is open: regeneration is
    // offered and the expired line does not lie.
    await expect(link).toHaveCount(0)
    await expect(
      dialog.getByText(
        "O link expirou antes da confirmação. Gere um novo link.",
      ),
    ).toHaveCount(0)
    await expect(
      dialog.getByRole("button", { name: "Gerar novo link" }),
    ).toBeVisible()

    // With the confirmation in, a later poll cycle (no click, no reload)
    // recovers the state the transient failure had held back.
    await confirmTelegramCode(code)
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
    await expect(
      dialog.getByRole("button", { name: "Desconectar" }),
    ).toBeVisible()
  })

  test("pending pré-prazo solto primeiro não encerra a reconciliação", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const code = await startCodeOf(link)

    // Controlled ordering around a virtual deadline (4 s after the first
    // poll, while the server keeps the full TTL): the second poll (2),
    // started before the deadline, is held and will land `pending` with a
    // past deadline; the reconciling read the deadline triggers (3) is held
    // open. The stale pre-deadline sample lands first — it may paint the
    // older view, but only a sample started on or after the deadline may
    // state an expiry, and the open reconciliation still converges to the
    // confirmation.
    const stalePoll = deferred()
    const reconciliation = deferred()
    // One fixed past timestamp for the stale sample: a fresh one per read
    // would keep moving the numeric deadline the timers depend on.
    const staleDeadline = new Date(Date.now() - 60_000).toISOString()
    let staleRequest: Request | null = null
    let intercepted = 0
    await page.route(
      isServerFnCall("getTelegramNotificationsFn"),
      async (route) => {
        intercepted += 1
        if (intercepted === 1) {
          await fulfillRewritten(route, (body) =>
            body.replace(
              /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
              new Date(Date.now() + 4_000).toISOString(),
            ),
          )
          return
        }
        if (intercepted === 2) {
          // Capture the live answer now, before the confirmation exists:
          // what the held read releases is a genuine pre-deadline `pending`
          // snapshot, not a late fetch that may already carry `connected`.
          const original = await route.fetch()
          const captured = await original.text()
          const headers = { ...original.headers() } as Record<string, string>
          delete headers["content-length"]
          delete headers["content-encoding"]
          staleRequest = route.request()
          await stalePoll.promise
          await route.fulfill({
            body: captured.replace(
              /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
              staleDeadline,
            ),
            headers,
            status: original.status(),
          })
          return
        }
        if (intercepted === 3) {
          await reconciliation.promise
          await route.fallback()
          return
        }
        await route.fallback()
      },
    )
    // Read 3 exists only once the virtual deadline fired the reconciliation:
    // from here the stale poll and the reconciliation are both in flight.
    await expect
      .poll(() => intercepted, { timeout: 15_000 })
      .toBeGreaterThanOrEqual(3)

    await confirmTelegramCode(code)
    const staleDelivered = page.waitForResponse(
      (response) => response.request() === staleRequest,
      { timeout: 8_000 },
    )
    await stalePoll.resolve()
    // The proof of order: the stale response landed while the reconciling
    // read was still held open — and a `pending` sampled inside the
    // confirmation window states no expiry, verdict or no verdict.
    await staleDelivered
    await expect(
      dialog.getByText(
        "O link expirou antes da confirmação. Gere um novo link.",
      ),
    ).toHaveCount(0)
    await reconciliation.resolve()
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
    await expect(
      dialog.getByRole("button", { name: "Desconectar" }),
    ).toBeVisible()
  })

  test("leitura lenta da geração anterior não pinta sobre a nova", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    // Reload: the link is one-shot and dies with the local state, so the
    // block now offers regeneration with the polling of this generation on.
    await page.reload()
    await page.locator("html[data-hydrated]").waitFor()
    await expect(
      dialog.getByRole("button", { name: "Gerar novo link" }),
    ).toBeVisible()

    // Hold the first poll of this generation; when released it will answer
    // as if the account were already disconnected — a view of the world the
    // regeneration has already superseded.
    const release = deferred()
    let holding = false
    await page.route(
      isServerFnCall("getTelegramNotificationsFn"),
      async (route) => {
        if (holding) {
          await route.fallback()
          return
        }
        holding = true
        await release.promise
        await fulfillRewritten(route, (body) =>
          body.replace(/"pending"/g, `"disconnected"`),
        )
      },
    )
    await page.waitForTimeout(3_400)

    // Regenerate while that read is in flight: the answer belongs to the
    // generation that just ended and must be dropped whole.
    await dialog.getByRole("button", { name: "Gerar novo link" }).click()
    await expect(link).toBeVisible()
    const code = await startCodeOf(link)
    release.resolve()

    // The late view never paints: no "not connected" line, the fresh link
    // stays, and the next (real) read keeps the pending state.
    await page.waitForTimeout(700)
    await expect(link).toBeVisible()
    await expect(
      dialog.getByText(
        "Cada evento exige opt-in próprio; nada é enviado sem a conta conectada.",
        { exact: true },
      ),
    ).toHaveCount(0)

    await confirmTelegramCode(code)
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
  })

  test("vencimento do vínculo anterior não encerra a consulta do novo", async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    await expect(telegramLink(page)).toBeVisible()

    const secondTab = await context.newPage()
    await gotoHydrated(secondTab, "/settings/notifications")
    const regenerate = settingsDialog(secondTab).getByRole("button", {
      name: "Gerar novo link",
    })
    await expect(regenerate).toBeVisible()

    const releaseReplacement = deferred()
    const releaseConfirmation = deferred()
    let replacementRequest: Request | null = null
    let reads = 0
    const atTime = (body: string, milliseconds: number) =>
      body.replace(
        /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
        new Date(milliseconds).toISOString(),
      )
    await page.route(
      isServerFnCall("getTelegramNotificationsFn"),
      async (route) => {
        reads += 1
        if (reads === 1) {
          await fulfillRewritten(route, (body) =>
            atTime(body, Date.now() + 1_500),
          )
          return
        }
        if (reads === 2) {
          replacementRequest = route.request()
          await releaseReplacement.promise
          // The old deadline read discovers the replacement in the server's
          // real pending view. Its reported deadline elapses before delivery.
          await fulfillRewritten(route, (body) =>
            atTime(body, Date.now() - 1_000),
          )
          return
        }
        await releaseConfirmation.promise
        await route.fallback()
      },
    )

    await expect
      .poll(() => replacementRequest, { timeout: 12_000 })
      .not.toBeNull()
    await expect(telegramLink(page)).toHaveCount(0)
    await regenerate.click()
    const replacementLink = telegramLink(secondTab)
    await expect(replacementLink).toBeVisible()
    const code = await startCodeOf(replacementLink)

    const delivered = page.waitForResponse(
      (response) => response.request() === replacementRequest,
    )
    releaseReplacement.resolve()
    await delivered
    await confirmTelegramCode(code)
    await expect(
      settingsDialog(secondTab).getByText("Conta conectada."),
    ).toBeVisible()
    releaseConfirmation.resolve()

    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
    await expect(
      dialog.getByRole("button", { name: "Desconectar" }),
    ).toBeVisible()
  })

  test("mudar de seção limpa o link temporário e o bloco religa do zero", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    const nav = dialog.getByTestId("settings-nav")
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const code = await startCodeOf(link)

    // Out and back: the section remounts (a scope switch does the same —
    // the workspace slug is part of the route, so it also remounts through
    // navigation). The one-shot link is local state and stays behind; the
    // server still holds the challenge, so regeneration is offered again.
    await nav.getByRole("link", { name: "Perfil" }).click()
    await expect(nav.getByRole("link", { name: "Perfil" })).toHaveAttribute(
      "aria-current",
      "page",
    )
    await nav.getByRole("link", { name: "Notificações" }).click()
    await expect(link).toHaveCount(0)
    await expect(
      dialog.getByRole("button", { name: "Gerar novo link" }),
    ).toBeVisible()

    // The remounted block carries no corpse of the old interval: the same
    // challenge, confirmed on the server, surfaces on this fresh mount.
    await confirmTelegramCode(code)
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
  })

  test("releitura válida do loader limpa a expiração antiga e reabre a enquete", async ({
    page,
  }) => {
    test.setTimeout(60_000)
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/settings/notifications")
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const link = telegramLink(page)
    await expect(link).toBeVisible()
    const code = await startCodeOf(link)
    const reads = telegramReadCounter(page)

    // Virtual clock: every read reports the same already-past deadline
    // (one fixed timestamp: a fresh one per read would keep moving the
    // numeric deadline the timers depend on) while the server still holds
    // the challenge for the full TTL. The local deadline reconciles through
    // one immediate read, and that read confirms the same pending challenge
    // past its deadline — a real expiry the screen is allowed to state,
    // with the URL already retired.
    const staleDeadline = new Date(Date.now() - 60_000).toISOString()
    let staleVerdicts = true
    await page.route(
      isServerFnCall("getTelegramNotificationsFn"),
      async (route) => {
        if (!staleVerdicts) {
          await route.fallback()
          return
        }
        await fulfillRewritten(route, (body) =>
          body.replace(
            /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
            staleDeadline,
          ),
        )
      },
    )
    await expect(
      dialog.getByText(
        "O link expirou antes da confirmação. Gere um novo link.",
      ),
    ).toBeVisible({ timeout: 8_000 })

    // The same location resolving again (an invalidation, like any write in
    // the modal does) re-reads the section: the server view is authoritative
    // again (the interception retires on the handler's own flag) and the
    // stale local expiry must clear.
    staleVerdicts = false
    await page.evaluate(() => {
      ;(
        window as unknown as { __cinzelSettingsAlive?: boolean }
      ).__cinzelSettingsAlive = true
    })
    const readsBefore = reads()
    await settingsDialog(page)
      .getByTestId("settings-nav")
      .getByRole("link", { name: "Notificações" })
      .click()
    await expect
      .poll(() => reads() - readsBefore, { timeout: 8_000 })
      .toBeGreaterThanOrEqual(1)
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __cinzelSettingsAlive?: boolean })
            .__cinzelSettingsAlive === true,
      ),
    ).toBe(true)

    // The fresh pending view clears the expiry flag: the line asks to open
    // Telegram again, the block is not stuck on "expired"…
    await expect(
      dialog.getByText(
        "O link é de uso único e já foi exibido. Gere outro para abrir o Telegram.",
      ),
    ).toBeVisible()
    await expect(
      dialog.getByText(
        "O link expirou antes da confirmação. Gere um novo link.",
      ),
    ).toHaveCount(0)
    // …and the polling of the still-valid challenge runs again: the real
    // confirmation lands without any click.
    await confirmTelegramCode(code)
    await expect(dialog.getByText("Conta conectada.")).toBeVisible({
      timeout: 12_000,
    })
  })

  test("uma segunda aba da mesma sessão substitui o link e a primeira o retira", async ({
    context,
  }) => {
    test.setTimeout(90_000)
    const pageA = await context.newPage()
    await signUpWithWorkspace(pageA)
    await gotoHydrated(pageA, "/settings/notifications")
    const dialogA = settingsDialog(pageA)
    await dialogA.getByRole("button", { name: "Conectar ao Telegram" }).click()
    const linkA = telegramLink(pageA)
    await expect(linkA).toBeVisible()
    await startCodeOf(linkA)

    // Second tab, same session: the server already holds a pending
    // challenge but this mount never saw its one-shot URL, so it can only
    // regenerate — which supersedes the first tab's code.
    const pageB = await context.newPage()
    await gotoHydrated(pageB, "/settings/notifications")
    const dialogB = settingsDialog(pageB)
    await expect(
      dialogB.getByRole("button", { name: "Gerar novo link" }),
    ).toBeVisible()
    const readsB = telegramReadCounter(pageB)
    await dialogB.getByRole("button", { name: "Gerar novo link" }).click()
    const linkB = telegramLink(pageB)
    await expect(linkB).toBeVisible()
    const codeB = await startCodeOf(linkB)

    // The superseded tab keeps answering `pending` of another generation:
    // its poll retires the dead URL and offers regeneration, without the
    // read of the new generation being overwritten by a late one.
    await expect(linkA).toHaveCount(0, { timeout: 12_000 })
    await expect(
      dialogA.getByRole("button", { name: "Gerar novo link" }),
    ).toBeVisible()

    // The generating tab's own link survives the regular same-generation
    // reads: two poll cycles answer pending with the same generation and
    // the URL stays where it is.
    const readsAtStart = readsB()
    await pageB.waitForTimeout(7_500)
    expect(readsAtStart).toBeLessThan(readsB())
    expect(readsB() - readsAtStart).toBeGreaterThanOrEqual(1)
    await expect(linkB).toBeVisible()
    await expect(
      dialogB.getByText("Abra o Telegram para confirmar o vínculo."),
    ).toBeVisible()

    // The confirmation the new code feeds through the real command shows
    // up in both tabs' polling: the link retires, the connected line and
    // the disconnect action appear in each of them.
    await confirmTelegramCode(codeB)
    for (const [dialog, page] of [
      [dialogA, pageA],
      [dialogB, pageB],
    ] as const) {
      await expect(dialog.getByText("Conta conectada.")).toBeVisible({
        timeout: 12_000,
      })
      await expect(telegramLink(page)).toHaveCount(0)
      await expect(
        dialog.getByRole("button", { name: "Desconectar" }),
      ).toBeVisible()
    }
  })
})

// The regular shards run this spec without the synthetic pair: the section
// must then read the channel explicitly unavailable (the off mode the shards
// keep covering), with the lifecycle block skipped above.
test("sem o par do bot a seção lê o canal Telegram indisponível", async ({
  page,
}) => {
  test.skip(
    telegramFixture,
    "fixture sintética ativa: o modo ligado é coberto pelo passo focado",
  )
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")
  const dialog = settingsDialog(page)
  await expect(
    dialog.getByText("O bot do Telegram não está configurado neste servidor."),
  ).toBeVisible()
  // No dead triggers in the off mode: nothing to connect, nothing pending.
  await expect(
    dialog.getByRole("button", { name: "Conectar ao Telegram" }),
  ).toHaveCount(0)
  await expect(
    dialog.getByRole("button", { name: "Gerar novo link" }),
  ).toHaveCount(0)
  // The event opt-ins stay usable while the channel is unavailable.
  await expect(
    dialog.getByRole("switch", { name: /Comentários \(Telegram\)/ }),
  ).toHaveCount(1)
})
