import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueSuffix() {
  return `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page, workspace: string) {
  const suffix = uniqueSuffix()
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Teste Cinzel")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`nav-${suffix}@example.com`)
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
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(workspace)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/, { timeout: 15_000 })
}

/** Creates through the composer and returns the new issue's path. */
async function createIssue(page: Page, title: string, description: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.locator("#issue-description").fill(description)
  await composer.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return new URL(page.url()).pathname
}

async function addComment(page: Page, body: string) {
  const textbox = page.getByRole("textbox", { name: "Escreva um comentário…" })
  const submit = page.getByRole("button", { name: "Comentar" })
  await expect(async () => {
    await textbox.fill(body)
    await expect(submit).toBeEnabled({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
  await submit.click()
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: body }),
  ).toBeVisible()
}

// Production bug (2026-10-12): moving between two issue pages inside the
// app swapped the title but kept the first issue's description, with the
// save button armed (saving would overwrite the second issue). The editor's
// mode switch (`setEditable`) echoed its old content through `onChange` over
// the new value. The comments, also reported stale, are pinned here too.
// The descriptions carry `2 * 3`, which the editor serializes as `2 \* 3`:
// a re-seed that reported that as an edit armed the save button with the
// issue's own (normalized) text.
test("client navigation between issues swaps the description and the comments", async ({
  page,
}) => {
  test.setTimeout(90_000)
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Navegação ${suffix}`)
  const first = {
    comment: `Comentário só da primeira ${suffix}`,
    description: `Descrição exclusiva da primeira ${suffix}: 2 * 3 = 6`,
    title: `Primeira issue ${suffix}`,
  }
  const second = {
    description: `Descrição exclusiva da segunda ${suffix}: 2 * 3 = 6`,
    title: `Segunda issue ${suffix}`,
  }
  await createIssue(page, second.title, second.description)
  const firstPath = await createIssue(page, first.title, first.description)

  await gotoHydrated(page, firstPath)
  const description = page.getByTestId("issue-description")
  await expect(description).toContainText(first.description)
  await addComment(page, first.comment)

  // Client-side navigation to the second issue through the command menu.
  await page.keyboard.press("ControlOrMeta+k")
  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  await menu.getByRole("combobox").fill(second.title)
  await menu.getByRole("option", { name: new RegExp(second.title) }).click()
  await expect(page.locator("#issue-detail-title")).toHaveValue(second.title)

  await expect(description).toContainText(second.description)
  await expect(description).not.toContainText(first.description)
  await expect(
    page.getByRole("button", { name: "Salvar descrição" }),
  ).toHaveCount(0)
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: first.comment }),
  ).toHaveCount(0)

  // And back: the first issue's own content returns.
  await page.goBack()
  await expect(description).toContainText(first.description)
  await expect(description).not.toContainText(second.description)
  await expect(
    page.getByRole("button", { name: "Salvar descrição" }),
  ).toHaveCount(0)
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: first.comment }),
  ).toBeVisible()
})
