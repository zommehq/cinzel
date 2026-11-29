import { expect, type Locator, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

const password = "cinzel-dev-password"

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
    .fill(`icon-buttons-${suffix}@example.com`)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()

  // The verification e-mail travels in sessionStorage now (never in the
  // URL), so the landing URL no longer carries the `?email=` query.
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
    .fill("Acme Icones")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/**
 * Hovers the control and asserts its tooltip (Base UI, portaled to <body>)
 * opens with the given text and ends fully visible. The tooltip fades in
 * with an opacity transition, so the computed opacity is polled to its
 * final value (the animation may still be running); with `opacity: 0` the
 * text-only assertion would still pass, so the visibility is what proves
 * the tooltip actually shows.
 */
async function expectTooltip(button: Locator, text: string | RegExp) {
  const page = button.page()
  const tooltip = page.locator('[data-slot="tooltip-content"][data-open]')
  await button.hover()
  await expect
    .poll(
      async () => tooltip.evaluate((node) => getComputedStyle(node).opacity),
      { message: "tooltip computed opacity" },
    )
    .toBe("1")
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toContainText(text)
}

/** An icon button carries its label only as `aria-label`, never as text. */
async function expectIconButton(
  button: Locator,
  name: string,
  tooltip: string | RegExp,
) {
  await expect(button).toHaveAccessibleName(name)
  await expect(button).toHaveText("")
  await expectTooltip(button, tooltip)
}

/**
 * The shared dev log mixes every connected browser's console (another slice
 * may be verifying against the same server), so this spec tags its own
 * warnings to keep attribution unambiguous.
 */
function captureConsoleWarnings(page: Page) {
  page.on("console", (message) => {
    if (message.type() === "warning") {
      console.log(`[icon-buttons][console-warn] ${message.text()}`)
    }
    if (message.type() === "error") {
      console.log(`[icon-buttons][console-error] ${message.text()}`)
    }
  })
}

test("issues toolbar and selection bar are icon buttons with tooltips", async ({
  page,
}) => {
  test.setTimeout(180_000)
  captureConsoleWarnings(page)
  await signUpWithWorkspace(page)
  await createIssue(page, "Icone uma")
  await createIssue(page, "Icone duas")
  await gotoHydrated(page, "/issues")

  // --- Page header actions: save view and board are icons + tooltip.
  const saveView = page.getByTestId("save-view-trigger")
  // ⌥V on macOS, Alt+V elsewhere (the runner's Chromium may be either).
  await expectIconButton(saveView, "Salvar view", /Salvar view.*(⌥V|Alt\+V)/)
  await expectIconButton(
    page
      .locator('[data-slot="page-header-actions"]')
      .getByRole("button", { name: "Quadro" }),
    "Quadro",
    "Quadro",
  )

  // --- The trash mode moved to the header as a pressed icon toggle.
  const trashTab = page.getByTestId("issues-trash-tab")
  await expect(trashTab).toHaveAttribute("aria-pressed", "false")
  await expectIconButton(trashTab, "Lixeira", "Lixeira")
  await expect(page.getByRole("tab", { name: "Todas" })).toBeVisible()

  await trashTab.click()
  await expect(page).toHaveURL(/deleted=(%22)?true/)
  await expect(trashTab).toHaveAttribute("aria-pressed", "true")
  // The status-tab row is empty in the trash list and hidden with it.
  await expect(page.getByRole("tab", { name: "Todas" })).toHaveCount(0)
  await expect(page.getByText("Lixeira vazia.")).toBeVisible()

  // Pressing it again is the way back.
  await trashTab.click()
  await expect(page).toHaveURL(/\/issues($|\?)/)
  await expect(trashTab).toHaveAttribute("aria-pressed", "false")
  await expect(page.getByRole("tab", { name: "Todas" })).toBeVisible()

  // --- Selection bar: icon triggers, tooltips, and the count stays text.
  await checkAndConfirm(
    page.getByRole("checkbox", { name: "Selecionar PLA-1", exact: true }),
  )
  const bar = page.getByTestId("selection-bar")
  // The plural form is fixed in the i18n string ("{{ count }} selecionadas").
  await expect(bar).toContainText("1 selecionadas")

  await expectIconButton(
    bar.getByRole("button", { name: "Selecionar todas" }),
    "Selecionar todas",
    "Selecionar todas",
  )
  await expectIconButton(
    bar.getByRole("button", { name: "Status", exact: true }),
    "Status",
    "Status",
  )
  await expectIconButton(
    bar.getByRole("button", { name: "Responsável" }),
    "Responsável",
    "Responsável",
  )
  await expectIconButton(
    bar.getByRole("button", { name: "Labels" }),
    "Labels",
    "Labels",
  )
  await expectIconButton(
    bar.getByRole("button", { name: "Projeto" }),
    "Projeto",
    "Projeto",
  )
  await expectIconButton(
    bar.getByRole("button", { name: "Arquivar", exact: true }),
    "Arquivar",
    "Arquivar",
  )
  await expectIconButton(
    bar.getByRole("button", { name: "Mover para a lixeira" }),
    "Mover para a lixeira",
    "Mover para a lixeira",
  )
})

test("detail and board headers use icon buttons with tooltips", async ({
  page,
}) => {
  test.setTimeout(180_000)
  captureConsoleWarnings(page)
  await signUpWithWorkspace(page)
  await createIssue(page, "Icone duas")

  // --- Issue detail header: archive and trash are icons + tooltip.
  const archive = page.getByTestId("issue-archive")
  await expectIconButton(archive, "Arquivar", "Arquivar")
  const trashStart = page.getByTestId("issue-trash-start")
  await expectIconButton(
    trashStart,
    "Mover para a lixeira",
    "Mover para a lixeira",
  )

  // --- Board header: the list link is an icon + tooltip.
  await gotoHydrated(page, "/issues")
  await page
    .locator('[data-slot="page-header-actions"]')
    .getByRole("button", { name: "Quadro" })
    .click()
  await expect(page).toHaveURL(/\/board/)
  const list = page
    .locator('[data-slot="page-header-actions"]')
    .getByRole("button", { name: "Lista", exact: true })
  await expectIconButton(list, "Lista", "Lista")
  // Amendment 3: the floating assistant panel (its header buttons and the
  // clipping bug) is rebuilt by another worker; the panel items left this spec.
})
