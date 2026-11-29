import { expect, type Page, test } from "@playwright/test"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
} from "./helpers/user-menu"

const password = "cinzel-dev-password"
const first = "Acme Atalho"
const second = "Ops Atalho"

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
    .fill(`shortcut-${suffix}@example.com`)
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
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(first)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  // The layout canonicalizes the slug-free URL to the active workspace's
  // slug in a replace redirect; wait for it before the slug is read.
  await expect(page).toHaveURL(/\/[^/]+\/issues$/)
}

/** The second workspace through settings; it is the page's workspace by URL. */
async function createSecondWorkspace(page: Page) {
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Workspaces", exact: true }).click()
  await settings
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill(second)
  await settings.getByRole("button", { name: "Criar workspace" }).click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  await closeSettings(page)
}

/** The slug in the URL path, for a `/<slug>/<rest>` page. */
function pathSlug(page: Page) {
  return new URL(page.url()).pathname.split("/")[1]
}

/** The server function behind a `/_serverFn/<id>` request, by name. */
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

/** Waits for the preference write behind a settings select. */
function preferenceWrite(page: Page, key: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.ok() &&
      serverFnName(response.url()).startsWith("setPreferenceFn") &&
      (response.request().postData() ?? "").includes(key),
  )
}

async function openSwitcher(page: Page) {
  await page.getByTestId("workspace-switcher").first().click()
  await expect(page.getByRole("menu")).toBeVisible()
}

/**
 * The digit the open menu shows next to `name` (`G N`, or `⌥G ⌥N` in the
 * modifier mode): the position in `workspaces`, read from the menu itself
 * so the spec never assumes an order.
 */
async function menuDigit(page: Page, name: string): Promise<number> {
  const hint = await page
    .getByRole("menuitem")
    .filter({ hasText: name })
    .getByTestId("workspace-switcher-shortcut")
    .textContent()
  if (!hint) throw new Error(`the menu shows no hint for ${name}`)
  const digit = Number(/\d/.exec(hint)?.[0])
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) {
    throw new Error(`the hint ${hint} is not a digit 1-9`)
  }
  return digit
}

/**
 * The keyboard family the page spells the hints with: the same rule as
 * `detectKeyPlatform`, read from the browser under test.
 */
async function pagePlatform(page: Page): Promise<"mac" | "other"> {
  return page.evaluate(() => {
    const data = (navigator as { userAgentData?: { platform?: string } })
      .userAgentData
    const platform = data?.platform || navigator.platform || navigator.userAgent
    return /mac|iphone|ipad|ipod/i.test(platform) ? "mac" : "other"
  })
}

/** Selects the `shortcuts.mode` preference through the settings modal. */
async function setShortcutMode(page: Page, option: RegExp) {
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings
    .getByRole("link", { name: "Preferências", exact: true })
    .click()
  await settings.getByRole("combobox", { name: "Atalhos de teclado" }).click()
  await Promise.all([
    preferenceWrite(page, "shortcuts.mode"),
    page.getByRole("option", { name: option }).click(),
  ])
  await page.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)
}

test("com o menu fechado, G + dígito troca de workspace; o número atual e os fora da lista não fazem nada", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createSecondWorkspace(page)
  // The slug URL is settled here: the settings close is done and no
  // navigation is pending, so the slug can be read without a race.
  const home = pathSlug(page)
  await expect(page).toHaveURL(new RegExp(`/${home}/issues$`))

  await openSwitcher(page)
  const digitFirst = await menuDigit(page, first)
  const digitSecond = await menuDigit(page, second)
  expect(new Set([digitFirst, digitSecond]).size).toBe(2)
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)

  // `G` + the second workspace's digit switches with the menu closed: the
  // trigger shows the new workspace and its slug is in the URL.
  await page.keyboard.press("g")
  await page.keyboard.press(String(digitSecond))
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    second,
  )
  const other = pathSlug(page)
  expect(other).not.toBe(home)
  await expect(page).toHaveURL(new RegExp(`/${other}/issues$`))

  // The current workspace has no shortcut: the same chord does nothing.
  await page.keyboard.press("g")
  await page.keyboard.press(String(digitSecond))
  await expect(page).toHaveURL(new RegExp(`/${other}/issues$`))
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    second,
  )

  // `G 3` with two workspaces does nothing, and the menu has no `G 3`.
  await page.keyboard.press("g")
  await page.keyboard.press("3")
  await expect(page).toHaveURL(new RegExp(`/${other}/issues$`))
  await openSwitcher(page)
  const hints = await page
    .getByRole("menuitem")
    .getByTestId("workspace-switcher-shortcut")
    .allTextContents()
  expect(new Set(hints).has("G 3")).toBe(false)
  expect(hints).toHaveLength(2)
  await page.keyboard.press("Escape")
})

