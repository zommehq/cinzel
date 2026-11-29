import { expect, type Locator, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"
const height = 844

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-mention-resize-${suffix}@example.com`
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
  return { id: new URL(page.url()).pathname.split("/").at(-1) ?? "", title }
}

/**
 * Opens the @ list in `scope`, then resizes desktop → 390px → desktop with the
 * list still open: after each resize the list must stay open and fit the
 * viewport on every side.
 */
async function expectListFitsWhileResizing(
  page: Page,
  scope: Locator,
  title: string,
  label: string,
) {
  await page.setViewportSize({ width: 1440, height })
  const prompt = scope.getByTestId("assistant-prompt")
  const popup = scope.getByTestId("assistant-context-popup")
  await prompt.fill(`@${title}`)
  await expect(popup).toBeVisible()
  await expect(popup.getByRole("listbox")).toHaveAttribute("aria-busy", "false")
  await expect(
    popup.getByRole("option").filter({ hasText: title }),
  ).toBeVisible()

  for (const width of [1440, 390, 1440]) {
    await page.setViewportSize({ width, height })
    await expect(popup, `${label} ${width}px open`).toBeVisible()
    await expect
      .poll(
        async () => {
          const box = await popup.boundingBox()
          if (!box) return "no box"
          const edges = {
            bottom: box.y + box.height <= height,
            left: box.x >= 0,
            right: box.x + box.width <= width,
            top: box.y >= 0,
          }
          return Object.entries(edges)
            .filter(([, inside]) => !inside)
            .map(([edge]) => `${edge} ${JSON.stringify(box)}`)
            .join(", ")
        },
        { message: `${label} ${width}px edges outside the viewport` },
      )
      .toBe("")
  }
  await prompt.press("Escape")
  await prompt.fill("")
}

test("DJA-514: a lista do @ cabe na tela ao redimensionar aberta (página e painel)", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)
  const record = await createIssue(
    page,
    `Contexto redimensionado ${Date.now()}`,
  )

  await gotoHydrated(page, "/assistant")
  await expectListFitsWhileResizing(
    page,
    page.getByTestId("assistant-page"),
    record.title,
    "/assistant",
  )

  // The ✨ of a page without a record opens the panel with no context, so the
  // issue is still offered by @.
  await gotoHydrated(page, "/issues")
  await page.locator("[data-assistant-trigger]").first().click()
  const dialog = page.getByRole("dialog", { name: "Assistente de IA" })
  await expect(dialog).toBeVisible()
  await expectListFitsWhileResizing(page, dialog, record.title, "panel")
})
