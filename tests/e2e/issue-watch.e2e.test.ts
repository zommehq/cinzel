import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `${prefix}-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function developmentCode(page: Page) {
  const content = await page
    .locator("[data-dev-verification-code]")
    .textContent()
  const code = content?.match(/\d{6}/)?.[0]
  if (!code) throw new Error("Development verification code not found")
  return code
}

async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
  await expect(page).toHaveURL(/\/verify-email$/)
  const code = await developmentCode(page)
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
  await page.getByRole("button", { name: "Ativar conta" }).click()
}

async function inviteMember(page: Page, email: string) {
  await gotoHydrated(page, "/settings/members")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(email)
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
}

/** Sets the priority and waits for its event in the trail (the write landed). */
async function setPriority(page: Page, name: string, events: number) {
  await page.getByTestId("picker-priority").click()
  await page.getByRole("option", { name }).click()
  await expect(page.getByTestId("picker-priority")).toHaveText(name)
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou a prioridade")).toHaveCount(events)
}

test("acompanhar pelo botão traz as mudanças de outro membro; silenciar corta", async ({
  browser,
  page,
}) => {
  // Ana owns the workspace and creates the issue; Bruno is a member who
  // does not follow it until he clicks the watch button.
  const brunoEmail = uniqueEmail("bruno")
  await activateAccount(page, "Ana", uniqueEmail("ana"))
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Watch")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await inviteMember(page, brunoEmail)
  const brunoContext = await browser.newContext({ locale: "pt-BR" })
  const bruno = await brunoContext.newPage()
  try {
    await activateAccount(bruno, "Bruno Lima", brunoEmail)
    await expect(bruno).toHaveURL(/\/issues$/)

    await gotoHydrated(page, "/issues")
    await page.getByRole("button", { name: "Nova issue" }).click()
    await page.getByRole("textbox", { name: "Título" }).fill("Card observado")
    await page.getByRole("button", { exact: true, name: "Criar" }).click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
    const issueUrl = page.url()
    const issuePath = new URL(issueUrl).pathname

    // Ana created it: she follows it implicitly.
    await gotoHydrated(page, issuePath)
    await expect(page.getByTestId("issue-watch-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(page.getByTestId("issue-watchers")).toHaveText("1")

    // Bruno does not follow it yet; one click follows it.
    await gotoHydrated(bruno, issuePath)
    const toggle = bruno.getByTestId("issue-watch-toggle")
    await expect(toggle).toHaveAttribute("data-state", "none")
    await expect(toggle).toHaveAccessibleName("Acompanhar")
    await toggle.click()
    await expect(toggle).toHaveAttribute("data-state", "watching")
    await expect(toggle).toHaveAttribute("aria-pressed", "true")
    await expect(toggle).toHaveAccessibleName("Deixar de acompanhar")
    await expect(bruno.getByTestId("issue-watchers")).toHaveText("2")
    await bruno.getByTestId("issue-watchers").click()
    await expect(bruno.getByTestId("issue-watchers-list")).toHaveText(
      /Ana.*Bruno Lima/,
    )
    await bruno.keyboard.press("Escape")

    // Ana changes the priority: it reaches Bruno's inbox.
    await gotoHydrated(page, issuePath)
    await setPriority(page, "Alta", 1)
    await gotoHydrated(bruno, "/inbox")
    const rows = bruno.getByTestId("notification-row")
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).toContainText("Ana alterou a prioridade de")

    // Bruno silences it; the next change does not reach him.
    await gotoHydrated(bruno, issuePath)
    await expect(toggle).toHaveAttribute("data-state", "watching")
    await toggle.click()
    await expect(toggle).toHaveAttribute("data-state", "ignoring")
    await expect(toggle).toHaveAttribute("aria-pressed", "false")
    await expect(bruno.getByTestId("issue-watchers")).toHaveText("1")

    await gotoHydrated(page, issuePath)
    await setPriority(page, "Baixa", 2)
    await gotoHydrated(bruno, "/inbox")
    await expect(bruno.getByTestId("notification-row")).toHaveCount(1)
  } finally {
    await brunoContext.close()
  }
})
