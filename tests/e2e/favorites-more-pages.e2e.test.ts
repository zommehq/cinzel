import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `favorites-more-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page
    .getByRole("textbox", { exact: true, name: "Nome" })
    .fill("Autora Favoritos")
  await page
    .getByRole("textbox", { exact: true, name: "E-mail" })
    .fill(uniqueEmail())
  await page.getByRole("textbox", { exact: true, name: "Senha" }).fill(password)
  await page.getByRole("button", { exact: true, name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const code = (
    await page.locator("[data-dev-verification-code]").textContent()
  )?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await page
    .getByRole("textbox", { exact: true, name: "Código de verificação" })
    .fill(code)
  await page.getByRole("button", { exact: true, name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { exact: true, name: "Nome do workspace" })
    .fill("Workspace Favoritos Mais")
  await page.getByRole("button", { exact: true, name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

function chips(page: Page) {
  return page.getByTestId("favorites-bar").getByTestId("favorite-chip")
}

async function removeCurrentFavorite(page: Page) {
  await page.getByTestId("favorite-toggle").click()
  await expect(page.getByTestId("favorite-toggle")).toHaveAttribute(
    "aria-pressed",
    "false",
  )
}

async function favoriteCurrentRecord(
  page: Page,
  label: string,
  pathPattern: RegExp,
) {
  const toggle = page.getByTestId("favorite-toggle")
  await expect(toggle).toHaveAttribute("aria-pressed", "false")
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-pressed", "true")
  const chip = page
    .getByTestId("favorites-bar")
    .getByRole("link", { exact: true, name: label })
  await expect(chip).toBeVisible()

  await gotoHydrated(page, "/issues")
  await page
    .getByTestId("favorites-bar")
    .getByRole("link", { exact: true, name: label })
    .click()
  await expect(page).toHaveURL(pathPattern)
  await expect(page.locator("html[data-hydrated]")).toHaveCount(1)
  await expect(page.getByTestId("favorite-toggle")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await removeCurrentFavorite(page)
  await expect(
    page
      .getByTestId("favorites-bar")
      .getByRole("link", { exact: true, name: label }),
  ).toHaveCount(0)
}

async function createIntake(page: Page, title: string) {
  await page.getByTestId("sidebar-team-intakes").click()
  await expect(page).toHaveURL(/\/intakes\?team=/)
  await page
    .getByRole("link", { exact: true, name: "Novo intake" })
    .first()
    .click()
  await expect(page).toHaveURL(/\/intakes\/new\?team=/)
  await page.getByRole("textbox", { exact: true, name: "Título" }).fill(title)
  await page
    .getByRole("textbox", { exact: true, name: "Contexto" })
    .fill("Contexto do favorito.")
  await page
    .getByRole("textbox", { exact: true, name: "Resultado esperado" })
    .fill("Resultado do favorito.")
  await page.getByTestId("intake-submit").click()
  await expect(page).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
  return title
}

async function createInitiative(page: Page, name: string) {
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill(name)
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  return name
}

async function createCycle(page: Page) {
  await page.getByRole("link", { exact: true, name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByTestId("cycle-create-next").click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+\?team=/)
}

async function createAssistantRun(page: Page) {
  await gotoHydrated(page, "/assistant")
  const prompt = page.getByRole("textbox", {
    exact: true,
    name: "O que você precisa?",
  })
  await prompt.fill("Run favorito")
  await page.getByRole("button", { exact: true, name: "Enviar" }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible({ timeout: 20_000 })
  const draft = page.getByTestId("assistant-draft").first()
  await expect(draft).toBeVisible()
  await draft.getByRole("button", { exact: true, name: "Aplicar" }).click()
  await expect(
    draft.getByRole("link", { exact: true, name: "Abrir registro" }),
  ).toBeVisible()
  await gotoHydrated(page, "/activity")
  await page
    .getByRole("link", { exact: true, name: "Ver execução" })
    .first()
    .click()
  await expect(page).toHaveURL(/\/assistant\/runs\/[0-9a-f-]+$/)
}

test("DJA-513: páginas novas podem ser favoritada, navegadas e desmarcadas", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)

  // /intakes/new is a page favorite (targetId intakes/new), before a record exists.
  await page.getByTestId("sidebar-team-intakes").click()
  await expect(page).toHaveURL(/\/intakes\?team=/)
  await page
    .getByRole("link", { exact: true, name: "Novo intake" })
    .first()
    .click()
  await expect(page).toHaveURL(/\/intakes\/new\?team=/)
  const newIntakeToggle = page.getByTestId("favorite-toggle")
  await expect(newIntakeToggle).toHaveAttribute("aria-pressed", "false")
  await newIntakeToggle.click()
  await expect(newIntakeToggle).toHaveAttribute("aria-pressed", "true")
  const newIntakeChip = page
    .getByTestId("favorites-bar")
    .getByRole("link", { exact: true, name: "Novo intake" })
  await expect(newIntakeChip).toBeVisible()
  await expect(newIntakeChip).toHaveAttribute("href", /\/intakes\/new$/)
  await gotoHydrated(page, "/issues")
  await page
    .getByTestId("favorites-bar")
    .getByRole("link", { exact: true, name: "Novo intake" })
    .click()
  await expect(page).toHaveURL(/\/intakes\/new\?team=/)
  await expect(page.getByTestId("favorite-toggle")).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  await removeCurrentFavorite(page)
  await expect(
    page
      .getByTestId("favorites-bar")
      .getByRole("link", { exact: true, name: "Novo intake" }),
  ).toHaveCount(0)

  const intakeTitle = await createIntake(page, `Intake favorito ${Date.now()}`)
  await favoriteCurrentRecord(page, intakeTitle, /\/intakes\/[0-9a-f-]+\?team=/)

  const initiativeName = await createInitiative(
    page,
    `Iniciativa favorita ${Date.now()}`,
  )
  await favoriteCurrentRecord(
    page,
    initiativeName,
    /\/initiatives\/[0-9a-f-]+$/,
  )

  await createCycle(page)
  const cycleName = "Ciclo 1"
  await favoriteCurrentRecord(page, cycleName, /\/cycles\/[0-9a-f-]+\?team=/)

  await createAssistantRun(page)
  await favoriteCurrentRecord(
    page,
    "Run favorito",
    /\/assistant\/runs\/[0-9a-f-]+$/,
  )

  await expect(chips(page)).toHaveCount(0)
})
