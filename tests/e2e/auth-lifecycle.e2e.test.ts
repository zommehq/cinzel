import { expect, type Page, test } from "@playwright/test"
import { signOutFromUserMenu } from "./helpers/user-menu"

const password = "Cinzel#2026!"

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `ativacao-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function submitSignUp(page: Page, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Piloto")
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  // The e-mail travels in sessionStorage, never in the URL.
  await expect(page).toHaveURL(/\/verify-email$/)
}

async function developmentCode(page: Page) {
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  return code
}

async function enterCode(page: Page, code: string) {
  const input = page.getByRole("textbox", { name: "Código de verificação" })
  // input-otp keeps its own caret: filling over a full code replaces only
  // the last slot, so clear first, as a user would before typing a new one.
  await input.fill("")
  await input.fill(code)
  await expect(input).toHaveValue(code)
}

async function activateAccount(page: Page, email: string) {
  await submitSignUp(page, email)
  await enterCode(page, await developmentCode(page))
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
}

test("mostra a força da senha durante o cadastro", async ({ page }) => {
  await gotoHydrated(page, "/sign-up")
  const passwordInput = page.getByRole("textbox", { name: "Senha" })

  await passwordInput.fill("abcdefgh")
  await expect(page.getByText("Fraca", { exact: true })).toBeVisible()

  await passwordInput.fill(password)
  await expect(page.getByText("Forte", { exact: true })).toBeVisible()
})

test("exige o código de seis dígitos para ativar o cadastro", async ({
  page,
}) => {
  const email = uniqueEmail()
  await submitSignUp(page, email)

  await expect(
    page.getByRole("heading", { name: "Ative sua conta" }),
  ).toBeVisible()
  await expect(page.getByText(email, { exact: false })).toBeVisible()
  await expect(
    page.getByRole("textbox", { name: "Código de verificação" }),
  ).toBeVisible()

  await enterCode(page, "000000")
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page.getByRole("alert")).toHaveText(
    "Código inválido ou expirado",
  )

  await page.getByRole("button", { name: "Reenviar código" }).click()
  await expect(page.getByText("Código reenviado.")).toBeVisible()

  await enterCode(page, await developmentCode(page))
  await page.getByRole("button", { name: "Ativar conta" }).click()
  await expect(page).toHaveURL(/\/onboarding$/)
})

test("usuário ativado entra novamente com e-mail e senha", async ({ page }) => {
  const email = uniqueEmail()
  await activateAccount(page, email)

  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Login Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  await signOutFromUserMenu(page)
  await expect(page).toHaveURL(/\/sign-in$/)

  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Continuar" }).click()

  await expect(page).toHaveURL(/\/issues$/)
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()
})
