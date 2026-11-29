import { expect, type Locator, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-contexts-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora IA")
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
    .fill("Workspace IA E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  return { id: new URL(page.url()).pathname.split("/").at(-1) ?? "", title }
}

function contextChips(scope: Locator) {
  return scope.getByTestId("assistant-context-chip")
}

async function chooseContext(scope: Locator, title: string) {
  const prompt = scope.getByTestId("assistant-prompt")
  await prompt.fill(`@${title}`)
  const popup = scope.getByTestId("assistant-context-popup")
  await expect(popup).toBeVisible()
  const option = popup.getByRole("option").filter({ hasText: title }).first()
  await expect(option).toBeVisible()
  await option.click()
  await expect(prompt).toHaveValue("")
  await expect(contextChips(scope).filter({ hasText: title })).toBeVisible()
}

for (const selection of ["single", "multiple", "empty"] as const) {
  test(`DJA-458 review: reabrir conserva contexts ${selection} e outra página começa nova conversa`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000)
    await signUpWithWorkspace(page)
    const a = await createIssue(page, `Origem A ${Date.now()}`)
    const b = await createIssue(page, `Escolhido B ${Date.now()}`)
    const c =
      selection === "multiple"
        ? await createIssue(page, `Escolhido C ${Date.now()}`)
        : null
    await gotoHydrated(page, `/issues/${a.id}`)
    const trigger = page.getByTestId("issue-ask-ai")
    await trigger.click()
    const panel = page.getByRole("dialog", { name: "Assistente de IA" })
    const chips = contextChips(panel)
    await expect(chips).toContainText(a.title)
    await chips.getByRole("button").click()
    if (selection !== "empty") await chooseContext(panel, b.title)
    if (c) await chooseContext(panel, c.title)
    const expected =
      selection === "empty"
        ? []
        : [
            { id: b.id, type: "issue" },
            ...(c ? [{ id: c.id, type: "issue" }] : []),
          ]
    const posted: unknown[] = []
    await page.route("**/ai/chat", async (route) => {
      posted.push(route.request().postDataJSON()?.forwardedProps?.contexts)
      const response = await route.fetch()
      await route.fulfill({ response })
    })
    try {
      await panel
        .getByTestId("assistant-prompt")
        .fill("Resuma a escolha efetivamente enviada")
      await panel.getByTestId("assistant-send").click()
      await expect.poll(() => posted[0]).toEqual(expected)
      await expect(
        panel.getByText("Rascunho pronto para revisão.", { exact: true }),
      ).toBeVisible()
      await trigger.click()
      await expect(panel).toHaveCount(0)
      await trigger.click()
      await expect(panel.getByTestId("assistant-prompt")).toBeVisible()
      // Assert both the restored selection and its observable next POST.
      await expect(chips).toHaveCount(expected.length)
      if (selection !== "empty")
        await expect(chips.first()).toContainText(b.title)
      if (c) await expect(chips.nth(1)).toContainText(c.title)
      await panel
        .getByTestId("assistant-prompt")
        .fill("Repita a escolha restaurada")
      await panel.getByTestId("assistant-send").click()
      await expect.poll(() => posted[1]).toEqual(expected)
      await expect(
        panel.getByText("Rascunho pronto para revisão.", { exact: true }),
      ).toBeVisible()
      await page.screenshot({
        path: testInfo.outputPath(`restored-${selection}.png`),
      })
      await trigger.click()
      await expect(panel).toHaveCount(0)
      // B is another origin even when it was the first selected record.
      await page
        .getByRole("link", { name: "Todas as issues", exact: true })
        .click()
      await page.getByRole("link", { name: b.title, exact: true }).click()
      await trigger.click()
      await expect(panel.getByTestId("assistant-empty-state")).toBeVisible()
      await expect(chips).toHaveCount(1)
      await expect(chips).toContainText(b.title)
      await panel
        .getByTestId("assistant-prompt")
        .fill("Nova conversa da página B")
      await panel.getByTestId("assistant-send").click()
      await expect.poll(() => posted[2]).toEqual([{ id: b.id, type: "issue" }])
      await expect(
        panel.getByText("Rascunho pronto para revisão.", { exact: true }),
      ).toBeVisible()
    } finally {
      await page.unrouteAll({ behavior: "wait" })
    }
  })
}
