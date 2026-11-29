import { expect, type Page, test } from "@playwright/test"
import { openSettingsFromUserMenu, settingsDialog } from "./helpers/user-menu"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`layout-${suffix}@example.com`)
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
    .fill("Acme Layout")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

function serverFnName(url: string) {
  const id = url.split("/_serverFn/")[1]?.split("?")[0]
  if (!id) return ""
  try {
    const json = Buffer.from(
      id.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8")
    return (JSON.parse(json) as { export?: string }).export ?? ""
  } catch {
    return ""
  }
}

function preferenceWrite(page: Page, key: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.ok() &&
      serverFnName(response.url()).startsWith("setPreferenceFn") &&
      (response.request().postData() ?? "").includes(key),
  )
}

/** ⌥ plus a physical key, as the browser reports it: `code` and `altKey`. */
function pressWithAlt(page: Page, code: string, key: string, shiftKey = false) {
  return page.evaluate(
    ([code, key, shiftKey]) => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          altKey: true,
          bubbles: true,
          cancelable: true,
          code,
          key,
          shiftKey,
        }),
      )
    },
    [code, key, shiftKey] as const,
  )
}

test("no modo ⌥, um layout ABNT2 acha [ e ? pela tecla física", async ({
  page,
}) => {
  // The Keyboard Map API of an ABNT2 keyboard: `[` lives on BracketRight
  // and `/ ?` on IntlRo (a US layout has `]` and nothing there).
  await page.addInitScript(() => {
    const layout = new Map([
      ["BracketLeft", "´"],
      ["BracketRight", "["],
      ["IntlRo", "/"],
      ["Slash", ";"],
    ])
    const getLayoutMap = () => Promise.resolve(layout)
    // Chromium's own `navigator.keyboard` (no `layoutchange` event) gets the
    // fake map; a browser without it gets a minimal one.
    const keyboard = (navigator as { keyboard?: object }).keyboard
    if (keyboard) {
      Object.defineProperty(keyboard, "getLayoutMap", {
        configurable: true,
        value: getLayoutMap,
      })
    } else {
      Object.defineProperty(navigator, "keyboard", {
        configurable: true,
        value: { getLayoutMap },
      })
    }
  })
  await signUpWithWorkspace(page)
  const panel = page.locator('[data-slot="sidebar"]').first()
  await expect(panel).toHaveAttribute("data-state", "expanded")

  // In the default `keys` mode ⌥ presses are not shortcuts.
  await page.keyboard.press("Alt+BracketRight")
  await expect(panel).toHaveAttribute("data-state", "expanded")

  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings
    .getByRole("link", { name: "Preferências", exact: true })
    .click()
  await settings.getByRole("combobox", { name: "Atalhos de teclado" }).click()
  await Promise.all([
    preferenceWrite(page, "shortcuts.mode"),
    page.getByRole("option", { name: /^Com / }).click(),
  ])
  await page.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)

  // ⌥ + BracketRight is ⌥[ on this layout: the sidebar collapses.
  await Promise.all([
    preferenceWrite(page, "sidebar.collapsed"),
    page.keyboard.press("Alt+BracketRight"),
  ])
  await expect(panel).toHaveAttribute("data-state", "collapsed")

  // ⌥ + Shift + IntlRo is ⌥? on this layout: the help opens, labels as before.
  await pressWithAlt(page, "IntlRo", "?", true)
  const help = page.getByTestId("shortcuts-help")
  await expect(
    help.getByRole("heading", { name: "Atalhos de teclado" }),
  ).toBeVisible()
  await expect(help.getByText(/^(⌥\[|Alt\+\[)$/)).toBeVisible()
  await expect(help.getByText(/^(⌥\?|Alt\+\?)$/)).toBeVisible()
})
