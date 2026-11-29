import { expect, type Page, test } from "@playwright/test"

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
    .fill(`lix-${suffix}@example.com`)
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
    .fill("Acme Engineering")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Creates through the composer and returns the issue id from the URL. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url().split("/").pop() as string
}

/** Toggles "Mostrar arquivadas", opening the display menu only if needed. */
async function clickShowArchived(page: Page) {
  const item = page.getByTestId("issue-show-archived")
  if (!(await item.isVisible())) {
    await page.getByRole("button", { name: "Exibição" }).click()
  }
  await item.click()
}

function row(page: Page, title: string) {
  return page.locator('[data-slot="issue-row"]', {
    has: page.getByText(title, { exact: true }),
  })
}

test("archive hides the issue and restore/trash round-trips it", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  const title = `Issue ${Date.now()}`
  const issueId = await createIssue(page, title)

  // --- Archive: the row disappears from the default list.
  await page.getByTestId("issue-archive").click()
  // The detail reloads with the archived banner.
  await expect(page.getByTestId("issue-archived-banner")).toBeVisible()
  await gotoHydrated(page, "/issues")
  await expect(row(page, title)).toHaveCount(0)

  // --- "Mostrar arquivadas" brings the row back and writes the URL.
  // (The router round-trips JSON-like flag values, so the URL may carry the
  // quoted form; the parsed search is the boolean either way.)
  await clickShowArchived(page)
  await expect(page).toHaveURL(/archived=(%22)?true/)
  await expect(row(page, title)).toBeVisible()
  // Toggle off: the row leaves the list again.
  await clickShowArchived(page)
  await expect(row(page, title)).toHaveCount(0)

  // --- Unarchive from the detail: the row is back in the default list.
  await gotoHydrated(page, `/issues/${issueId}`)
  await page.getByTestId("issue-unarchive").click()
  await expect(page.getByTestId("issue-archived-banner")).toHaveCount(0)
  await gotoHydrated(page, "/issues")
  await expect(row(page, title)).toBeVisible()

  // --- Trash: the confirm panel gates the destructive action.
  await gotoHydrated(page, `/issues/${issueId}`)
  await page.getByTestId("issue-trash-start").click()
  await expect(page.getByTestId("issue-trash-panel")).toBeVisible()
  await page.getByTestId("issue-trash-confirm").click()
  // The action leaves the detail back to the list.
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, title)).toHaveCount(0)

  // --- The detail page of a trashed issue is read-only, with a banner.
  await gotoHydrated(page, `/issues/${issueId}`)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
  await expect(page.getByTestId("picker-status")).toBeDisabled()

  // --- The assign-me shortcut ("i") must not fire on a trashed page: the
  // issue keeps "Não atribuído".
  await page.keyboard.press("i")
  await page.waitForTimeout(800)
  await expect(page.getByText("Não atribuído")).toBeVisible()

  // --- Trash list: the row lives there, with a restore action.
  await gotoHydrated(page, "/issues")
  await page.getByTestId("issues-trash-tab").click()
  await expect(page).toHaveURL(/deleted=(%22)?true/)
  const trashed = row(page, title)
  await expect(trashed).toBeVisible()
  // Reveal the hover-only restore button, then restore from the row.
  await trashed.hover()
  await page.getByTestId(`issue-restore-${issueId}`).click()
  await expect(trashed).toHaveCount(0)

  // --- The row is back in the default list and the trash is empty.
  await gotoHydrated(page, "/issues")
  await expect(row(page, title)).toBeVisible()
  await page.getByTestId("issues-trash-tab").click()
  await expect(page.getByText("Lixeira vazia.")).toBeVisible()
})
