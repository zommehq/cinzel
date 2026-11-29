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

test("@ no comentário: escolher um membro, gravar o Markdown e notificar só o mencionado", async ({
  browser,
  page,
}) => {
  // Ana owns the workspace and creates the issue; Carla is a member who
  // does not follow it (not creator, assignee or commenter).
  const carlaEmail = uniqueEmail("carla")
  await activateAccount(page, "Ana", uniqueEmail("ana"))
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Menções")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await inviteMember(page, carlaEmail)
  const carlaContext = await browser.newContext({ locale: "pt-BR" })
  const carla = await carlaContext.newPage()
  try {
    await activateAccount(carla, "Carla Dias", carlaEmail)
    await expect(carla).toHaveURL(/\/issues$/)

    await gotoHydrated(page, "/issues")
    await page.getByRole("button", { name: "Nova issue" }).click()
    await page.getByRole("textbox", { name: "Título" }).fill("Revisar menções")
    await page.getByRole("button", { exact: true, name: "Criar" }).click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
    const issueUrl = page.url()
    await gotoHydrated(page, issueUrl)

    // Typing `@car` opens the member list filtered by name; the keyboard
    // picks the member and the editor shows the chip.
    const composer = page.locator("#issue-detail-comment")
    await expect(
      page.locator('[data-slot="rich-editor"] [data-ready]').last(),
    ).toBeVisible()
    await composer.click()
    await page.keyboard.type("Oi @car")
    const list = page.locator('[data-slot="rich-editor-mention"]')
    await expect(list).toBeVisible()
    await expect(list).toHaveAttribute("aria-label", "Membros")
    const options = list.getByRole("option")
    await expect(options).toHaveText(["Carla Dias"])
    await page.keyboard.press("Enter")
    await expect(list).toHaveCount(0)
    const editorChip = composer.locator('[data-slot="mention"]')
    await expect(editorChip).toHaveText("@Carla Dias")
    const carlaId = await editorChip.getAttribute("data-user-id")
    expect(carlaId).toBeTruthy()
    await page.keyboard.type("pode revisar?")

    // The Markdown sent and stored is `[@Name](mention:<userId>)`.
    const [request] = await Promise.all([
      page.waitForRequest(
        (candidate) =>
          candidate.method() === "POST" &&
          candidate.url().includes("/_serverFn/") &&
          (candidate.postData() ?? "").includes("mention:"),
      ),
      page.getByRole("button", { name: "Comentar" }).click(),
    ])
    expect(request.postData()).toContain(
      `Oi [@Carla Dias](mention:${carlaId}) pode revisar?`,
    )

    // The thread shows the chip with the member's name, not a link, also
    // after a reload (parsed back from the stored Markdown).
    await gotoHydrated(page, issueUrl)
    const commentChip = page
      .locator('[data-testid^="comment-row-"] [data-slot="mention"]')
      .first()
    await expect(commentChip).toHaveText("@Carla Dias")
    await expect(commentChip).toHaveAttribute("data-user-id", carlaId ?? "")
    await expect(
      page.locator('[data-testid^="comment-row-"] a[href^="mention:"]'),
    ).toHaveCount(0)
    // The mention is not a separate line of the Activity tab.
    await page.getByTestId("issue-tab-activity").click()
    await expect(page.getByText("mencionou um membro")).toHaveCount(0)

    // Carla gets the mention in her inbox although she does not follow the
    // card; the comment's author gets nothing.
    await gotoHydrated(carla, "/inbox")
    const row = carla.getByTestId("notification-row").first()
    await expect(carla.getByTestId("notification-row")).toHaveCount(1)
    await expect(row).toContainText("Ana mencionou você em PLA-1")
    await row.getByRole("link").click()
    const detail = carla.getByTestId("inbox-issue")
    await expect(
      detail.getByTestId("inbox-comment").locator('[data-slot="mention"]'),
    ).toHaveText("@Carla Dias")

    await gotoHydrated(page, "/inbox")
    await expect(page.getByTestId("notification-row")).toHaveCount(0)
  } finally {
    await carlaContext.close()
  }
})
