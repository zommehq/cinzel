import { expect, type Locator, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `popup-open-${suffix}@example.com`
}

async function signUpWithWorkspace(page: Page) {
  await page.goto("/sign-up")
  await page.locator("html[data-hydrated]").waitFor()
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora Popup")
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
    .fill("Workspace Popup E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.locator("html[data-hydrated]").waitFor()
}

/** The computed color of `var(--primary)` in the current theme. */
function primaryColor(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement("span")
    probe.style.color = "var(--primary)"
    document.body.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  })
}

/** The element's color with its CSS transitions run to the end. */
function settledColor(locator: Locator) {
  return locator.evaluate((element) => {
    for (const animation of element.getAnimations()) animation.finish()
    return getComputedStyle(element).color
  })
}

async function createIssueWithComment(page: Page, body: string) {
  await page.goto("/issues")
  await page.locator("html[data-hydrated]").waitFor()
  await page.getByTestId("header-new-issue").click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill("Issue popup")
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const textbox = page.getByRole("textbox", { name: "Escreva um comentário…" })
  const submit = page.getByRole("button", { name: "Comentar" })
  // The composer can re-render right after hydration and drop a fill that
  // landed first; fill again until the button enables.
  await expect(async () => {
    await textbox.fill(body)
    await expect(submit).toBeEnabled({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
  await submit.click()
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: body }),
  ).toBeVisible()
}

/**
 * Opens the trigger's popup and checks the open state: primary color and a
 * new background while open, also under hover, and neither after Escape.
 */
async function expectOpenState(
  page: Page,
  trigger: Locator,
  name: string,
  primary: string,
) {
  await expect(trigger).not.toHaveAttribute("data-popup-open")
  const closedBackground = await trigger.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  )
  await expect(trigger).not.toHaveCSS("color", primary)
  // Hover opens at most the tooltip: no open state (Base UI marks a tooltip
  // trigger with `data-popup-open` too). The button transitions its color,
  // so read it with the transitions finished.
  await trigger.hover()
  await page.waitForTimeout(300)
  expect(await settledColor(trigger), `${name} hover`).not.toBe(primary)

  await trigger.click()
  await expect(trigger).toHaveAttribute("data-popup-open")
  // Away from the trigger, so the hover state does not mask the open one.
  await page.mouse.move(0, 0)
  await expect(trigger, name).toHaveCSS("color", primary)
  await expect(trigger, name).not.toHaveCSS(
    "background-color",
    closedBackground,
  )
  // The open state also wins over the ghost button's hover.
  await trigger.hover()
  await expect(trigger, `${name} hovered`).toHaveCSS("color", primary)
  // Away again, so Escape closes the popup and not the hover tooltip.
  await page.mouse.move(0, 0)

  await page.keyboard.press("Escape")
  await expect(trigger).not.toHaveAttribute("data-popup-open")
  await expect(trigger, name).not.toHaveCSS("color", primary)
}

/**
 * Operator pin 1: a button that opens a popup shows a light primary
 * background and the primary color while its popup is open.
 */
test("botões que abrem popup mostram o estado aberto em primary", async ({
  page,
}) => {
  test.setTimeout(150_000)
  await signUpWithWorkspace(page)
  const primary = await primaryColor(page)

  for (const testId of ["issue-filters-trigger", "issue-display-trigger"]) {
    await expectOpenState(page, page.getByTestId(testId), testId, primary)
  }

  // The board's "Exibição" is a text button, not an `IconButton`.
  await page.goto("/board")
  await page.locator("html[data-hydrated]").waitFor()
  const boardDisplay = page.getByTestId("issue-display-trigger")
  await expect(boardDisplay).toHaveText("Exibição")
  await expectOpenState(page, boardDisplay, "board display", primary)

  // The comment's "…" menu.
  await createIssueWithComment(page, "comentário popup")
  await expectOpenState(
    page,
    page.getByRole("button", { name: "Ações do comentário" }),
    "comment actions",
    primary,
  )

  // The issue's value pickers and "+ Adicionar relação" open popovers too.
  const statusPicker = page.getByTestId("picker-status")
  await expectOpenState(page, statusPicker, "status picker", primary)
  // The value's status icon keeps its own stroke on the open state, so it
  // stays legible on the `primary/10` background.
  const iconShape = statusPicker.locator("svg [class*='stroke-status']").first()
  const closedStroke = await iconShape.evaluate(
    (element) => getComputedStyle(element).stroke,
  )
  await statusPicker.click()
  await expect(statusPicker).toHaveAttribute("data-popup-open")
  await expect(iconShape, "status icon on the open state").toHaveCSS(
    "stroke",
    closedStroke,
  )
  expect(closedStroke).not.toBe(primary)
  await page.keyboard.press("Escape")
  await expect(statusPicker).not.toHaveAttribute("data-popup-open")
  await expectOpenState(
    page,
    page.getByTestId("relation-add"),
    "relation adder",
    primary,
  )
})
