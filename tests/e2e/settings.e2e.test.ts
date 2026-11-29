import { expect, type Page, test } from "@playwright/test"
import { chooseOption } from "./helpers/select"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
} from "./helpers/user-menu"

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
    .fill(`piloto-${suffix}@example.com`)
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

test("settings abre como modal sobre a página: nav à esquerda, select em 390", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  // The old deep link redirects to the app with the modal open.
  await gotoHydrated(page, "/settings/profile")
  await expect(page).toHaveURL(/\/issues\?settings=profile$/)

  // The document is the normal app (sidebar included); the modal is
  // portaled on the client, so SSR never renders it.
  const documentHtml = await (
    await page.request.get("/settings/profile")
  ).text()
  expect(documentHtml).toContain('data-slot="sidebar"')
  expect(documentHtml).not.toContain('data-testid="settings-dialog"')

  await page.setViewportSize({ height: 800, width: 1280 })
  const dialog = settingsDialog(page)
  await expect(dialog).toBeVisible()
  await expect(
    dialog.getByRole("heading", { name: "Configurações" }),
  ).toBeVisible()
  // The page behind stays rendered under the overlay.
  await expect(page.locator('[data-slot="sidebar"]').first()).toBeAttached()
  const nav = dialog.getByTestId("settings-nav")
  await expect(nav).toBeVisible()
  await expect(nav.getByRole("link", { name: "Perfil" })).toHaveAttribute(
    "aria-current",
    "page",
  )
  await expect(nav.getByRole("link", { name: "Notificações" })).toHaveAttribute(
    "href",
    /^\/[^/]+\/issues\?settings=notifications$/,
  )
  await expect
    .poll(async () => Math.round((await nav.boundingBox())?.width ?? 0))
    .toBe(220)
  // max-w-4xl (896px) and 80vh (640px of 800), once the open animation and
  // the viewport resize have settled.
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox()
      return [Math.round(box?.width ?? 0), Math.round(box?.height ?? 0)]
    })
    .toEqual([896, 640])

  await page.setViewportSize({ height: 844, width: 390 })
  await expect(nav).toBeHidden()
  const section = dialog.getByRole("combobox", { name: "Seção" })
  await expect(section).toBeVisible()
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox()
      return [Math.round(box?.width ?? 0), Math.round(box?.height ?? 0)]
    })
    .toEqual([390, 844])
  const select = await section.boundingBox()
  const name = await dialog.locator("#account-name").boundingBox()
  expect(select).not.toBeNull()
  expect(name).not.toBeNull()
  expect(name?.y ?? 0).toBeGreaterThan(
    (select?.y ?? 0) + (select?.height ?? 0) - 1,
  )
  await expect
    .poll(async () =>
      dialog
        .getByTestId("settings-content")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    )
    .toBe(true)
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true)
  await chooseOption(section, "Notificações")
  await expect(page).toHaveURL(/\/issues\?settings=notifications$/)
  await expect(
    dialog.getByText("Quais eventos entram na sua caixa de entrada."),
  ).toBeVisible()

  await page.setViewportSize({ height: 800, width: 1280 })
  await closeSettings(page)
  await expect(page).toHaveURL(/\/issues$/)
  await expect(page.locator('[data-slot="sidebar"]').first()).toBeVisible()
})

test("nome vazio da conta mostra alerta ao sair e ao salvar", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/profile")

  const form = page.locator("form").filter({
    has: page.locator("#account-name"),
  })
  const name = form.locator("#account-name")
  const alert = form.getByRole("alert")

  const saveName = form.getByRole("button", { name: "Salvar nome" })
  await name.fill("")
  await expect(alert).toHaveText("Nome é obrigatório")
  await expect(saveName).toBeDisabled()

  await name.blur()
  await expect(alert).toHaveText("Nome é obrigatório")
  await expect(name).toHaveValue("")
  await expect(page.getByText("Nome atualizado.")).toHaveCount(0)

  await name.fill("   ")
  await expect(alert).toHaveText("Nome é obrigatório")
  await expect(saveName).toBeDisabled()

  await name.fill("Piloto Renomeado")
  await expect(alert).toHaveCount(0)
  await expect(saveName).toBeEnabled()
  await saveName.click()
  await expect(page.getByText("Nome atualizado.")).toBeVisible()
  await expect(alert).toHaveCount(0)
})

