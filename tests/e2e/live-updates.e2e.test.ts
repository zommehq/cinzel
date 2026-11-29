import {
  type APIRequestContext,
  expect,
  type Page,
  type Request,
  test,
} from "@playwright/test"
import { chooseOption } from "./helpers/select"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}
async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { exact: true, name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill("Cinzel#2026!")
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const code = (
    await page.locator("[data-dev-verification-code]").textContent()
  )?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Missing local verification code")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
}
async function callTool<T>({
  request,
  key,
  origin,
  name,
  args = {},
}: {
  request: APIRequestContext
  key: string
  origin: string
  name: string
  args?: Record<string, unknown>
}): Promise<T> {
  const response = await request.post("/mcp", {
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
      origin,
    },
  })
  expect(response.status()).toBe(200)
  const text = await response.text(),
    frame = text.split("\n").find((line) => line.startsWith("data:"))
  const body = JSON.parse(frame ? frame.slice(5) : text)
  expect(body.error).toBeUndefined()
  expect(body.result?.isError).not.toBe(true)
  return body.result.structuredContent as T
}
async function issueKey(page: Page) {
  await gotoHydrated(page, "/settings/api-keys")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Chaves de API" }),
  })
  await panel.getByRole("textbox", { name: "Nome" }).fill("Smoke MCP")
  await panel
    .getByRole("checkbox", { name: "Ler workspace e projetos" })
    .check()
  await panel.getByRole("checkbox", { name: "Ler issues" }).check()
  await panel.getByRole("checkbox", { name: "Criar e editar issues" }).check()
  await panel.getByRole("checkbox", { name: "Criar e editar projetos" }).check()
  await panel
    .getByRole("checkbox", { name: "Criar e editar iniciativas" })
    .check()
  await chooseOption(
    panel.getByRole("combobox", { name: "Expira em" }),
    "30 dias",
  )
  await panel.getByRole("button", { name: "Criar chave" }).click()

  const secret = page.getByTestId("api-key-secret")
  await expect(secret).toBeVisible()
  const key = await secret.inputValue()
  expect(key.startsWith("cnz_agent_")).toBe(true)
  return key
}

