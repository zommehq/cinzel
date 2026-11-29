import { expect, type Page, test } from "@playwright/test"

test.use({ locale: "pt-BR" })

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUp(page: Page, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { exact: true, name: "Nome" }).fill("Autora")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill("Cinzel#2026!")
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const code = (
    await page.locator("[data-dev-verification-code]").textContent()
  )?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(email)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

for (const kind of ["issue", "project", "initiative"] as const) {
  test(`${kind}: stale draft survives conflict, reload and intentional overwrite`, async ({
    browser,
    page,
  }) => {
    test.setTimeout(120_000)
    const email = `stale-${kind}-${crypto.randomUUID()}@example.com`
    let secondContext:
      | Awaited<ReturnType<typeof browser.newContext>>
      | undefined
    try {
      await signUp(page, email)
      if (kind === "issue") {
        await page.getByRole("button", { name: "Nova issue" }).click()
        const composer = page.getByRole("dialog", { name: "Nova issue" })
        await composer.getByRole("textbox", { name: "Título" }).fill(email)
        await composer.locator("#issue-description").fill("Descrição inicial")
        await composer
          .getByRole("button", { exact: true, name: "Criar" })
          .click()
        await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
      } else if (kind === "project") {
        await gotoHydrated(page, "/projects")
        await page.locator("#new-project-button").click()
        await page
          .getByRole("textbox", { exact: true, name: "Nome" })
          .fill(email)
        await page
          .locator("#create-project-description")
          .fill("Descrição inicial")
        await page
          .locator("form")
          .getByRole("button", { name: "Novo projeto" })
          .click()
        await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
      } else {
        await gotoHydrated(page, "/initiatives")
        await page.getByTestId("initiative-create").click()
        await page.getByTestId("initiative-name").fill(email)
        await page.getByTestId("initiative-create-submit").click()
        await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
      }
      const path = page.url()
      const saveName =
        kind === "issue" ? "Salvar descrição" : "Salvar alterações"
      const description = (target: Page) =>
        target.getByTestId(`${kind}-description`)
      const editor = (target: Page) =>
        description(target).locator("[contenteditable=true]")
      const save = (target: Page) =>
        target.getByRole("button", { exact: true, name: saveName })
      const refreshThroughNameSave = async (target: Page, suffix: string) => {
        const name =
          kind === "issue"
            ? target.locator("#issue-detail-title")
            : kind === "project"
              ? target.locator("#project-name")
              : target.getByRole("textbox", { name: "Nome da iniciativa" })
        await name.fill(`${kind} ${suffix}`)
        await name.blur()
      }

      secondContext = await browser.newContext({
        locale: "pt-BR",
        storageState: await page.context().storageState(),
      })
      const second = await secondContext.newPage()
      await gotoHydrated(second, path)
      await expect(editor(second)).toBeVisible()

      await editor(page).fill("Versão salva por A")
      await save(page).click()
      await expect(save(page)).toBeHidden()

      await editor(second).fill("Rascunho preservado de B")
      await save(second).click()
      const reload = second.getByRole("button", {
        exact: true,
        name: "Recarregar a versão atual",
      })
      await expect(reload).toBeVisible()
      await expect(description(second)).toContainText(
        "Rascunho preservado de B",
      )
      await gotoHydrated(page, path)
      await expect(description(page)).toContainText("Versão salva por A")
      await reload.click()
      await expect(description(second)).toContainText("Versão salva por A")
      await expect(save(second)).toBeHidden()

      // Start a draft before the next remote save. The second conflict must
      // preserve both its text and its original base until explicitly replaced.
      await editor(second).fill("Versão final de B")
      await editor(page).fill("Outra versão salva por A")
      await save(page).click()
      await expect(save(page)).toBeHidden()
      await refreshThroughNameSave(second, "dirty refresh")
      await expect(
        second
          .getByRole("alert")
          .filter({ hasText: "A descrição mudou enquanto você editava" }),
      ).toBeVisible()
      await expect(description(second)).toContainText("Versão final de B")
      await save(second).click()
      const overwrite = second.getByRole("button", {
        exact: true,
        name: "Salvar mesmo assim",
      })
      await expect(overwrite).toBeVisible()
      await expect(description(second)).toContainText("Versão final de B")
      await overwrite.click()
      await expect(overwrite).toBeHidden()
      await expect(save(second)).toBeHidden()
      await gotoHydrated(page, path)
      await expect(description(page)).toContainText("Versão final de B")

      // A clean editor follows a newer loader and uses its new base hash.
      await editor(page).fill("Atualização remota com editor limpo")
      await save(page).click()
      await expect(save(page)).toBeHidden()
      await refreshThroughNameSave(second, "clean refresh")
      await expect(description(second)).toContainText(
        "Atualização remota com editor limpo",
      )
      await expect(save(second)).toBeHidden()
      await editor(second).fill("Salvo com a base recarregada")
      await save(second).click()
      await expect(save(second)).toBeHidden()
      await gotoHydrated(page, path)
      await expect(description(page)).toContainText(
        "Salvo com a base recarregada",
      )
      if (kind === "issue") {
        const nextTitle = `Outro registro ${crypto.randomUUID()}`
        await page.getByRole("button", { name: "Nova issue" }).click()
        const composer = page.getByRole("dialog", { name: "Nova issue" })
        await composer.getByRole("textbox", { name: "Título" }).fill(nextTitle)
        await composer
          .locator("#issue-description")
          .fill("Descrição do destino")
        await composer
          .getByRole("button", { exact: true, name: "Criar" })
          .click()
        await expect(page.locator("#issue-detail-title")).toHaveValue(nextTitle)
        await editor(second).fill("Rascunho que pertence ao primeiro registro")
        await second.keyboard.press("ControlOrMeta+k")
        const menu = second.getByRole("dialog", {
          name: "Buscar ou executar um comando…",
        })
        await menu.getByRole("combobox").fill(nextTitle)
        await menu.getByRole("option", { name: new RegExp(nextTitle) }).click()
        await expect(second.locator("#issue-detail-title")).toHaveValue(
          nextTitle,
        )
        await expect(description(second)).toContainText("Descrição do destino")
        await expect(description(second)).not.toContainText(
          "Rascunho que pertence ao primeiro registro",
        )
        await expect(save(second)).toBeHidden()
      }
    } finally {
      await secondContext?.close()
      await page.goto("about:blank")
      // The suite database keeps its append-only activity history; only
      // browser contexts created by this test are disposed here.
    }
  })
}
