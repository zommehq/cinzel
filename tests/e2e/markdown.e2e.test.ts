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

async function activateAccount(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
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
}

test("a descrição salva renderiza markdown e deixa HTML cru como texto", async ({
  page,
}) => {
  await activateAccount(page, "Autora", uniqueEmail("md"))
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill("Acme MD")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill("Markdown")
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)

  // The description is a Tiptap editor: seed it through its HTML paste
  // entry point (the editor equivalent of typing the old markdown source),
  // then save and assert the rendered Markdown.
  const preview = page.getByTestId("issue-description")
  const editor = preview.locator("[contenteditable=true]")
  await editor.waitFor({ state: "visible", timeout: 15_000 })
  await editor.click()
  await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>(
      "#issue-detail-description",
    )
    if (!host) return
    const data = new DataTransfer()
    data.setData(
      "text/html",
      "<h1>Título</h1><ul><li>um</li></ul>" +
        "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>" +
        '<p><a href="https://example.com/docs">docs</a></p>',
    )
    data.setData("text/plain", "Título\num\n<script>alert(1)</script>\ndocs")
    host.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    )
  })
  await expect(preview.getByRole("heading", { name: "Título" })).toBeVisible()
  await expect(preview.getByRole("listitem")).toHaveText("um")
  await expect(preview.locator("script")).toHaveCount(0)
  await expect(preview).toContainText("<script>alert(1)</script>")
  const docs = preview.getByRole("link", { name: "docs" })
  await expect(docs).toHaveAttribute("href", "https://example.com/docs")
  await expect(docs).toHaveAttribute("rel", "noopener noreferrer")
  await expect(docs).toHaveAttribute("target", "_blank")

  await page.getByRole("button", { name: "Salvar descrição" }).click()
  await expect(
    page.getByRole("button", { name: "Salvar descrição" }),
  ).toHaveCount(0)
  await expect(preview.getByRole("heading", { name: "Título" })).toBeVisible()

  await gotoHydrated(page, page.url())
  const saved = page.getByTestId("issue-description")
  await expect(saved.getByRole("heading", { name: "Título" })).toBeVisible()
  await expect(saved.getByRole("listitem")).toHaveText("um")
  await expect(saved.locator("script")).toHaveCount(0)
  await expect(saved).toContainText("<script>alert(1)</script>")
  const savedDocs = saved.getByRole("link", { name: "docs" })
  await expect(savedDocs).toHaveAttribute("rel", "noopener noreferrer")
  await expect(savedDocs).toHaveAttribute("target", "_blank")
})
