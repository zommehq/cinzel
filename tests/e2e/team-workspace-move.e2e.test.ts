import { expect, type Page, test } from "@playwright/test"
import { closeSettings, settingsDialog } from "./helpers/user-menu"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

/**
 * Signs up and creates the origin workspace; returns its slug. The slug in
 * the URL path is authoritative for the workspace, so every later step can
 * navigate by `/<slug>/…` without cookie or switcher races.
 */
async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`tmove-${suffix}@example.com`)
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
  // Onboarding first visits legacy /issues, then canonicalizes it. Capture
  // the slug only after the workspace shell and its canonical URL agree.
  await expect(page).toHaveURL(/\/[^/]+\/issues$/)
  await expect(page.getByTestId("workspace-switcher").first()).toContainText(
    "Acme Mover Workspace",
  )
  return new URL(page.url()).pathname.split("/")[1] ?? ""
}

/** Creates a team through the settings modal and closes it. */
async function createTeam(page: Page, name: string, key: string) {
  await gotoHydrated(page, "/issues?settings=teams")
  await page.getByRole("textbox", { name: "Nome do time" }).fill(name)
  await page.getByRole("textbox", { name: "Chave do time" }).fill(key)
  await page.getByRole("button", { name: "Criar time" }).click()
  await expect(page.getByRole("status")).toHaveText("Time criado.")
  await closeSettings(page)
}

/**
 * Creates an issue for the named team through the composer and returns the
 * issue id; the composer lands on the new issue's detail.
 */
async function createIssueForTeam(page: Page, title: string, team: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByTestId("composer-team").click()
  await page.getByRole("option", { name: team, exact: true }).click()
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return new URL(page.url()).pathname.split("/").pop() ?? ""
}

/**
 * Creates a second workspace through the settings modal (the shell.e2e
 * pattern): it becomes the active workspace right away.
 */
async function createWorkspace(page: Page, name: string) {
  await gotoHydrated(page, "/issues?settings=workspace")
  const settings = settingsDialog(page)
  await settings.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await settings.getByRole("button", { name: "Criar workspace" }).click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  await closeSettings(page)
}

test("o owner move um time inteiro para outro workspace pelo diálogo", async ({
  page,
}) => {
  // One team, one issue, in the origin workspace.
  const originSlug = await signUpWithWorkspace(page)
  await createTeam(page, "Mover", "MOV")
  const issueId = await createIssueForTeam(
    page,
    "Mover entre workspaces",
    "MOV · Mover",
  )

  // The second workspace is the destination; creating it lands the app in
  // it, so the move happens back on the origin, by its slug.
  await createWorkspace(page, "Mover Destino")
  await gotoHydrated(page, `/${originSlug}/issues?settings=teams`)

  // The team row offers the move.
  const settings = settingsDialog(page)
  await settings.getByTestId("team-move-MOV").click()

  // The dialog opens with the only destination preselected and the real
  // preview: the team's single issue moves along.
  const dialog = page.getByRole("dialog", {
    name: "Mover time para outro workspace",
  })
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId("team-move-destination")).toContainText(
    "Mover Destino",
  )
  // The preview shows the team's single issue moving along.
  await expect(dialog.locator("dt").filter({ hasText: "Issues" })).toBeVisible()
  await expect(dialog.locator("dd").first()).toHaveText("1")

  // The confirm stays locked until the key is typed; case is ignored.
  const confirm = dialog.getByRole("button", { name: "Mover time" })
  await expect(confirm).toBeDisabled()
  await dialog
    .getByRole("textbox", { name: "Digite MOV para confirmar" })
    .fill("mov")
  await expect(confirm).toBeEnabled()
  await confirm.click()

  // The dialog closes and the app lands on the destination's issues, where
  // the moved issue appears with its key kept.
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(/\/mover-destino(-\d+)?\/issues$/)
  await expect(
    page
      .locator('[data-slot="issue-row"]', {
        has: page.getByText("MOV-1", { exact: true }),
      })
      .getByText("Mover entre workspaces"),
  ).toBeVisible()

  // The old link, with the origin's slug, follows the issue to the
  // destination (the phase-A redirect).
  await gotoHydrated(page, `/${originSlug}/issues/${issueId}`)
  await expect(page).toHaveURL(
    new RegExp(`/mover-destino(-\\d+)?/issues/${issueId}$`),
  )
  await expect(page.getByText("Mover entre workspaces")).toBeVisible()

  // On the origin the moved team is gone; the default team keeps its row.
  await gotoHydrated(page, `/${originSlug}/issues?settings=teams`)
  const origin = settingsDialog(page)
  await expect(origin.getByTestId("team-move-MOV")).toHaveCount(0)
  await expect(origin.getByTestId("team-move-PLA")).toBeVisible()
})
