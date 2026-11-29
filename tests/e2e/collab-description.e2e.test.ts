import { randomBytes } from "node:crypto"
import { createClient } from "@libsql/client"
import { type BrowserContext, expect, type Page, test } from "@playwright/test"
import { createUnsupportedIssue } from "./helpers/collab-fixtures"
import { resolveE2eDatabaseUrl } from "./helpers/local-database"

test.setTimeout(120_000)

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { exact: true, name: "Nome" }).fill(name)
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
  await expect(page).toHaveURL(/\/[^/]+\/issues$/)
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByRole("button", { exact: true, name })).toBeVisible()
  await expect(page.getByTestId("header-new-issue")).toBeVisible()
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

async function createIssue(
  page: Page,
  title: string,
  description?: string,
): Promise<string> {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  if (description !== undefined)
    await composer.locator("#issue-description").fill(description)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url()
}

function description(page: Page) {
  return page.getByTestId("issue-description")
}

function editor(page: Page) {
  return description(page).locator("[contenteditable=true]")
}

function anyEditor(page: Page) {
  return description(page).locator("[contenteditable]")
}

function saveDescription(page: Page) {
  return page.getByRole("button", {
    exact: true,
    name: "Salvar descrição",
  })
}

function collabStatus(page: Page) {
  return page.getByTestId("collab-status")
}

function collabCaret(page: Page, name: string) {
  return page.getByTestId("collab-caret").filter({ hasText: name })
}

function collabFallback(page: Page) {
  return page.getByText(
    "A edição ao vivo não está disponível para este texto. Use o salvamento normal.",
    { exact: true },
  )
}

function collabChangesNotSaved(page: Page) {
  return page.getByText(
    "As últimas alterações não foram salvas. A edição ao vivo foi reiniciada.",
    { exact: true },
  )
}

interface CollabCloseEvent {
  code: number
  reason: string
}

declare global {
  interface Window {
    __collabCloseEvents: CollabCloseEvent[]
  }
}

async function installCloseRecorder(page: Page) {
  await page.addInitScript(() => {
    window.__collabCloseEvents = []
    const Original = window.WebSocket
    window.WebSocket = class extends Original {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        if (new URL(this.url).pathname !== "/collab") return
        this.addEventListener("close", (event) => {
          window.__collabCloseEvents.push({
            code: event.code,
            reason: event.reason,
          })
        })
      }
    }
  })
}

async function collabCloseReasons(page: Page) {
  return page.evaluate(() => window.__collabCloseEvents ?? [])
}

function trackCollabConnections(page: Page) {
  let count = 0
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname === "/collab") count++
  })
  return () => count
}

async function loadAuthenticatedHtml(page: Page, path: string) {
  const response = await page.request.get(path)
  expect(response.status()).toBe(200)
  return {
    body: await response.body(),
    contentType:
      response.headers()["content-type"] ?? "text/html; charset=utf-8",
  }
}

function requireCollaboration() {
  test.skip(
    process.env.COLLAB_ENABLED !== "true",
    "run this scenario with COLLAB_ENABLED=true",
  )
}

/**
 * The collaborative client stack: the Yjs/Hocuspocus modules and the
 * collab helpers. With `COLLAB_ENABLED` off, opening an issue page must
 * never request any of them (DJA-515 S2b, P2-2). `collab-config.ts` is the
 * server-function shim that reads the flag itself: it references none of
 * these modules, so it is expected to load in both modes and is tracked in
 * the console output instead of the assertion.
 */
const COLLAB_CLIENT_MARKERS = [
  "collab-provider",
  "collab-sync",
  "collab-caret",
  "tiptap-collab",
  "extension-collaboration",
  "y-tiptap",
  "hocuspocus",
  "y-protocols",
  "yjs",
]

function trackLoadedModules(page: Page) {
  const urls: string[] = []
  page.on("request", (request) => urls.push(request.url()))
  return () => urls
}

function collabClientRequests(urls: string[]): string[] {
  return urls.filter((url) => {
    const path = new URL(url).pathname.toLowerCase()
    return COLLAB_CLIENT_MARKERS.some((marker) => path.includes(marker))
  })
}

function collabRelatedRequests(urls: string[]): string[] {
  return urls.filter((url) =>
    new URL(url).pathname.toLowerCase().includes("collab"),
  )
}

