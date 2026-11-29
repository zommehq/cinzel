import { expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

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
    .fill(`mover-${suffix}@example.com`)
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
    .fill("Acme Mover Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Creates the second team through the settings modal and closes it. */
async function createTeam(page: Page, name: string, key: string) {
  await gotoHydrated(page, "/issues?settings=teams")
  await page.getByRole("textbox", { name: "Nome do time" }).fill(name)
  await page.getByRole("textbox", { name: "Chave do time" }).fill(key)
  await page.getByRole("button", { name: "Criar time" }).click()
  await expect(page.getByRole("status")).toHaveText("Time criado.")
  await gotoHydrated(page, "/issues")
}

/** Creates through the composer from the list and returns the detail URL.
 * The composer defaults to the first team by key (AIE here), so the
 * workspace's default team is chosen explicitly. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByTestId("composer-team").click()
  await page
    .getByRole("option", { name: "PLA · Platform", exact: true })
    .click()
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url()
}

test("o detalhe move a issue e o ⌘K a encontra pela chave antiga", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createTeam(page, "AI Engineering", "AIE")
  const detail = await createIssue(page, "Mover pelo detalhe")

  // The team property shows the current team and offers the other one.
  const teamPicker = page.getByTestId("picker-team")
  await expect(teamPicker).toHaveText(/PLA · Platform/)
  await teamPicker.click()
  await page
    .getByRole("option", { name: "AIE · AI Engineering", exact: true })
    .click()

  // The write settles and the page revalidates: the new key is on the page
  // and the picker points at the new team.
  await expect(page.getByText("AIE-1", { exact: true }).first()).toBeVisible()
  await expect(teamPicker).toHaveText(/AIE · AI Engineering/)
  await expect(page).toHaveURL(new RegExp(`${detail}$`))

  // The old key keeps resolving: ⌘K finds the issue by it, with the
  // current key in the hit.
  await page.keyboard.press("ControlOrMeta+k")
  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  const input = menu.getByRole("combobox")
  await input.fill("PLA-1")
  await expect(
    menu.getByRole("option", { name: "AIE-1 · Mover pelo detalhe" }),
  ).toBeVisible()
  await expect(menu.getByRole("option", { name: /^AIE-1 · / })).toHaveCount(1)
  await menu.getByRole("option", { name: /^AIE-1 · / }).click()
  await expect(page).toHaveURL(new RegExp(`${detail}$`))

  // The move is in the activity trail.
  await page.getByRole("tab", { name: "Atividade" }).click()
  await expect(
    page.getByRole("listitem").filter({ hasText: "mudou o time" }).first(),
  ).toBeVisible()
})

test("a seleção em massa move as issues e a lista mostra as chaves novas", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createTeam(page, "AI Engineering", "AIE")
  await createIssue(page, "Lote um")
  await createIssue(page, "Lote dois")
  // The composer lands on the new issue's detail; the selection checkboxes
  // live on the list.
  await gotoHydrated(page, "/issues")

  for (const key of ["PLA-1", "PLA-2"]) {
    await checkAndConfirm(
      page.getByRole("checkbox", { name: `Selecionar ${key}`, exact: true }),
    )
  }
  const bar = page.getByTestId("selection-bar")
  await expect(bar).toContainText("2 selecionadas")

  await bar.getByRole("button", { name: "Time", exact: true }).click()
  await page
    .getByRole("menu", { name: "Time" })
    .getByRole("menuitem", { name: "AIE · AI Engineering" })
    .click()
  await expect(page.getByTestId("selection-bar-status")).toContainText(
    "2 issues atualizadas",
  )
  // The menu closes on the pick, then fades out: a click before it
  // unmounts lands on the closing popup.
  await expect(page.getByRole("menu", { name: "Time" })).toHaveCount(0)

  // The revalidation lands both issues at the new team with fresh keys.
  await expect(
    page.locator('[data-slot="issue-row"]', {
      has: page.getByText("AIE-1", { exact: true }),
    }),
  ).toBeVisible()
  await expect(
    page.locator('[data-slot="issue-row"]', {
      has: page.getByText("AIE-2", { exact: true }),
    }),
  ).toBeVisible()

  // One all-or-nothing move (DJA-639): the two rows are exactly the
  // destination's consecutive first numbers — a gap or a foreign key would
  // fail the exact pair.
  await expect(page.locator('[data-slot="issue-row"]')).toHaveCount(2)
  expect(
    (
      await page
        .locator('[data-slot="issue-row"]')
        .getByText(/^AIE-\d+$/)
        .allTextContents()
    ).sort(),
  ).toEqual(["AIE-1", "AIE-2"])
})