test("notificações lista os cinco eventos e o toggle persiste após reload", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")

  const dialog = settingsDialog(page)
  const nav = dialog.getByTestId("settings-nav")
  const item = nav.getByRole("link", { name: "Notificações" })
  await expect(item).toBeVisible()
  await expect(item).toHaveAttribute("aria-current", "page")
  await expect(
    dialog.getByText("Quais eventos entram na sua caixa de entrada."),
  ).toBeVisible()

  const names = [
    "Atribuição",
    "Comentários",
    "Mudança de status",
    "Updates de projeto",
    "Updates de iniciativa",
  ] as const
  for (const name of names) {
    await expect(page.getByRole("switch", { name })).toBeChecked()
  }

  const comments = page.getByRole("switch", { name: "Comentários" })
  await comments.click()
  await expect(comments).not.toBeChecked()
  await expect(dialog.getByRole("status")).toHaveText(
    "Comentários: desativado.",
  )

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(
    page.getByRole("switch", { name: "Comentários" }),
  ).not.toBeChecked()
  await expect(page.getByRole("switch", { name: "Atribuição" })).toBeChecked()

  await page.setViewportSize({ height: 844, width: 390 })
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    )
    .toBe(true)
})

/** Matches the `/_serverFn/<id>` call of one server function by its name. */
function isServerFnCall(name: string) {
  return (url: URL) => {
    if (!url.pathname.startsWith("/_serverFn/")) return false
    const id = url.pathname.split("/")[2] ?? ""
    const decoded = Buffer.from(
      id.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    )
    return decoded.toString("utf8").includes(name)
  }
}

test("o modal abre sobre a rota de origem e fechar volta a ela", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/inbox")
  await expect(page).toHaveURL(/\/inbox\/?$/)

  await openSettingsFromUserMenu(page)
  await expect(page).toHaveURL(/\/inbox\/?\?settings=profile$/)
  await closeSettings(page)
  await expect(page).toHaveURL(/\/inbox\/?$/)
  await expect(page.locator('[data-slot="sidebar"]').first()).toBeVisible()

  // Back closes the modal too: opening it pushed one history entry.
  await openSettingsFromUserMenu(page)
  await page.goBack()
  await expect(settingsDialog(page)).toHaveCount(0)
  await expect(page).toHaveURL(/\/inbox\/?$/)

  // Closing pops the entry that opening pushed, also after switching
  // sections: the next Back leaves the page instead of landing on a copy
  // of it.
  await openSettingsFromUserMenu(page)
  await settingsDialog(page)
    .getByTestId("settings-nav")
    .getByRole("link", { name: "Notificações" })
    .click()
  await expect(page).toHaveURL(/\/inbox\/?\?settings=notifications$/)
  await closeSettings(page)
  await expect(page).toHaveURL(/\/inbox\/?$/)

  // Forward onto the closed entry reopens the modal on the same history
  // entry; closing it again still works.
  await page.goForward()
  await expect(page).toHaveURL(/\/inbox\/?\?settings=notifications$/)
  await expect(settingsDialog(page)).toBeVisible()
  await closeSettings(page)
  await expect(page).toHaveURL(/\/inbox\/?$/)

  await page.goBack()
  await expect(page).toHaveURL(/\/issues\/?$/)
})

test("o modal preserva a query da lista", async ({ page }) => {
  await signUpWithWorkspace(page)
  await page.getByRole("link", { name: "PLA · Platform" }).click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)
  const team = new URL(page.url()).searchParams.get("team")
  if (!team) throw new Error("team query missing")
  const origin = `/issues?team=${team}`

  await openSettingsFromUserMenu(page)
  // Switching sections keeps the page's own query.
  const nav = settingsDialog(page).getByTestId("settings-nav")
  await expect(nav.getByRole("link", { name: "Notificações" })).toHaveAttribute(
    "href",
    new RegExp(`^/[^/]+${origin.replace("?", "\\?")}&settings=notifications$`),
  )
  await closeSettings(page)
  await expect
    .poll(async () => {
      const url = new URL(page.url())
      return `${url.pathname}${url.search}`
    })
    // Back in the app, the address bar carries the workspace slug first.
    .toMatch(new RegExp(`^/[^/]+${origin.replace("?", "\\?")}$`))
})

test("falha no toggle reverte ao valor confirmado", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")
  const comments = page.getByRole("switch", { name: "Comentários" })
  await expect(comments).toBeChecked()

  let releaseFirst: () => void = () => {}
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  await page.route(
    isServerFnCall("setNotificationPreferenceFn"),
    async (route) => {
      calls += 1
      if (calls === 1) await firstHeld
      await route.abort()
    },
  )

  await comments.click()
  await expect(comments).not.toBeChecked()
  await comments.click()
  releaseFirst()
  await expect(comments).toBeChecked()
  await expect(settingsDialog(page).getByRole("status")).toHaveText(
    "Algo deu errado",
  )
})

test("dois cliques rápidos no toggle ficam no valor do último", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/notifications")
  const comments = page.getByRole("switch", { name: "Comentários" })
  await expect(comments).toBeChecked()
  await comments.click()
  await comments.click()
  await expect(comments).toBeChecked()
  await expect(settingsDialog(page).getByRole("status")).toHaveText(
    "Comentários: ativado.",
  )
})