test("duas pessoas editam a descrição ao vivo e o texto persiste sem salvar", async ({
  browser,
  page,
}, testInfo) => {
  requireCollaboration()
  test.setTimeout(120_000)
  const suffix = crypto.randomUUID()
  const memberEmail = uniqueEmail("bia")
  let memberContext: BrowserContext | undefined
  try {
    await activateAccount(page, "Ana", uniqueEmail("ana"))
    await createWorkspace(page, `Collab ${suffix}`)
    await inviteMember(page, memberEmail)

    memberContext = await browser.newContext({ locale: "pt-BR" })
    const member = await memberContext.newPage()
    await activateAccount(member, "Bia", memberEmail)
    await expect(member).toHaveURL(/\/issues$/)

    const issueUrl = await createIssue(page, `Collab issue ${suffix}`)
    await gotoHydrated(member, new URL(issueUrl).pathname)
    await expect(editor(page)).toBeVisible()
    await expect(editor(member)).toBeVisible()
    await expect(page.getByTestId("collab-description")).toBeVisible()
    await expect(member.getByTestId("collab-description")).toBeVisible()
    await expect(collabStatus(page)).toHaveText("Sincronizado")
    await expect(collabStatus(member)).toHaveText("Sincronizado")
    await expect(saveDescription(page)).toHaveCount(0)
    await expect(saveDescription(member)).toHaveCount(0)

    await editor(page).click()
    await page.keyboard.type("Texto escrito por Ana. ")
    await expect(editor(member)).toContainText("Texto escrito por Ana.")

    await editor(member).click()
    await member.keyboard.type("Texto escrito por Bia.")
    await expect(editor(page)).toContainText("Texto escrito por Bia.")
    await expect(collabCaret(page, "Bia")).toBeVisible()
    await expect(collabCaret(member, "Ana")).toBeVisible()

    for (const { mode, width } of [
      { mode: "light", width: 1280 },
      { mode: "dark", width: 1280 },
      { mode: "light", width: 390 },
      { mode: "dark", width: 390 },
    ]) {
      await page.setViewportSize({ width, height: 900 })
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        mode === "dark",
      )
      await page.getByTestId("collab-description").scrollIntoViewIfNeeded()
      const caret = collabCaret(page, "Bia")
      await expect(caret).toBeVisible()
      await expect(caret).toHaveCSS("border-left-width", "2px")
      await expect(caret.locator("span")).toHaveCSS("font-size", "12px")
      const metrics = await caret.evaluate((element) => {
        const label = element.querySelector("span")
        const tokenClass = Array.from(element.classList).find((name) =>
          name.startsWith("border-avatar-"),
        )
        return {
          borderColor: getComputedStyle(element).borderLeftColor,
          caretHeight: element.getBoundingClientRect().height,
          labelBackground: label
            ? getComputedStyle(label).backgroundColor
            : null,
          labelColor: label ? getComputedStyle(label).color : null,
          labelFontSize: label ? getComputedStyle(label).fontSize : null,
          pageOverflow:
            document.documentElement.scrollWidth > window.innerWidth,
          token: tokenClass,
          tokenValue: tokenClass
            ? getComputedStyle(document.documentElement)
                .getPropertyValue(`--${tokenClass.slice(7)}`)
                .trim()
            : null,
        }
      })
      console.log("collab-ui", JSON.stringify({ mode, width, ...metrics }))
      await expect(page.getByTestId("collab-description")).not.toContainText(
        /(?:issue|richEditor|errors)\.[a-zA-Z]+/,
      )
      await page.screenshot({
        path: testInfo.outputPath(`collab-${mode}-${width}.png`),
      })
    }

    const issuePath = new URL(issueUrl).pathname
    await gotoHydrated(page, "/issues")
    await gotoHydrated(member, "/issues")
    await memberContext.close()
    memberContext = undefined
    await page.waitForTimeout(3500)
    await gotoHydrated(page, issuePath)
    await expect(editor(page)).toContainText("Texto escrito por Ana.")
    await expect(editor(page)).toContainText("Texto escrito por Bia.")
    await expect(saveDescription(page)).toHaveCount(0)
  } finally {
    await memberContext?.close()
  }
})

