import { expect, type Locator, type Page, test } from "@playwright/test"

const password = "cinzel-dev-password"

// The board gets a viewport wide enough for its five columns (same reason
// as `board-dnd.e2e.test.ts`): Playwright's `dragTo` and the column hover
// need the columns in view.
test.use({ viewport: { height: 900, width: 1800 } })

/**
 * Component labels owned by this slice (`reactivity-20261005`): the
 * regression asserts that none of them logs `STRICT_READ_UNTRACKED`.
 * Other components' preexisting debt is captured and printed in the
 * failure message (the orchestrator triages it under DJA-155), but it is
 * not asserted here, so this file stays green when the owned surfaces are.
 */
const BOARD_LABELS = ["<BoardPage>", "<BoardDisplayOptions>"]
const DIALOG_LABELS = ["<ArtifactCreateDialogPanel>", "<ArtifactCreateDialog>"]
const ASSISTANT_LABELS = ["<AssistantPage>"]

interface ReactivityCapture {
  /** Every `STRICT_READ_UNTRACKED` warning body (repair-guide footers excluded). */
  strict: string[]
  /** Uncaught page errors, in order. */
  pageErrors: string[]
  /** Warnings whose label is one of `labels`. */
  owned: (labels: readonly string[]) => string[]
  /** Zero page errors and zero owned-label warnings, with the full capture in the failure message. */
  assertClean: (labels: readonly string[]) => void
}

function captureReactivity(page: Page): ReactivityCapture {
  const strict: string[] = []
  const pageErrors: string[] = []
  page.on("console", (message) => {
    const text = message.text()
    // The real warning carries "will not update"; the once-per-code
    // `[CODE] repair guide: …` footer only carries the code.
    if (
      !text.includes("STRICT_READ_UNTRACKED") ||
      !text.includes("will not update")
    )
      return
    strict.push(text)
  })
  page.on("pageerror", (error) => {
    pageErrors.push(String(error))
  })
  const owned = (labels: readonly string[]) =>
    strict.filter((text) => labels.some((label) => text.includes(label)))
  return {
    assertClean: (labels) => {
      expect(pageErrors, "pageerror captured during the flow").toEqual([])
      expect(
        owned(labels),
        [
          `STRICT_READ_UNTRACKED captured from ${labels.join(", ")}:`,
          ...owned(labels),
          "",
          "All STRICT_READ_UNTRACKED captured (other components' debt):",
          ...strict,
        ].join("\n"),
      ).toEqual([])
    },
    owned,
    pageErrors,
    strict,
  }
}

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
    .fill(`reactivity-${suffix}@example.com`)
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

/** Creates through the composer from the list and returns the issue id. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return page.url().split("/").at(-1) ?? ""
}

function column(page: Page, label: string): Locator {
  return page.locator('[data-slot="board-column"]', {
    has: page.getByRole("heading", { level: 2, name: label, exact: true }),
  })
}

/** `has` is resolved from the card itself, so the inner locator is page-rooted. */
function card(page: Page, scope: Locator | Page, key: string): Locator {
  return scope.locator('[data-slot="board-card"]', {
    has: page.getByText(key, { exact: true }),
  })
}

async function createDocumentContext(page: Page): Promise<string> {
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const dialog = page.getByRole("dialog", { name: "Novo documento" })
  await dialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  const title = `Contexto reatividade ${Date.now()}`
  await dialog.getByRole("textbox", { name: "Título" }).fill(title)
  await dialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()
  return title
}

