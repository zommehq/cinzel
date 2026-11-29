import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `sticky-header-${suffix}@example.com`
}

async function signUpWithWorkspace(page: Page) {
  await page.goto("/sign-up")
  await page.locator("html[data-hydrated]").waitFor()
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora Sticky")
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
    .fill("Workspace Sticky E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.locator("html[data-hydrated]").waitFor()
}

async function createIssue(page: Page, title: string) {
  await page.goto("/issues")
  await page.locator("html[data-hydrated]").waitFor()
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** Opens "Salvar view" from the issue list and saves it as a personal view. */
async function saveView(page: Page, name: string) {
  const trigger = page.getByTestId("save-view-trigger")
  await expect(trigger).toHaveAccessibleName("Salvar view")
  await trigger.click()
  const dialog = page.getByRole("dialog", { name: /Salvar/ })
  await dialog.getByRole("textbox", { name: "Nome" }).fill(name)
  await dialog.getByRole("button", { name: "Visibilidade" }).click()
  await page
    .getByRole("dialog", { name: "Visibilidade" })
    .getByRole("option", { exact: true, name: "Pessoal" })
    .click()
  await dialog.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name })).toBeVisible()
}

/**
 * Scrolls the content area to its end and checks the header: at the top of
 * the content area before and after, the first row under it at the start,
 * the last row fully visible at the end and the header painted over the
 * rows. The list must scroll more than one content-area height, so a
 * containing block one viewport tall would release the header.
 */
async function expectStickyHeader(page: Page, total: number, label: string) {
  const viewport = page.locator('[data-slot="scroll-area-viewport"]').first()
  const header = page.locator('[data-slot="page-header"]')
  const rows = page.locator('[data-slot="issue-row"]')
  await expect(rows).toHaveCount(total)

  const scroller = await viewport.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }))
  expect(
    scroller.scrollHeight,
    `${label}: list more than twice the content area`,
  ).toBeGreaterThan(scroller.clientHeight * 2)
  const viewportTop = (await viewport.boundingBox())?.y
  if (viewportTop === undefined) throw new Error("no viewport box")

  // At the top, the first row starts under the header, not behind it.
  const headerBox = await header.boundingBox()
  const firstBox = await rows.first().boundingBox()
  if (!headerBox || !firstBox) throw new Error("no header or row box")
  expect(headerBox.y, label).toBe(viewportTop)
  expect(firstBox.y, label).toBeGreaterThanOrEqual(
    headerBox.y + headerBox.height,
  )

  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(scroller.clientHeight)
  const scrolledHeader = await header.boundingBox()
  const lastBox = await rows.last().boundingBox()
  const viewportBox = await viewport.boundingBox()
  if (!scrolledHeader || !lastBox || !viewportBox)
    throw new Error("no box after scrolling")
  expect(scrolledHeader.y, `${label}: header top after scrolling`).toBe(
    viewportTop,
  )
  expect(lastBox.y, label).toBeGreaterThanOrEqual(
    scrolledHeader.y + scrolledHeader.height,
  )
  expect(lastBox.y + lastBox.height, label).toBeLessThanOrEqual(
    viewportBox.y + viewportBox.height + 1,
  )
  const onTop = await page.evaluate(
    ({ x, y }) =>
      Boolean(
        document.elementFromPoint(x, y)?.closest('[data-slot="page-header"]'),
      ),
    {
      x: scrolledHeader.x + scrolledHeader.width / 2,
      y: scrolledHeader.y + scrolledHeader.height - 4,
    },
  )
  expect(onTop, `${label}: the header paints over the scrolled rows`).toBe(true)
}

/**
 * Operator pin 4 ("deixa fixo"): the page header block (bar and tabs) stays
 * at the top of the scrolling content area, and rows scroll under it
 * without being cut at the top or bottom of the list, on the issue list and
 * on a saved view in list mode.
 */
test("o cabeçalho da página fica fixo no topo da área de conteúdo ao rolar", async ({
  page,
}) => {
  test.setTimeout(240_000)
  await signUpWithWorkspace(page)
  const total = 16
  for (let index = 1; index <= total; index += 1) {
    await createIssue(page, `Sticky ${String(index).padStart(2, "0")}`)
  }
  await page.goto("/issues")
  await page.locator("html[data-hydrated]").waitFor()
  await page.setViewportSize({ width: 1280, height: 320 })
  await expectStickyHeader(page, total, "issues")

  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto("/issues")
  await page.locator("html[data-hydrated]").waitFor()
  await saveView(page, "View sticky")
  await page.setViewportSize({ width: 1280, height: 320 })
  await expectStickyHeader(page, total, "view list")
})