test("sem sessão, o upgrade real recebe 401 e a página cai no modo normal", async ({
  browser,
  page,
}) => {
  requireCollaboration()
  test.setTimeout(90_000)
  let anonymousContext: BrowserContext | undefined
  try {
    await activateAccount(page, "Ana", uniqueEmail("ana-anonymous"))
    await createWorkspace(page, `Collab anonymous ${crypto.randomUUID()}`)
    const issueUrl = await createIssue(page, `Anonymous ${crypto.randomUUID()}`)
    const issuePath = new URL(issueUrl).pathname
    const ssr = await loadAuthenticatedHtml(page, issuePath)

    anonymousContext = await browser.newContext({ locale: "pt-BR" })
    expect(await anonymousContext.cookies()).toEqual([])
    const anonymous = await anonymousContext.newPage()
    const cdp = await anonymousContext.newCDPSession(anonymous)
    await cdp.send("Network.enable")
    let upgradeCookie: string | undefined
    let browserHandshakeSeen = false
    let collabWebsocketSeen = false
    let websocketFrameError = false
    const websocketUrls = new Map<string, string>()
    cdp.on(
      "Network.webSocketCreated",
      (event: { requestId: string; url: string }) => {
        if (new URL(event.url).pathname === "/collab") {
          collabWebsocketSeen = true
          websocketUrls.set(event.requestId, event.url)
        }
      },
    )
    cdp.on(
      "Network.webSocketWillSendHandshakeRequest",
      (event: {
        requestId: string
        request: { headers: Record<string, string> }
      }) => {
        const url = websocketUrls.get(event.requestId)
        if (!url || new URL(url).pathname !== "/collab") return
        browserHandshakeSeen = true
        upgradeCookie = Object.entries(event.request.headers).find(
          ([key]) => key.toLowerCase() === "cookie",
        )?.[1]
      },
    )
    cdp.on(
      "Network.webSocketFrameError",
      (event: { requestId: string; errorMessage: string }) => {
        const url = websocketUrls.get(event.requestId)
        if (url && new URL(url).pathname === "/collab")
          websocketFrameError = event.errorMessage.length > 0
      },
    )
    await anonymous.route("**/issues/**", async (route) => {
      if (!route.request().isNavigationRequest()) {
        await route.continue()
        return
      }
      await route.fulfill({
        body: ssr.body,
        headers: { "content-type": ssr.contentType },
        status: 200,
      })
    })
    await gotoHydrated(anonymous, issuePath)
    await expect(anonymous.getByTestId("header-new-issue")).toBeVisible()
    await expect(description(anonymous)).toBeVisible()
    const websocketKey = randomBytes(16).toString("base64")
    const upgrade = await anonymousContext.request.get(
      new URL("/collab", page.url()).toString(),
      {
        headers: {
          Connection: "Upgrade",
          Origin: new URL(page.url()).origin,
          "Sec-WebSocket-Key": websocketKey,
          "Sec-WebSocket-Version": "13",
          Upgrade: "websocket",
        },
      },
    )
    expect(upgrade.status()).toBe(401)
    await upgrade.dispose()
    await expect.poll(() => collabWebsocketSeen).toBe(true)
    await expect.poll(() => browserHandshakeSeen).toBe(true)
    expect(upgradeCookie ?? "").toBe("")
    await expect(collabFallback(anonymous)).toBeVisible({ timeout: 15_000 })
    await expect(editor(anonymous)).toBeVisible()
    await editor(anonymous).click()
    await editor(anonymous).press("ControlOrMeta+A")
    await editor(anonymous).press("Backspace")
    await editor(anonymous).pressSequentially("texto sem sessão")
    await expect(editor(anonymous)).toContainText("texto sem sessão")
    await expect(saveDescription(anonymous)).toBeVisible()
    console.log(
      "collab-upgrade",
      JSON.stringify({
        status: upgrade.status(),
        cookiePresent: Boolean(upgradeCookie),
        browserFailed: websocketFrameError,
      }),
    )
    expect(typeof websocketFrameError).toBe("boolean")
    await anonymousContext.close()
    anonymousContext = undefined
  } finally {
    await anonymousContext?.close()
  }
})

