import { expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `${prefix}-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Dona")
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail("cmd"))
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
    .fill("Acme Comandos")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Creates through the composer, from the list (the detail page shares the title id). */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** The server function behind a `/_serverFn/<id>` request, by name. */
function serverFnName(url: string): string | null {
  const match = url.match(/\/_serverFn\/([^/?]+)/)
  if (!match) return null
  try {
    const json = Buffer.from(
      match[1].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8")
    const parsed = JSON.parse(json) as { export?: string }
    return (parsed.export ?? "").replace(/_createServerFn_handler$/, "")
  } catch {
    return null
  }
}

test("⌘K busca no servidor com debounce, abre a issue e os atalhos S, ? e G I funcionam", async ({
  page,
}) => {
  test.setTimeout(150_000)
  await signUpWithWorkspace(page)
  for (let index = 1; index <= 25; index += 1) {
    await createIssue(page, `Tarefa ${index}`)
  }
  await gotoHydrated(page, "/issues")

  const calls: string[] = []
  page.on("request", (request) => {
    const name = serverFnName(request.url())
    if (name) calls.push(name)
  })

  await page.keyboard.press("ControlOrMeta+k")
  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  const input = menu.getByRole("combobox")
  await expect(input).toBeFocused()

  // One request per settled query, none for the whole list.
  await input.fill("Tarefa 12")
  await expect(
    menu.getByRole("option", { name: "PLA-12 · Tarefa 12" }),
  ).toBeVisible()
  await expect(menu.getByRole("option", { name: /^PLA-/ })).toHaveCount(1)
  // Every word of the query in the title also matches (DJA-287), so
  // "Tarefa 12" joins the seven phrase hits, after them.
  await input.fill("Tarefa 2")
  await expect(menu.getByRole("option", { name: /^PLA-/ })).toHaveCount(8)
  await expect(
    menu.getByRole("option", { name: /^PLA-/ }).last(),
  ).toHaveAccessibleName("PLA-12 · Tarefa 12")
  // Typed key by key under the debounce: one query for the whole string.
  await input.fill("")
  await page.keyboard.type("Tarefa")
  await expect(menu.getByRole("option", { name: /^PLA-/ })).toHaveCount(20)
  await expect
    .poll(() => calls.filter((name) => name === "searchCommandMenuFn").length)
    .toBe(3)
  expect(calls.filter((name) => name === "listIssuesFn")).toEqual([])

  // A new query hides the previous hits at once: Enter before the debounce
  // settles opens nothing. The request for the new text is the barrier.
  await input.fill("Tarefa 12")
  await expect(
    menu.getByRole("option", { name: "PLA-12 · Tarefa 12" }),
  ).toBeVisible()
  const staleSearch = page.waitForResponse(
    (response) =>
      serverFnName(response.url()) === "searchCommandMenuFn" &&
      // The search is a POST (typed text stays out of the URL): match the body.
      (response.request().postData() ?? "").includes("zzzz"),
  )
  await input.fill("zzzz")
  await page.keyboard.press("Enter")
  await expect(menu).toBeVisible()
  await expect(page).toHaveURL(/\/issues$/)
  await staleSearch
  await expect(menu.getByRole("option", { name: /^PLA-/ })).toHaveCount(0)
  await expect(menu.getByText("Nenhum resultado")).toBeVisible()

  // Keyboard only: the first hit opens with Enter.
  await input.fill("Tarefa 7")
  await expect(
    menu.getByRole("option", { name: "PLA-7 · Tarefa 7" }),
  ).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Tarefa 7")
  await expect(menu).toHaveCount(0)

  // A full document request of the detail must stream to the end: the
  // route registers shortcuts on the client only, so SSR cannot stall on it.
  const started = Date.now()
  await page.goto(page.url(), { timeout: 10_000 })
  await page.locator("html[data-hydrated]").waitFor({ timeout: 10_000 })
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Tarefa 7", { timeout: 10_000 })
  expect(Date.now() - started).toBeLessThan(10_000)

  // `S` opens the status picker; arrows and Enter pick without the mouse.
  await expect(page.getByTestId("picker-status")).toHaveText("A fazer")
  await page.keyboard.press("s")
  const statusPicker = page.getByRole("dialog", { name: "Alterar status" })
  // Focus stays in the search field; the highlighted row (`aria-selected`)
  // starts on the current status, so one ArrowDown reaches "Em andamento".
  await expect(statusPicker.getByRole("option", { selected: true })).toHaveText(
    "A fazer",
  )
  await page.keyboard.press("ArrowDown")
  await expect(statusPicker.getByRole("option", { selected: true })).toHaveText(
    "Em andamento",
  )
  await page.keyboard.press("Enter")
  await expect(statusPicker).toHaveCount(0)
  await expect(page.getByTestId("picker-status")).toHaveText("Em andamento")

  // `I` assigns to me straight away.
  await page.keyboard.press("i")
  await expect(page.getByTestId("picker-assignee")).toHaveText("Dona")

  // `⇧C` is the cycle picker only; `C` is the composer only.
  await page.keyboard.press("Shift+C")
  await expect(
    page.getByRole("dialog", { name: "Alterar ciclo" }),
  ).toBeVisible()
  await expect(page.getByRole("dialog", { name: "Nova issue" })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog", { name: "Alterar ciclo" })).toHaveCount(
    0,
  )
  await page.keyboard.press("c")
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await expect(composer).toBeVisible()
  await expect(page.getByRole("dialog", { name: "Alterar ciclo" })).toHaveCount(
    0,
  )
  await composer.getByRole("button", { name: "Cancelar" }).click()
  await expect(composer).toHaveCount(0)

  // `?` lists the open issue's actions first; Escape closes it.
  await page.keyboard.press("?")
  const help = page.getByTestId("shortcuts-help")
  await expect(
    help.getByRole("heading", { name: "Atalhos de teclado" }),
  ).toBeVisible()
  const sections = help.getByRole("heading", { level: 3 })
  await expect(sections).toHaveText(["Issue aberta", "Geral"])
  await expect(help.getByText("Alterar status")).toBeVisible()
  // `⌘K` over the help swaps it for the menu: never both.
  await page.keyboard.press("ControlOrMeta+k")
  await expect(help).toHaveCount(0)
  await expect(menu).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(menu).toHaveCount(0)
  await page.keyboard.press("?")
  await expect(help).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(help).toHaveCount(0)

  // The `G I` chord navigates back to the list; `G M` opens My issues.
  await page.keyboard.press("g")
  await page.keyboard.press("i")
  await expect(page).toHaveURL(/\/issues$/)
  await page.keyboard.press("g")
  await page.keyboard.press("m")
  await expect(page).toHaveURL(/\/my-issues$/)
  await page.keyboard.press("g")
  await page.keyboard.press("i")
  await expect(page).toHaveURL(/\/issues$/)

  // With a selection the same keys act on the bar, listed under "Seleção".
  await checkAndConfirm(
    page.getByRole("checkbox", { name: "Selecionar PLA-1", exact: true }),
  )
  await page.keyboard.press("ControlOrMeta+k")
  await expect(menu.getByText("Seleção")).toBeVisible()
  await expect(
    menu.getByRole("option", { name: "Alterar status S" }),
  ).toHaveAttribute("aria-selected", "true")
  await page.keyboard.press("Enter")
  await page
    .getByRole("menu", { name: "Status" })
    .getByRole("menuitem", { name: "Concluída" })
    .click()
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "1 issues atualizadas.",
  )
})
