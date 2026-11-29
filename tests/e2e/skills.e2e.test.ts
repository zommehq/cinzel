import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `skills-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora Skills")
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail())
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
    .fill("Workspace Skills E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

test("versiona skills de workspace, registra feedback e ignora skills inativas", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)

  const skillName = `Revisão de risco ${Date.now()}`
  await gotoHydrated(page, "/settings/skills")
  await page.getByRole("button", { name: "Criar skill" }).click()
  const dialog = page.getByRole("dialog", { name: "Nova skill" })
  await dialog.getByRole("button", { name: "Escopo" }).click()
  await page.getByRole("option", { name: "Workspace", exact: true }).click()
  await dialog.getByRole("textbox", { name: "Nome" }).fill(skillName)
  await dialog
    .getByRole("textbox", { name: "Descrição" })
    .fill("Revisar milestones e riscos do projeto")
  await dialog
    .getByRole("textbox", { name: "Corpo em Markdown" })
    .fill("# Instrução v1\n\nUse a diretriz inicial.")
  await dialog.getByRole("button", { name: "Criar skill" }).click()
  await expect(dialog).not.toBeVisible()
  await page.getByRole("link", { name: skillName, exact: true }).click()
  await expect(page).toHaveURL(/\/issues\?settings=skills&skill=[0-9a-f-]+$/)
  const skillPath = page.url()
  const detail = page.getByTestId("skill-detail")
  await detail
    .getByRole("textbox", { name: "Corpo em Markdown" })
    .fill("# Instrução v2\n\nUse a diretriz revisada e confirme evidências.")
  await detail
    .getByRole("textbox", { name: "Nota da versão" })
    .fill("Refina a revisão")
  // Saving metadata reloads the skill but must keep the unpublished draft.
  await detail
    .getByRole("textbox", { exact: true, name: "Descrição" })
    .fill("Revisar milestones, riscos e dependências")
  await detail.getByRole("button", { exact: true, name: "Salvar" }).click()
  await expect(
    detail.getByRole("status").filter({ hasText: "Detalhes atualizados." }),
  ).toBeVisible()
  await expect(
    detail.getByRole("textbox", { name: "Corpo em Markdown" }),
  ).toHaveValue(
    "# Instrução v2\n\nUse a diretriz revisada e confirme evidências.",
  )
  await expect(
    detail.getByRole("textbox", { name: "Nota da versão" }),
  ).toHaveValue("Refina a revisão")
  await expect(
    detail.getByRole("heading", { level: 1, name: "Instrução v1" }),
  ).toBeVisible()
  await detail.getByRole("button", { name: "Publicar v2" }).click()
  await expect(
    detail.locator("[data-slot=collapsible-trigger]").filter({ hasText: "v1" }),
  ).toBeVisible()
  const versionTwo = detail
    .locator("[data-slot=collapsible-trigger]")
    .filter({ hasText: "v2" })
  await expect(versionTwo).toBeVisible()
  await versionTwo.click()
  await expect(
    detail
      .getByTestId("skill-version-diff")
      .getByText("+Use a diretriz revisada e confirme evidências.", {
        exact: true,
      }),
  ).toBeVisible()

  const firstPrompt = `Revise os riscos do projeto com a skill ${skillName}.`
  await gotoHydrated(page, "/assistant")
  await page
    .getByRole("textbox", { name: "O que você precisa?" })
    .fill(firstPrompt)
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  const firstRun = page
    .getByTestId("assistant-runs")
    .getByRole("link")
    .filter({ hasText: firstPrompt })
  await expect(firstRun).toBeVisible()
  await firstRun.click()
  await expect(page).toHaveURL(/\/assistant\/runs\/[0-9a-f-]+$/)
  await expect(
    page.getByRole("link", { name: `${skillName} · v2` }),
  ).toBeVisible()
  await page
    .getByRole("textbox", { name: "Nota opcional" })
    .fill("A revisão ficou útil.")
  await page.getByRole("button", { exact: true, name: "Ajudou" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Feedback salvo: Ajudou." }),
  ).toBeVisible()
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(
    page.getByRole("textbox", { name: "Nota opcional" }),
  ).toHaveValue("A revisão ficou útil.")
  await expect(
    page.getByRole("status").filter({ hasText: "Feedback salvo: Ajudou." }),
  ).toContainText("· A revisão ficou útil.")

  await gotoHydrated(page, skillPath)
  await page.getByRole("button", { name: "Desativar" }).click()
  await expect(
    page.getByRole("button", { exact: true, name: "Ativar" }),
  ).toBeVisible()
  const secondPrompt = `Nova solicitação ${Date.now()}`
  await gotoHydrated(page, "/assistant")
  await page
    .getByRole("textbox", { name: "O que você precisa?" })
    .fill(secondPrompt)
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  await page
    .getByTestId("assistant-runs")
    .getByRole("link")
    .filter({ hasText: secondPrompt })
    .click()
  await expect(
    page.getByRole("link", { name: `${skillName} · v2` }),
  ).toHaveCount(0)
})
