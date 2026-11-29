import { expect, type Page, test } from "@playwright/test"
import { signOutFromUserMenu } from "./helpers/user-menu"

const password = "Cinzel#2026!"
const newPassword = "Cinzel#2027!"

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `redefinicao-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function developmentCode(page: Page, selector: string) {
  const content = await page.locator(selector).textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development password reset code not found")
  return code
}

async function enterCode(page: Page, code: string) {
  const input = page.getByRole("textbox", { name: "Código de verificação" })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await input.fill(code)
    if ((await input.inputValue()) === code) return
    // A route settling under us replaced the input mid-entry; retry whole.
  }
  throw new Error("Activation code did not stick")
}

/**
 * Fill that survives the Link-nav transition: the URL flips before the new
 * route finishes mounting, so a fill can land on a node that is replaced
 * milliseconds later (the value is silently lost and the required input
 * then blocks submit with no error). Retry until the value sticks.
 */
async function fillSettled(page: Page, name: string, value: string) {
  const box = page.getByRole("textbox", { name })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await box.fill(value)
    try {
      await expect(box).toHaveValue(value, { timeout: 5000 })
      return
    } catch {
      // The route was still settling; the locator re-resolves and we retry.
    }
  }
  await expect(box).toHaveValue(value)
}

/**
 * Forgot submit that survives a late route settle: if the e-mail was wiped
 * after the fill (the required input then blocks submit with no error and
 * no request), refill and click again instead of failing.
 */
async function submitForgot(page: Page, email: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await fillSettled(page, "E-mail", email)
    await page.getByRole("button", { name: "Enviar código" }).click()
    try {
      await expect(page).toHaveURL("/reset-password", { timeout: 8000 })
      return
    } catch {
      await expect(page).toHaveURL("/forgot-password", { timeout: 5000 })
    }
  }
  await expect(page).toHaveURL("/reset-password")
}

test("esqueci a senha redefine pelo código e entra com a nova senha", async ({
  page,
}) => {
  const email = uniqueEmail()

  // Cadastro local + ativação (AUTH_SIGNUP abre em ENV=local).
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  // The e-mail travels in sessionStorage, never in the URL.
  await expect(page).toHaveURL(/\/verify-email$/)
  const activation = await developmentCode(page, "[data-dev-verification-code]")
  await enterCode(page, activation)
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)

  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Reset Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  await signOutFromUserMenu(page)
  await expect(page).toHaveURL(/\/sign-in$/)
  // The sign-out is a full reload: wait for hydration before the Link
  // click so the next route starts from a settled document.
  await page.locator("html[data-hydrated]").waitFor()

  // O sign-in oferece a recuperação e esconde o cadastro só em modo convite;
  // no e2e local o cadastro continua visível.
  await expect(
    page.getByRole("link", { name: "Esqueci minha senha" }),
  ).toBeVisible()
  await expect(page.getByText("Novo por aqui?")).toBeVisible()

  await page.getByRole("link", { name: "Esqueci minha senha" }).click()
  await expect(page).toHaveURL("/forgot-password")
  await submitForgot(page, email)
  // O e-mail viaja em sessionStorage, nunca na URL.

  // O reenviar passa pelo mesmo caminho throttleado e responde igual.
  await page.getByRole("button", { name: "Reenviar código" }).click()
  await expect(page.getByText("Código reenviado.")).toBeVisible()

  const reset = await developmentCode(page, "[data-dev-password-reset-code]")
  await enterCode(page, reset)
  await page.getByRole("textbox", { name: "Nova senha" }).fill(newPassword)
  await page.getByRole("button", { name: "Definir nova senha" }).click()
  // O flag é neutro (`reset`); a codificação exata é do roteador.
  await expect(page).toHaveURL(/\/sign-in\?reset=/)
  await expect(
    page.getByText("Senha redefinida. Entre com a nova senha."),
  ).toBeVisible()

  // A senha antiga não entra mais (segue no sign-in); a nova entra. O
  // sign-in chega por navegação de cliente, então os preenchimentos também
  // são assentados.
  await fillSettled(page, "E-mail", email)
  await fillSettled(page, "Senha", password)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/sign-in/)

  await page.getByRole("textbox", { name: "Senha" }).fill(newPassword)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()
})

test("pedido para e-mail desconhecido responde igual e não enumera", async ({
  page,
}) => {
  await gotoHydrated(page, "/forgot-password")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`fantasma-${Date.now()}@example.com`)
  await page.getByRole("button", { name: "Enviar código" }).click()
  // Mesma resposta, mesmo destino: nada distingue conta existente.
  await expect(page).toHaveURL("/reset-password")
  await expect(page.getByText("Se esse e-mail tiver conta")).toBeVisible()
})

test("pouso direto no reset sem e-mail salvo pede o e-mail", async ({
  page,
}) => {
  await gotoHydrated(page, "/reset-password")
  await page
    .getByRole("textbox", { name: "E-mail" })
    .fill(`direto-${Date.now()}@example.com`)
  await page.getByRole("button", { name: "Enviar código" }).click()
  await expect(page).toHaveURL("/reset-password")
  await expect(page.getByText("Se esse e-mail tiver conta")).toBeVisible()
})