test("texto recusado cai no editor normal com salvar", async ({ page }) => {
  requireCollaboration()
  test.setTimeout(60_000)
  const email = uniqueEmail("ana-unsupported")
  const workspaceName = `Collab unsupported ${crypto.randomUUID()}`
  await activateAccount(page, "Ana", email)
  await createWorkspace(page, workspaceName)
  const connections = trackCollabConnections(page)
  const issuePath = await createUnsupportedIssue({
    email,
    workspaceName,
    title: `Unsupported ${crypto.randomUUID()}`,
    description: "```\na\n\n",
  })
  expect(connections()).toBe(0)
  await gotoHydrated(page, issuePath)
  await expect(collabFallback(page)).toBeVisible({ timeout: 15_000 })
  await expect(editor(page)).toBeVisible()
  // A normal editor that silently drops the unsupported source is a failure.
  await expect(editor(page)).toContainText("a")
  await editor(page).click()
  await editor(page).press("ControlOrMeta+A")
  await editor(page).press("Backspace")
  await editor(page).pressSequentially("texto normal após recusa")
  await expect(saveDescription(page)).toBeVisible()
  await expect(editor(page)).toContainText("texto normal após recusa")
  await saveDescription(page).click()
  await expect(saveDescription(page)).toHaveCount(0)
  await gotoHydrated(page, "/issues")
  await gotoHydrated(page, issuePath)
  await expect(editor(page)).toContainText("texto normal após recusa")
})

test("collab.tooLarge remonta uma vez, perde o rascunho e permite salvar de novo", async ({
  page,
}) => {
  requireCollaboration()
  test.setTimeout(90_000)
  await activateAccount(page, "Ana", uniqueEmail("ana-too-large"))
  await createWorkspace(page, `Collab too large ${crypto.randomUUID()}`)
  const issueUrl = await createIssue(page, `Too large ${crypto.randomUUID()}`)
  const issuePath = new URL(issueUrl).pathname
  await gotoHydrated(page, "/issues")
  await installCloseRecorder(page)
  const collabConnections = trackCollabConnections(page)
  await gotoHydrated(page, issuePath)
  await expect(editor(page)).toBeVisible()
  await expect(collabStatus(page)).toHaveText("Sincronizado")

  const connectionsBeforeDiscard = collabConnections()
  console.log(
    "collab-size-baseline",
    JSON.stringify({
      connections: collabConnections(),
      reasons: await collabCloseReasons(page),
    }),
  )
  const marker = `COLLAB_OVERSIZED_${crypto.randomUUID()}`
  const oversized = `${marker}${"x".repeat(20_000)}`
  await editor(page).click()
  await editor(page).evaluate((element, text) => {
    const transfer = new DataTransfer()
    transfer.setData("text/plain", text)
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      }),
    )
  }, oversized)
  await expect(editor(page)).toContainText(marker, { timeout: 15_000 })
  await expect(collabChangesNotSaved(page)).toBeVisible({ timeout: 20_000 })
  await expect
    .poll(async () =>
      (await collabCloseReasons(page)).some(
        (event) => event.reason === "collab.tooLarge",
      ),
    )
    .toBe(true)
  console.log(
    "collab-size-after",
    JSON.stringify({
      connections: collabConnections(),
      reasons: await collabCloseReasons(page),
    }),
  )
  const discardReasons = await collabCloseReasons(page)
  await expect
    .poll(() => collabConnections())
    .toBe(connectionsBeforeDiscard + 1)
  const connectionsAfterDiscard = collabConnections()
  await expect(collabFallback(page)).toHaveCount(0)
  await expect(collabStatus(page)).toHaveText("Sincronizado")
  await expect(editor(page)).not.toContainText(marker)

  const savedAfterRestart = "texto salvo após reinício colaborativo"
  await editor(page).fill(savedAfterRestart)
  await expect(saveDescription(page)).toHaveCount(0)
  await expect(collabStatus(page)).toHaveText("Sincronizado")
  await gotoHydrated(page, "/issues")
  await page.waitForTimeout(3500)
  await gotoHydrated(page, issuePath)
  await expect(collabStatus(page)).toHaveText("Sincronizado")
  await expect(editor(page)).toContainText(savedAfterRestart)
  await expect(editor(page)).not.toContainText(marker)
  await expect(saveDescription(page)).toHaveCount(0)
  console.log(
    "collab-discard",
    JSON.stringify({
      connectionsBeforeDiscard,
      connectionsAfterDiscard,
      reasons: discardReasons,
      resumed: true,
      persisted: true,
    }),
  )
})

