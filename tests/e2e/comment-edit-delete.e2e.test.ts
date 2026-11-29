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
    .fill(`ced-${suffix}@example.com`)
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

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

async function addComment(page: Page, body: string) {
  const textbox = page.getByRole("textbox", { name: "Escreva um comentário…" })
  const submit = page.getByRole("button", { name: "Comentar" })
  // On slow runners the composer can re-render right after hydration and
  // drop a fill that landed first; fill again until the button enables.
  await expect(async () => {
    await textbox.fill(body)
    await expect(submit).toBeEnabled({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
  await submit.click()
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: body }),
  ).toBeVisible()
}

test("edit and delete a comment on the issue page", async ({ page }) => {
  test.setTimeout(60_000)
  // Hydration problems surface in the browser console, not in the dev log:
  // fail the run if Solid reports a key miss anywhere in this journey.
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))
  const suffix = uniqueSuffix()
  await signUpWithWorkspace(page, `Comentários ${suffix}`)
  await createIssue(page, `Issue comentários ${suffix}`)

  // Add the comment through the composer.
  await addComment(page, "texto original")
  const body = page.getByTestId(/comment-body-/).filter({
    hasText: "texto original",
  })
  await expect(body).toBeVisible()

  // Edit: the author's actions menu offers «Editar»; the inline editor
  // replaces the text and tags the row with «(editado)».
  await page.getByRole("button", { name: "Ações do comentário" }).click()
  await page.getByRole("menuitem", { name: "Editar" }).click()
  const editor = page.getByRole("textbox", { name: "Editar" })
  await expect(editor).toBeVisible()
  await editor.fill("texto editado")
  await page.getByRole("button", { name: "Salvar", exact: true }).click()

  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: "texto editado" }),
  ).toBeVisible()
  await expect(page.getByText("texto original")).toHaveCount(0)
  await expect(page.getByText("(editado)")).toBeVisible()

  // The edit survives a reload: server data, not a local signal.
  await gotoHydrated(page, page.url())
  await expect(
    page.getByTestId(/comment-body-/).filter({ hasText: "texto editado" }),
  ).toBeVisible()
  await expect(page.getByText("(editado)")).toBeVisible()

  // Delete: the menu offers «Excluir» only after a confirmation.
  await page.getByRole("button", { name: "Ações do comentário" }).click()
  await page.getByRole("menuitem", { name: "Excluir" }).click()
  await expect(
    page.getByRole("button", { name: "Excluir", exact: true }),
  ).toBeVisible()
  await expect(page.getByText("Excluir este comentário?")).toBeVisible()
  await page.getByRole("button", { name: "Excluir", exact: true }).click()

  // The row keeps its place as a muted placeholder and the text is gone
  // from the page.
  await expect(page.getByText("Comentário excluído")).toBeVisible()
  await expect(page.getByText("texto editado")).toHaveCount(0)
  await expect(page.getByText("texto original")).toHaveCount(0)
  await expect(page.getByText("(editado)")).toHaveCount(0)

  // And the placeholder survives a reload.
  await gotoHydrated(page, page.url())
  await expect(page.getByText("Comentário excluído")).toBeVisible()
  await expect(page.getByText("texto editado")).toHaveCount(0)

  expect(consoleErrors.filter((text) => /hydration/i.test(text))).toEqual([])
})
