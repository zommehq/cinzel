import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-context-loader-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora IA")
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail())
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
    .fill("Workspace IA E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

interface IssueContext {
  id: string
  title: string
  url: string
}

async function issueContexts(page: Page) {
  await signUpWithWorkspace(page)
  const contexts: IssueContext[] = []
  for (const name of ["A", "B"]) {
    const title = `Contexto ${name} ${Date.now()}`
    await createIssue(page, title)
    await page.getByRole("link", { name: "Todas as issues" }).waitFor()
    const path = new URL(page.url()).pathname
    const id = path.split("/").pop()
    if (!id) throw new Error("Missing created issue id")
    const assistant = path.replace(/\/issues\/[^/]+$/, "/assistant")
    contexts.push({
      id,
      title,
      url: `${assistant}?${new URLSearchParams({ context: `issue:${id}` })}`,
    })
  }
  return contexts
}

async function expectPromptContext(page: Page, expected: IssueContext) {
  const prompt = `Verificar contexto ${expected.title} ${Date.now()}`
  const composer = page.getByRole("textbox", { name: "O que você precisa?" })
  await composer.fill(prompt)
  const posted = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/ai/chat",
  )
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  expect((await posted).postDataJSON().forwardedProps.contexts).toEqual([
    { id: expected.id, type: "issue" },
  ])
  // The route is aborted before the server/provider; the failed send restores the draft.
  await expect(composer).toHaveValue(prompt)
}

/** Sample visible frames while the real client router commits the new URL. */
async function navigateAndObserve(page: Page, target: IssueContext) {
  return page.evaluate(async ({ title, url }) => {
    const router = window.__TSR_ROUTER__
    if (!router) throw new Error("TanStack client router not available")
    const frames: {
      context: string | null
      label: string | null
      settled: boolean
    }[] = []
    let settled = false
    let running = true
    const sample = () => {
      frames.push({
        context: new URL(location.href).searchParams.get("context"),
        settled,
        label:
          document.querySelector('[data-testid="assistant-context-chip"]')
            ?.textContent ?? null,
      })
      if (running) requestAnimationFrame(sample)
    }
    sample()
    await router.navigate({ href: url })
    settled = true
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    )
    running = false
    return { frames, title }
  }, target)
}

test("DJA-422: navegação cliente A→B mantém seletor e mensagem no contexto da URL", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  const [a, b] = await issueContexts(page)
  await page.route("**/ai/chat", (route) => route.abort())
  await gotoHydrated(page, a.url)
  const chip = page
    .getByTestId("assistant-context-chip")
    .filter({ hasText: a.title })
  const composer = page.getByRole("textbox", { name: "O que você precisa?" })
  await expect(chip).toBeVisible()
  await expectPromptContext(page, a)
  // Explicit removal wins over the unchanged URL until a new navigation seeds B.
  await chip.getByRole("button").click()
  await expect(page.getByTestId("assistant-context-chip")).toHaveCount(0)
  await composer.fill("Sem contexto explícito")
  const withoutContext = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === "/ai/chat" &&
      request.method() === "POST",
  )
  await page.getByTestId("assistant-send").click()
  expect((await withoutContext).postDataJSON().forwardedProps.contexts).toEqual(
    [],
  )
  await expect(composer).toHaveValue("Sem contexto explícito")
  await composer.fill("Rascunho mantido durante navegação")
  const original = await composer.elementHandle()
  const timeOrigin = await page.evaluate(() => performance.timeOrigin)
  const started = Date.now()
  const observed = await navigateAndObserve(page, b)
  await testInfo.attach("client-navigation-frames", {
    body: JSON.stringify(observed, null, 2),
    contentType: "application/json",
  })
  expect(Date.now() - started).toBeLessThan(30_000)
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
  expect(await original?.evaluate((node) => node.isConnected)).toBe(true)
  await expect(composer).toHaveValue("Rascunho mantido durante navegação")
  await expectPromptContext(page, b)
  await expect(
    page.getByTestId("assistant-context-chip").filter({ hasText: b.title }),
  ).toBeVisible()
  const wrong = observed.frames.filter(
    (frame) =>
      frame.settled &&
      frame.context === `issue:${b.id}` &&
      frame.label !== null &&
      !frame.label.includes(b.title),
  )
  expect(
    wrong,
    "every visible frame after client navigation settles must show B",
  ).toEqual([])
})