test("flag desligada mantém o editor normal", async ({ page }) => {
  test.skip(
    process.env.COLLAB_ENABLED !== "false",
    "run this control with COLLAB_ENABLED=false",
  )
  await activateAccount(page, "Ana", uniqueEmail("ana-off"))
  await createWorkspace(page, `Collab off ${crypto.randomUUID()}`)
  const issueUrl = await createIssue(page, `Normal ${crypto.randomUUID()}`)
  const load = trackLoadedModules(page)
  await gotoHydrated(page, new URL(issueUrl).pathname)
  await editor(page).fill("texto sem colaboração")
  await expect(saveDescription(page)).toBeVisible()
  await expect(collabStatus(page)).toHaveCount(0)
  const loaded = load()
  const collabLoaded = collabClientRequests(loaded)
  console.log(
    "collab-flag-off-load",
    JSON.stringify({
      collabLoaded,
      collabRelated: collabRelatedRequests(loaded),
    }),
  )
  expect(collabLoaded).toEqual([])
})

test("flag ligada carrega o cliente colaborativo na issue", async ({
  page,
}) => {
  requireCollaboration()
  test.setTimeout(60_000)
  await activateAccount(page, "Ana", uniqueEmail("ana-on"))
  await createWorkspace(page, `Collab on ${crypto.randomUUID()}`)
  const issueUrl = await createIssue(page, `On ${crypto.randomUUID()}`)
  const load = trackLoadedModules(page)
  await gotoHydrated(page, new URL(issueUrl).pathname)
  await expect(collabStatus(page)).toHaveText("Sincronizado")
  // The live editor's collab import starts in the same commit as the status
  // change; on a cold dev server the module requests lag a little, so poll
  // until the collaborative client stack is fully loaded.
  const required = ["collab-provider", "tiptap-collab", "yjs"]
  await expect
    .poll(
      () => {
        const loaded = collabClientRequests(load())
        return required.filter((marker) =>
          loaded.some((url) =>
            new URL(url).pathname.toLowerCase().includes(marker),
          ),
        )
      },
      { timeout: 15_000 },
    )
    .toHaveLength(3)
  const collabLoaded = collabClientRequests(load())
  console.log("collab-flag-on-load", JSON.stringify({ collabLoaded }))
  for (const marker of required)
    expect(
      collabLoaded.some((url) =>
        new URL(url).pathname.toLowerCase().includes(marker),
      ),
      `expected a loaded request for ${marker}`,
    ).toBe(true)
})

test("issue na lixeira permanece somente leitura", async ({ page }) => {
  requireCollaboration()
  await activateAccount(page, "Ana", uniqueEmail("ana-trash"))
  await createWorkspace(page, `Collab trash ${crypto.randomUUID()}`)
  const issueUrl = await createIssue(page, `Trash ${crypto.randomUUID()}`)
  await page.getByTestId("issue-trash-start").click()
  await page.getByTestId("issue-trash-confirm").click()
  await expect(page).toHaveURL(/\/issues$/)
  await gotoHydrated(page, new URL(issueUrl).pathname)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
  await expect(anyEditor(page)).toHaveAttribute("contenteditable", "false")
  await expect(saveDescription(page)).toHaveCount(0)
})

test("import do editor colaborativo atrasado além de 5 s depois do sync cai no modo normal", async ({
  page,
  context,
}) => {
  requireCollaboration()
  test.setTimeout(90_000)
  await activateAccount(page, "Ana", uniqueEmail("ana-delayed"))
  await createWorkspace(page, `Collab delayed ${crypto.randomUUID()}`)
  const issueUrl = await createIssue(page, `Delayed ${crypto.randomUUID()}`)
  const issuePath = new URL(issueUrl).pathname
  // Warm the dev server (cold Vite dep optimization is not under test).
  await gotoHydrated(page, "/issues")
  const cold = await context.newPage()
  let held = 0
  let release: () => void = () => {}
  const unblock = new Promise<void>((resolve) => {
    release = resolve
  })
  await cold.route("**/src/components/ui/rich-editor/tiptap.ts*", (route) => {
    held++
    void unblock.then(() => route.continue().catch(() => {}))
  })
  try {
    await cold.goto(issuePath)
    await expect.poll(() => held).toBeGreaterThan(0)
    // The provider syncs while the editor module is held: the status moves
    // on, but the 5-second fallback must still reach normal mode (the sync
    // no longer disarms the timer; only a mounted and synced editor does).
    await expect(collabStatus(cold)).toHaveText("Sincronizado")
    await expect(collabFallback(cold)).toBeVisible({ timeout: 8_000 })
    await expect(collabStatus(cold)).toHaveCount(0)
    console.log("collab-delayed-editor", JSON.stringify({ held, fallback: 1 }))
  } finally {
    release()
    await cold.close()
  }
})

