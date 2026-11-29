import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-context-search-${suffix}@example.com`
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
  await page.getByTestId("header-new-issue").click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** Match the real TanStack Start context-search endpoint, without a fixed id. */
function isContextSearch(url: URL) {
  const id = url.pathname.split("/_serverFn/")[1]
  if (!id) return false
  try {
    const name = JSON.parse(
      Buffer.from(id, "base64url").toString("utf8"),
    ).export
    return name === "searchAssistantContextFn_createServerFn_handler"
  } catch {
    return false
  }
}

test("DJA-421: resultados antigos não selecionam contexto durante a próxima busca", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const suffix = Date.now()
  const firstTitle = `Anterior ${suffix}`
  const nextTitle = `Seguinte ${suffix}`
  await createIssue(page, firstTitle)
  await createIssue(page, nextTitle)
  await gotoHydrated(page, "/assistant")

  const prompt = page.getByTestId("assistant-prompt")
  const popup = page.getByTestId("assistant-context-popup")
  const listbox = popup.getByRole("listbox").first()
  const firstResponse = page.waitForResponse(
    (response) =>
      isContextSearch(new URL(response.url())) &&
      (response.request().postData() ?? "").includes(firstTitle),
  )
  await prompt.fill(`@${firstTitle}`)
  await expect(popup).toBeVisible()
  expect((await firstResponse).ok()).toBe(true)
  const first = popup.getByRole("option").filter({ hasText: firstTitle })
  await expect(first).toBeVisible()

  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let intercepted = false
  await page.route(isContextSearch, async (route) => {
    if (!(route.request().postData() ?? "").includes(nextTitle)) {
      return route.continue()
    }
    const response = await route.fetch()
    intercepted = true
    await held
    await route.fulfill({ response })
  })
  try {
    await prompt.fill(`@${nextTitle}`)
    await expect.poll(() => intercepted).toBe(true)
    await expect(first).toBeVisible()
    await expect(first).toHaveAttribute("aria-disabled", "true")
    await expect(listbox).toHaveAttribute("aria-busy", "true")

    // A stale result must reject pointer and keyboard selection while pending.
    await prompt.press("ArrowDown")
    await prompt.press("ArrowUp")
    await prompt.press("Enter")
    await expect(page.getByTestId("assistant-context-chip")).toHaveCount(0)
    await first.click({ force: true })
    await expect(page.getByTestId("assistant-context-chip")).toHaveCount(0)
    await expect(prompt).toHaveValue(`@${nextTitle}`)

    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      await expect(page.locator("html")).toHaveClass(
        colorScheme === "dark" ? /dark/ : /^(?!.*dark)/,
      )
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 })
        await expect(first).toBeVisible()
        await page.screenshot({
          path: testInfo.outputPath(`pending-${colorScheme}-${width}.png`),
        })
      }
    }

    release()
    const next = popup.getByRole("option").filter({ hasText: nextTitle })
    await expect(next).toBeVisible()
    await expect(first).toHaveCount(0)
    await expect(next).not.toHaveAttribute("aria-disabled", "true")
    await expect(listbox).not.toHaveAttribute("aria-busy", "true")
    await next.click()
    await expect(page.getByTestId("assistant-context-chip")).toContainText(
      nextTitle,
    )
    await expect(prompt).toHaveValue("")
  } finally {
    release()
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("DJA-421: erro libera a lista e permite buscar de novo pelo composer", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const title = `Recuperação ${Date.now()}`
  await createIssue(page, title)
  await gotoHydrated(page, "/assistant")

  let fail = true
  await page.route(isContextSearch, (route) =>
    fail ? route.abort() : route.continue(),
  )
  try {
    const prompt = page.getByTestId("assistant-prompt")
    const popup = page.getByTestId("assistant-context-popup")
    const listbox = popup.getByRole("listbox").first()
    await prompt.fill("@Busca que falha")
    await expect(popup).toBeVisible()
    await expect(page.getByRole("alert")).toHaveText(
      "Não foi possível buscar contextos. Tente de novo.",
    )
    await expect(listbox).not.toHaveAttribute("aria-busy", "true")
    await expect(page.getByTestId("assistant-context-chip")).toHaveCount(0)

    fail = false
    await prompt.fill(`@${title}`)
    const current = popup.getByRole("option").filter({ hasText: title })
    await expect(current).toBeVisible()
    await expect(page.getByRole("alert")).toHaveCount(0)
    await expect(listbox).not.toHaveAttribute("aria-busy", "true")
    await prompt.press("ArrowDown")
    await prompt.press("ArrowUp")
    await prompt.press("ArrowDown")
    await prompt.press("Enter")
    await expect(page.getByTestId("assistant-context-chip")).toContainText(
      title,
    )
  } finally {
    await page.unrouteAll({ behavior: "wait" })
  }
})
