import { expect, type Page, test } from "@playwright/test"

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
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail("sem"))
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
    .fill("Acme Sem")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Creates through the composer with a description and lands on the detail. */
async function createIssue(page: Page, title: string, description: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.locator("#issue-description").fill(description)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/**
 * Semantic search end-to-end on the fake provider: the query shares words
 * with the issue but is not a substring of it, so only the embeddings path
 * (the lazy refresh before the read, the query prompt and the cosine floor)
 * can produce the hit. The same similarity drives the composers'
 * "Possíveis duplicadas" section.
 */
test("semantic search finds an issue without a substring match and the composers warn about duplicates", async ({
  page,
}) => {
  test.setTimeout(150_000)
  const hydrationMisses: string[] = []
  page.on("console", (message) => {
    if (
      message.type() === "warning" &&
      /Hydration key miss/i.test(message.text())
    ) {
      hydrationMisses.push(message.text())
    }
  })

  await signUpWithWorkspace(page)
  const issueTitle = "Corrigir cache de navegação entre páginas"
  const issueDescription =
    "O cache de navegação entre páginas expira cedo demais e recarrega o conteúdo."
  await createIssue(page, issueTitle, issueDescription)

  // 1. Command menu: a word-sharing query that no LIKE can match.
  await gotoHydrated(page, "/issues")
  await page.keyboard.press("ControlOrMeta+k")
  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  const input = menu.getByRole("combobox")
  await input.fill("cache navegação corrigir")
  await expect(
    menu.getByRole("option", {
      name: `PLA-1 · ${issueTitle}`,
    }),
  ).toBeVisible({ timeout: 20_000 })
  // The semantic hit is the only one: no keyword row for that phrase.
  await expect(menu.getByRole("option", { name: /^PLA-/ })).toHaveCount(1)
  await page.keyboard.press("Escape")
  await expect(menu).toBeHidden()

  // 2. The issue composer surfaces the similar open issue while the
  //    title is being typed (debounced, non-blocking, advisory).
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer
    .getByRole("textbox", { name: "Título" })
    .fill("Ajustar o cache de navegação entre páginas")
  const composerSimilar = composer.getByTestId("composer-similar-issues")
  await expect(composerSimilar).toBeVisible({ timeout: 20_000 })
  await expect(composerSimilar.getByText(issueTitle)).toBeVisible()
  await expect(composerSimilar.getByText("PLA-1")).toBeVisible()
  // The composer still works while the suggestion is on screen.
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)

  // 3. The intake composer warns the same way.
  await gotoHydrated(page, "/intakes/new")
  await page
    .locator("#intake-title")
    .fill("Ajustar o cache de navegação entre páginas")
  const intakeSimilar = page.getByTestId("intake-similar-issues")
  await expect(intakeSimilar).toBeVisible({ timeout: 20_000 })
  await expect(intakeSimilar.getByText(issueTitle)).toBeVisible()

  // 4. The command menu also surfaces documents, which have no keyword
  //    path: only the embeddings index can rank one. Created through the
  //    documents page, it is found by shared words and opens the document.
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const docDialog = page.getByRole("dialog", { name: "Novo documento" })
  await docDialog
    .locator("#artifact-create-name")
    .fill("Relatório de cache de navegação")
  await docDialog.getByRole("button", { name: "Criar" }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  // The menu's keydown listener only exists after hydration: wait for it,
  // or the next keystroke is sent into a page that is not listening yet.
  await page.locator("html[data-hydrated]").waitFor()
  const artifactId = new URL(page.url()).pathname.split("/").pop()
  if (!artifactId) throw new Error("Document id not found in the URL")

  await page.keyboard.press("ControlOrMeta+k")
  await input.fill("cache de navegação relatório")
  const docOption = menu.getByRole("option", {
    name: "Relatório de cache de navegação",
  })
  await expect(docOption).toBeVisible({ timeout: 20_000 })
  await docOption.click()
  await expect(page).toHaveURL(new RegExp(`/documents/${artifactId}$`))

  // Checked last: the hydration consoles of the full page loads flushed.
  expect(hydrationMisses).toEqual([])
})