test("com o menu aberto, o dígito troca e fecha; o dígito do atual só fecha", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createSecondWorkspace(page)
  const home = pathSlug(page)

  // Read the digits with the menu open, without closing it: the digit press
  // below is the switch itself.
  await openSwitcher(page)
  const digitFirst = await menuDigit(page, first)
  const digitSecond = await menuDigit(page, second)

  // The bare digit (the chord's second key, after the menu's letter search)
  // switches and closes the menu.
  await page.keyboard.press(String(digitSecond))
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    second,
  )
  const other = pathSlug(page)
  expect(other).not.toBe(home)

  // Back in the menu, the current workspace's digit only closes it.
  await openSwitcher(page)
  await page.keyboard.press(String(digitSecond))
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/${other}/issues$`))

  // The other digit switches back: the round trip lands on the home slug.
  await openSwitcher(page)
  await page.keyboard.press(String(digitFirst))
  await expect(page.getByRole("menu")).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/${home}/issues$`))
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    first,
  )

  // The `?` help and ⌘K list the other workspace with its digit, and not the
  // current one (the current workspace is not registered).
  await page.keyboard.press("?")
  const help = page.getByTestId("shortcuts-help")
  await expect(
    help.getByText(`Ir para o workspace ${second}`, { exact: true }),
  ).toBeVisible()
  await expect(
    help.locator("li").filter({ hasText: `Ir para o workspace ${second}` }),
  ).toContainText(`G ${digitSecond}`)
  await expect(
    help.getByText(`Ir para o workspace ${first}`, { exact: true }),
  ).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(help).toHaveCount(0)

  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  await page.keyboard.press("ControlOrMeta+k")
  await expect(
    menu
      .getByRole("option")
      .filter({ hasText: `Ir para o workspace ${second}` }),
  ).toContainText(`G ${digitSecond}`)
  await expect(
    menu
      .getByRole("option")
      .filter({ hasText: `Ir para o workspace ${first}` }),
  ).toHaveCount(0)
  // The chords join the navigation section: the other global actions keep
  // one row each, and neither the help nor a section of their own appears.
  await expect(
    menu.getByRole("option").filter({ hasText: "Criar issue" }),
  ).toHaveCount(1)
  await expect(menu.getByText("Geral", { exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
})

test("com o foco em um campo de texto, G e o dígito são só texto", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createSecondWorkspace(page)
  const home = pathSlug(page)

  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  await page.keyboard.press("ControlOrMeta+k")
  const input = menu.getByRole("combobox")
  await expect(input).toBeFocused()
  await page.keyboard.type("g2")
  await expect(input).toHaveValue("g2")
  await expect(page).toHaveURL(new RegExp(`/${home}/issues$`))
  await page.keyboard.press("Escape")
})

test("no modo modificador ⌥G e o dígito trocam e a dica é ⌥G ⌥N; no modo off nada troca", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createSecondWorkspace(page)
  const home = pathSlug(page)

  const hints = page
    .getByRole("menuitem")
    .getByTestId("workspace-switcher-shortcut")

  // The hint is not clipped in the menu, in the keys mode.
  await openSwitcher(page)
  expect(
    await hints.evaluateAll((elements) =>
      elements.every((element) => element.scrollWidth <= element.clientWidth),
    ),
  ).toBe(true)
  await page.keyboard.press("Escape")

  await setShortcutMode(page, /^Com /)
  const option = (await pagePlatform(page)) === "mac" ? "⌥" : "Alt+"
  await openSwitcher(page)
  const digitFirst = await menuDigit(page, first)
  const digitSecond = await menuDigit(page, second)
  const itemHint = (name: string) =>
    page
      .getByRole("menuitem")
      .filter({ hasText: name })
      .getByTestId("workspace-switcher-shortcut")
      .textContent()
  expect(await itemHint(first)).toBe(`${option}G ${option}${digitFirst}`)
  expect(await itemHint(second)).toBe(`${option}G ${option}${digitSecond}`)
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menu")).toHaveCount(0)

  // ⌥G + the digit switches, and the hint is not clipped in ⌥ either.
  await page.keyboard.press("Alt+g")
  await page.keyboard.press(`Alt+${digitSecond}`)
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    second,
  )
  const other = pathSlug(page)
  expect(other).not.toBe(home)
  await openSwitcher(page)
  expect(
    await hints.evaluateAll((elements) =>
      elements.every((element) => element.scrollWidth <= element.clientWidth),
    ),
  ).toBe(true)
  await page.keyboard.press("Escape")

  // The off mode: the sequence does not switch and the menu has no hint.
  await setShortcutMode(page, /^Desativados/)
  await page.keyboard.press("Alt+g")
  await page.keyboard.press(`Alt+${digitSecond}`)
  await expect(page).toHaveURL(new RegExp(`/${other}/issues$`))
  await openSwitcher(page)
  await expect(hints).toHaveCount(0)
})