test("quadro segue query/agrupamento e o BoardPage não lê solto", async ({
  page,
}) => {
  const diagnostics = captureReactivity(page)

  await signUpWithWorkspace(page)
  await createIssue(page, "Reatividade quadro um")
  await createIssue(page, "Reatividade quadro dois")

  // The two issues start in the status grouping, both "A fazer".
  await gotoHydrated(page, "/board")
  const todo = column(page, "A fazer")
  await expect(card(page, todo, "PLA-1")).toBeVisible()
  await expect(card(page, todo, "PLA-2")).toBeVisible()

  // Group by priority through the display options: the URL carries the
  // grouping and the columns regroup the same cards.
  await page.getByTestId("issue-display-trigger").click()
  const display = page.getByRole("menu", { name: "Exibição" })
  // "Prioridade" is both a grouping and an order; the grouping list comes first.
  await display
    .getByRole("menuitemradio", { name: "Prioridade", checked: false })
    .first()
    .click()
  await expect(page).toHaveURL(/group=priority/)
  await page.keyboard.press("Escape")
  const none = column(page, "Nenhuma")
  await expect(card(page, none, "PLA-1")).toBeVisible()
  await expect(card(page, none, "PLA-2")).toBeVisible()

  // The grouping survives a full reload: the board follows the URL, not a
  // one-time body read.
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page).toHaveURL(/group=priority/)
  await expect(card(page, column(page, "Nenhuma"), "PLA-1")).toBeVisible()

  // Back on the status board the canceled column toggles on and off.
  await gotoHydrated(page, "/board")
  const toggle = page.getByTestId("board-toggle-canceled")
  await expect(column(page, "Cancelada")).toHaveCount(0)
  await toggle.click()
  await expect(column(page, "Cancelada")).toBeVisible()
  await toggle.click()
  await expect(column(page, "Cancelada")).toHaveCount(0)

  diagnostics.assertClean(BOARD_LABELS)
})

test("composer de artifact cria com tipo/título escolhidos sem ler solto", async ({
  page,
}) => {
  const diagnostics = captureReactivity(page)

  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/documents")

  // "Documento" is not the default (spec): the created record must carry
  // the picked kind, not the seed.
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const canceled = page.getByRole("dialog", { name: "Novo documento" })
  await canceled.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Documento", exact: true }).click()
  await canceled.getByRole("button", { name: "Cancelar" }).click()
  await expect(canceled).toHaveCount(0)
  // Reopening on the same page exercises the panel's remount policy.
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const dialog = page.getByRole("dialog", { name: "Novo documento" })
  await expect(dialog.getByRole("button", { name: "Tipo" })).toContainText(
    "Especificação",
  )
  await dialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Documento", exact: true }).click()
  const title = `Documento reatividade ${Date.now()}`
  await dialog.getByRole("textbox", { name: "Título" }).fill(title)
  await dialog.getByRole("button", { name: "Criar", exact: true }).click()

  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()
  await expect(page.locator("#artifact-kind")).toContainText("Documento")

  // Back on the list, the composer remounts with the default kind (spec):
  // the trigger shows "Especificação" again — no state leaks across opens.
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const second = page.getByRole("dialog", { name: "Novo documento" })
  await expect(second.getByRole("button", { name: "Tipo" })).toContainText(
    "Especificação",
  )
  await second.getByRole("textbox", { name: "Título" }).fill("Rascunho dois")
  await second.getByRole("button", { name: "Cancelar" }).click()
  await expect(second).toHaveCount(0)

  diagnostics.assertClean(DIALOG_LABELS)
})

test("assistant envia prompt contextual ao provider fake e lista o run após navegar", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const diagnostics = captureReactivity(page)

  await signUpWithWorkspace(page)
  const documentTitle = await createDocumentContext(page)

  await gotoHydrated(page, "/assistant")
  await expect(page.getByTestId("assistant-page")).toBeVisible()

  // Record mentions attach locally to the next request.
  await page.getByTestId("assistant-prompt").fill(`@${documentTitle}`)
  await page
    .getByTestId("assistant-context-popup")
    .getByRole("option")
    .filter({ hasText: documentTitle })
    .click()
  await expect(page.getByTestId("assistant-context-chip")).toContainText(
    documentTitle,
  )

  // Send the prompt: the fake provider answers and the draft shows.
  const prompt = `Contexto reatividade ${Date.now()}`
  await page.getByRole("textbox", { name: "O que você precisa?" }).fill(prompt)
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  await expect(page.getByTestId("assistant-draft").first()).toBeVisible()

  // Navigate away and back: the page re-hydrates and the finished run
  // (with its prompt) is still listed.
  await page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByRole("link", { name: "Issues", exact: true })
    .click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)
  await page
    .locator('[data-slot="sidebar"]')
    .first()
    .getByRole("link", { name: "Assistente", exact: true })
    .click()
  await expect(page).toHaveURL(/\/assistant$/)
  await page.locator("html[data-hydrated]").waitFor()
  await expect(
    page.getByTestId("assistant-runs").getByText(prompt),
  ).toBeVisible()

  diagnostics.assertClean(ASSISTANT_LABELS)
})