test("DJA-422: seletor A→B e voltar/avançar seguem a URL sem desmontar o chat", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  const [a, b] = await issueContexts(page)
  await page.route("**/ai/chat", (route) => route.abort())
  await gotoHydrated(page, a.url)
  const chip = page
    .getByTestId("assistant-context-chip")
    .filter({ hasText: a.title })
  const composer = page.getByRole("textbox", { name: "O que você precisa?" })
  await expect(chip).toBeVisible()
  const original = await composer.elementHandle()
  const timeOrigin = await page.evaluate(() => performance.timeOrigin)
  // A pushed client entry makes Back/forward meaningful: the initial chip replaces.
  await navigateAndObserve(page, b)
  for (const context of [a, b]) {
    await composer.fill(`Rascunho ${context.title}`)
    await navigateAndObserve(page, context)
    await expect
      .poll(() => new URL(page.url()).searchParams.get("context"))
      .toBe(`issue:${context.id}`)
    await expect(
      page
        .getByTestId("assistant-context-chip")
        .filter({ hasText: context.title }),
    ).toBeVisible()
    expect(await original?.evaluate((node) => node.isConnected)).toBe(true)
    await expect(composer).toHaveValue(`Rascunho ${context.title}`)
    await expectPromptContext(page, context)
  }
  await page.goBack()
  await expect
    .poll(() => new URL(page.url()).searchParams.get("context"))
    .toBe(`issue:${a.id}`)
  await expect(
    page.getByTestId("assistant-context-chip").filter({ hasText: a.title }),
  ).toBeVisible()
  await expectPromptContext(page, a)
  await page.goForward()
  await expect
    .poll(() => new URL(page.url()).searchParams.get("context"))
    .toBe(`issue:${b.id}`)
  await expect(
    page.getByTestId("assistant-context-chip").filter({ hasText: b.title }),
  ).toBeVisible()
  await expectPromptContext(page, b)
  expect(await original?.evaluate((node) => node.isConnected)).toBe(true)
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
  await page.screenshot({ path: testInfo.outputPath("history-context-b.png") })
})

function isContextResolution(url: URL) {
  const id = url.pathname.split("/_serverFn/")[1]
  if (!id) return false
  try {
    return (
      JSON.parse(Buffer.from(id, "base64url").toString("utf8")).export ===
      "resolveAssistantContextFn_createServerFn_handler"
    )
  } catch {
    return false
  }
}

test("DJA-422: seletor mantém chat e rascunho com resolução lenta de contextos novos", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  const contexts = await issueContexts(page)
  await page.route("**/ai/chat", (route) => route.abort())
  await gotoHydrated(page, "/assistant")
  const composer = page.getByRole("textbox", { name: "O que você precisa?" })
  const original = await composer.elementHandle()
  if (!original) throw new Error("Composer not mounted")
  try {
    for (const context of contexts) {
      let release = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let intercepted = false
      await page.route(isContextResolution, async (route) => {
        if (!(route.request().postData() ?? "").includes(context.id))
          return route.continue()
        const response = await route.fetch()
        intercepted = true
        await held
        await route.fulfill({ response })
      })
      try {
        const draft = `Preservar ${context.title}`
        await composer.fill(draft)
        const navigation = navigateAndObserve(page, context)
        await expect.poll(() => intercepted).toBe(true)
        // Keep the real response held beyond the router's 1000ms pending threshold.
        const frames = await original.evaluate(async (node) => {
          if (!(node instanceof HTMLTextAreaElement)) {
            throw new Error("Unexpected composer element")
          }
          const started = performance.now()
          const observations: {
            connected: boolean
            draft: string
            visible: boolean
          }[] = []
          while (performance.now() - started < 1600) {
            observations.push({
              connected: node.isConnected,
              draft: node.value,
              visible: node.getClientRects().length > 0,
            })
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => resolve()),
            )
          }
          return observations
        })
        expect(
          frames.filter(
            (frame) =>
              !frame.connected || !frame.visible || frame.draft !== draft,
          ),
          "pending navigation preserves the same composer and its draft",
        ).toEqual([])
        release()
        await navigation
        await expect(
          page
            .getByTestId("assistant-context-chip")
            .filter({ hasText: context.title }),
        ).toBeVisible()
        await expect
          .poll(() => new URL(page.url()).searchParams.get("context"))
          .toBe(`issue:${context.id}`)
        await expectPromptContext(page, context)
      } finally {
        release()
      }
    }
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      await expect(page.locator("html")).toHaveClass(
        colorScheme === "dark" ? /dark/ : /^(?!.*dark)/,
      )
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 })
        await expect(
          page
            .getByTestId("assistant-context-chip")
            .filter({ hasText: contexts[1].title }),
        ).toBeVisible()
        await page.screenshot({
          path: testInfo.outputPath(`context-${colorScheme}-${width}.png`),
        })
      }
    }
  } finally {
    await page.unrouteAll({ behavior: "wait" })
  }
})