test("import do editor colaborativo rejeitado cai no modo normal sem perder o texto", async ({
  page,
  context,
}) => {
  requireCollaboration()
  test.setTimeout(90_000)
  await activateAccount(page, "Ana", uniqueEmail("ana-reject"))
  await createWorkspace(page, `Collab reject ${crypto.randomUUID()}`)
  const issueUrl = await createIssue(
    page,
    `Reject ${crypto.randomUUID()}`,
    "texto base da issue",
  )
  const issuePath = new URL(issueUrl).pathname
  await gotoHydrated(page, "/issues")
  const cold = await context.newPage()
  // Observe the direct Vite callsite before delegating unchanged to the real
  // timer. A DOM observer alone cannot establish when useEffect ran.
  await cold.addInitScript(() => {
    const nativeSetTimeout = window.setTimeout as Window["setTimeout"]
    window.setTimeout = ((
      handler: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      const directCaller = new Error().stack?.split("\n")[2]?.trim() ?? ""
      const collabCallsite =
        /https?:\/\/[^/\s]+\/src\/components\/app\/collab-description\.tsx(?:\?[^:\s)]*)?:\d+:\d+\)?$/
      if (
        delay === 5000 &&
        collabCallsite.test(directCaller) &&
        performance.getEntriesByName("collab-test-timer-scheduled").length === 0
      )
        performance.mark("collab-test-timer-scheduled")
      return nativeSetTimeout.call(window, handler, delay, ...args)
    }) as typeof window.setTimeout
    const observer = new MutationObserver(() => {
      const fallback = Array.from(
        document.querySelectorAll('[role="status"]'),
      ).some(
        (element) =>
          element.textContent ===
          "A edição ao vivo não está disponível para este texto. Use o salvamento normal.",
      )
      if (fallback) {
        performance.mark("collab-test-fallback")
        observer.disconnect()
      }
    })
    observer.observe(document, { childList: true, subtree: true })
  })
  let timerObservedAtAbort = false
  let rejectImport: () => void = () => {}
  const importRejected = new Promise<void>((resolve) => {
    rejectImport = resolve
  })
  await cold.route(
    "**/src/components/ui/rich-editor/tiptap-collab.ts*",
    async (route) => {
      timerObservedAtAbort = await cold.evaluate(() => {
        performance.mark("collab-test-import-abort")
        return (
          performance.getEntriesByName("collab-test-timer-scheduled").length ===
          1
        )
      })
      await route.abort("failed")
      rejectImport()
    },
  )
  try {
    await gotoHydrated(cold, issuePath)
    await expect(cold.getByTestId("header-new-issue")).toBeVisible()
    // The import is reached only by the live editor after provider sync.
    // Do not wait for the transient synchronized status in the DOM.
    await importRejected
    expect(
      timerObservedAtAbort,
      "direct collab fallback timer observed before abort",
    ).toBe(true)
    await expect(collabFallback(cold)).toBeVisible({ timeout: 3_000 })
    const timing = await cold.evaluate(() => ({
      timerScheduled:
        performance.getEntriesByName("collab-test-timer-scheduled")[0]
          ?.startTime ?? null,
      abort:
        performance.getEntriesByName("collab-test-import-abort")[0]
          ?.startTime ?? null,
      fallback:
        performance.getEntriesByName("collab-test-fallback")[0]?.startTime ??
        null,
    }))
    console.log("collab-rejection-timing", JSON.stringify(timing))
    expect(timing.timerScheduled).not.toBeNull()
    expect(timing.abort).not.toBeNull()
    expect(timing.fallback).not.toBeNull()
    if (
      timing.timerScheduled === null ||
      timing.abort === null ||
      timing.fallback === null
    )
      throw new Error("Missing real collab timer, abort or fallback mark")
    expect(timing.abort).toBeGreaterThanOrEqual(timing.timerScheduled)
    expect(timing.fallback).toBeGreaterThanOrEqual(timing.abort)
    expect(timing.fallback - timing.timerScheduled).toBeLessThan(5_000)
    await expect(collabStatus(cold)).toHaveCount(0)
    await expect(anyEditor(cold)).toContainText("texto base da issue")
    await expect(editor(cold)).toBeVisible()
    await editor(cold).click()
    await editor(cold).press("ControlOrMeta+A")
    await editor(cold).press("Backspace")
    await editor(cold).pressSequentially("texto editado após import recusado")
    await expect(editor(cold)).toContainText(
      "texto editado após import recusado",
    )
    await expect(saveDescription(cold)).toBeVisible()
    console.log("collab-rejected-editor", JSON.stringify({ fallback: 1 }))
  } finally {
    await cold.close()
  }
})