async function status(page: Page, name: string) {
  await page.getByTestId("picker-status").click()
  await page.getByRole("option", { name, exact: true }).click()
  await expect(page.getByTestId("picker-status")).toHaveText(name)
}
test("duas pessoas, rascunho, MCP, board e visibilidade consultam ao vivo", async ({
  page,
  browser,
  request,
  baseURL,
}, testInfo) => {
  // Account/key setup and four visual layouts share this budget; live assertions keep their own deadlines.
  test.setTimeout(300_000)
  const suffix = crypto.randomUUID()
  const email = `live-b-${suffix}@example.com`
  await activateAccount(page, "Ana Live", `live-a-${suffix}@example.com`)
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Live workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await gotoHydrated(page, "/settings/members")
  const members = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await members.getByRole("textbox", { name: "E-mail" }).fill(email)
  await members.getByRole("button", { name: "Convidar" }).click()
  await expect(members.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
  const origin = new URL(baseURL ?? "").origin
  const secondContext = await browser.newContext({ locale: "pt-BR" })
  try {
    const second = await secondContext.newPage()
    const [key] = await Promise.all([
      issueKey(page),
      activateAccount(second, "Bia Live", email),
    ])
    await expect(second).toHaveURL(/\/issues$/)
    await gotoHydrated(page, "/issues")
    await page.getByTestId("header-new-issue").click()
    const composer = page.getByRole("dialog", { name: "Nova issue" })
    await composer
      .getByRole("textbox", { name: "Título" })
      .fill(`Live ${suffix}`)
    await composer.getByRole("button", { name: "Criar", exact: true }).click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/, { timeout: 30_000 })
    const issuePath = new URL(page.url()).pathname
    const issueId = issuePath.split("/").at(-1)
    if (!issueId) throw new Error("Missing issue id")
    await gotoHydrated(second, issuePath)
    await expect(page.getByTestId("live-presence")).toHaveAttribute(
      "aria-label",
      /Bia Live/,
      { timeout: 10_000 },
    )
    await expect(second.getByTestId("live-presence")).toHaveAttribute(
      "aria-label",
      /Ana Live/,
      { timeout: 10_000 },
    )
    // A focus-only field must adopt a pending remote title without emitting a save.
    const titleBeforeEdit = second.locator("#issue-detail-title")
    const originalTitle = await titleBeforeEdit.inputValue()
    const remoteTitle = `QA remote title ${suffix}`
    let remoteTitleLoaded = false
    let titleWrites = 0
    const remoteTitleResponse = async (
      response: import("@playwright/test").Response,
    ) => {
      if (
        response.request().method() !== "GET" ||
        !response.url().includes("_serverFn")
      )
        return
      try {
        if ((await response.text()).includes(remoteTitle))
          remoteTitleLoaded = true
      } catch {}
    }
    const titleWrite = (req: Request) => {
      if (req.method() === "POST" && req.postData()?.includes('"title"'))
        titleWrites++
    }
    second.on("response", remoteTitleResponse)
    second.on("request", titleWrite)
    try {
      await titleBeforeEdit.focus()
      await callTool({
        request,
        key,
        origin,
        name: "update_issue_content",
        args: { issueId, title: remoteTitle },
      })
      await expect.poll(() => remoteTitleLoaded, { timeout: 10_000 }).toBe(true)
      await expect(titleBeforeEdit).toBeFocused()
      await expect(titleBeforeEdit).toHaveValue(originalTitle)
      await titleBeforeEdit.blur()
      await expect(titleBeforeEdit).toHaveValue(remoteTitle, {
        timeout: 10_000,
      })
      const stored = await callTool<{ issue: { title: string } }>({
        request,
        key,
        origin,
        name: "get_issue",
        args: { issueId },
      })
      expect(stored.issue.title).toBe(remoteTitle)
      expect(titleWrites).toBe(0)
    } finally {
      second.off("response", remoteTitleResponse)
      second.off("request", titleWrite)
    }
    const draft = second
      .getByTestId("issue-description")
      .locator("[contenteditable=true]")
    await draft.fill("Descrição local ainda não salva")
    await status(page, "Em andamento")
    await expect(second.getByTestId("picker-status")).toHaveText(
      "Em andamento",
      { timeout: 10_000 },
    )
    await expect(draft).toHaveText("Descrição local ainda não salva")
    const title = second.locator("#issue-detail-title")
    await title.fill("Título em edição")
    await status(page, "Concluída")
    await expect(second.getByTestId("picker-status")).toHaveText("Concluída", {
      timeout: 10_000,
    })
    await expect(title).toHaveValue("Título em edição")
    await title.press("Escape")
    await title.blur()
    const comment = `Comentário MCP ${suffix}`
    await callTool({
      request,
      key,
      origin,
      name: "add_comment",
      args: { issueId, body: comment },
    })
    await expect(second.getByText(comment, { exact: true })).toBeVisible({
      timeout: 10_000,
    })
    const detail = await callTool<{ issue: { teamId: string } }>({
      request,
      key,
      origin,
      name: "get_issue",
      args: { issueId },
    })
    await gotoHydrated(
      second,
      `/board?team=${encodeURIComponent(detail.issue.teamId)}`,
    )
    await status(page, "A fazer")
    const card = second.locator(
      `[data-column-id="todo"] [data-issue-id="${issueId}"]`,
    )
    await expect(card).toBeVisible({ timeout: 10_000 })
    await status(page, "Em andamento")
    await expect(
      second.locator(
        `[data-column-id="in_progress"] [data-issue-id="${issueId}"]`,
      ),
    ).toBeVisible({ timeout: 10_000 })
    let requests = 0
    const count = (req: Request) => {
      if (req.method() === "POST" && req.postData()?.includes('"heartbeat"'))
        requests++
    }
    second.on("request", count)
    try {
      await second.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "hidden",
        })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      const before = requests
      await second.waitForTimeout(7000)
      expect(requests).toBe(before)
      await second.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => "visible",
        })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await expect
        .poll(() => requests, { timeout: 1000 })
        .toBeGreaterThan(before)
    } finally {
      second.off("request", count)
    }
    // The real header in both themes and widths: preset avatars stay 24px.
    await gotoHydrated(second, issuePath)
    for (const theme of ["light", "dark"])
      for (const width of [390, 1280]) {
        await second.setViewportSize({ width, height: 900 })
        await second.evaluate(
          (value) =>
            document.documentElement.classList.toggle("dark", value === "dark"),
          theme,
        )
        const presence = second.getByTestId("live-presence")
        await expect(presence).toBeVisible({ timeout: 10_000 })
        const avatar = presence.locator('[data-slot="avatar"]').first()
        const box = await avatar.boundingBox()
        expect(box?.width).toBe(24)
        expect(box?.height).toBe(24)
        await expect
          .poll(
            () =>
              second.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
            { timeout: 10_000 },
          )
          .toBe(true)
        await presence.focus()
        await expect(presence).toBeFocused()
        await second.screenshot({
          path: testInfo.outputPath(`presence-${theme}-${width}.png`),
        })
      }
  } finally {
    await secondContext.close()
  }
})