test("navegação SPA solta o documento: o pending é limpo e o evento é emitido", async ({
  page,
}) => {
  requireCollaboration()
  test.setTimeout(120_000)
  const suffix = crypto.randomUUID()
  await activateAccount(page, "Ana", uniqueEmail("ana-spa"))
  await createWorkspace(page, `Collab spa ${suffix}`)
  const issueUrl = await createIssue(page, `SPA ${suffix}`)
  const issueId = new URL(issueUrl).pathname.split("/").at(-1)
  if (!issueId) throw new Error("Missing issue id")
  const db = createClient({ url: resolveE2eDatabaseUrl() })
  const sockets: Array<{ closed: boolean }> = []
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/collab") return
    const state = { closed: false }
    sockets.push(state)
    socket.on("close", () => {
      state.closed = true
    })
  })
  try {
    // Reload so the socket listener captures the session under evaluation.
    await page.reload()
    await page.locator("html[data-hydrated]").waitFor()
    await expect(collabStatus(page)).toHaveText("Sincronizado")
    await editor(page).click()
    await page.keyboard.type("contribuição pendente da navegação")
    // The hub checkpoints the description before the navigation.
    await expect
      .poll(
        async () =>
          (
            await db.execute({
              sql: "SELECT description FROM issue WHERE id = ?",
              args: [issueId],
            })
          ).rows[0]?.description,
        { timeout: 20_000 },
      )
      .toContain("contribuição pendente")
    const pendingBefore = await db.execute({
      sql: "SELECT pending FROM collab_document WHERE targetType = ? AND targetId = ?",
      args: ["issue", issueId],
    })
    console.log(
      "collab-spa-before",
      JSON.stringify({ pending: pendingBefore.rows, sockets: sockets.length }),
    )
    const marker = await page.evaluate(() => {
      Reflect.set(window, "collabSpaMarker", true)
      return true
    })
    expect(marker).toBe(true)
    // SPA navigation through the router (no reload): the breadcrumb link.
    await page.locator('a[href$="/issues"]').first().click()
    await expect(page).toHaveURL(/\/issues$/)
    // The marker survives, so the navigation did not reload the page.
    expect(
      await page.evaluate(() => Reflect.get(window, "collabSpaMarker")),
    ).toBe(true)
    await expect(page.getByTestId("collab-description")).toHaveCount(0)
    await page.waitForTimeout(1500)
    expect(sockets.length).toBeGreaterThan(0)
    expect(sockets.every((socket) => socket.closed)).toBe(true)
    // The room finalizes: pending empties and the description event is emitted.
    await expect
      .poll(
        async () =>
          (
            await db.execute({
              sql: "SELECT pending FROM collab_document WHERE targetType = ? AND targetId = ?",
              args: ["issue", issueId],
            })
          ).rows
            .map((row) => String(row.pending))
            .join("|"),
        { timeout: 20_000 },
      )
      .toBe('{"contributors":[],"mentions":[]}')
    const events = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM activity_event WHERE targetId = ? AND type = ?",
      args: [issueId, "issue.description_changed"],
    })
    console.log(
      "collab-spa-after",
      JSON.stringify({
        sockets,
        events: Number(events.rows[0]?.n),
      }),
    )
    expect(Number(events.rows[0]?.n)).toBeGreaterThanOrEqual(1)
  } finally {
    db.close()
  }
})
