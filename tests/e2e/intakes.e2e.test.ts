import { expect, type Page, test } from "@playwright/test"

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
    .fill(`intake-${suffix}@example.com`)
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

test("captura um intake, vê a fila do time e abre o detalhe", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  await page.getByTestId("sidebar-team-intakes").click()
  await expect(page).toHaveURL(/\/intakes\?team=/)
  await expect(
    page.getByRole("link", { name: "Inbox" }).first(),
  ).toHaveAttribute("href", /^\/[^/]+\/inbox$/)
  await expect(page.getByText("Nenhum intake ainda")).toBeVisible()

  await page.getByRole("link", { name: "Novo intake" }).first().click()
  await expect(page).toHaveURL(/\/intakes\/new\?team=/)
  await page.getByRole("textbox", { name: "Título" }).fill("Pedido do piloto")
  await page
    .getByRole("textbox", { name: "Contexto" })
    .fill("Contexto capturado na fila.")
  await page
    .getByRole("textbox", { name: "Resultado esperado" })
    .fill("A demanda fica visível para o time.")
  await page.getByTestId("intake-submit").click()

  await expect(page).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Pedido do piloto",
  )
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")
  await expect(page.getByTestId("intake-origin")).toHaveText("Pessoa")
  await expect(page.getByTestId("intake-author")).toContainText("Piloto")
  await expect(page.getByText("Contexto capturado na fila.")).toBeVisible()
  await expect(
    page.getByText("A demanda fica visível para o time."),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "Promover" })).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Pedir esclarecimento" }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Pausar", exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText("Não há outro intake neste time para usar como referência."),
  ).toBeVisible()
  await expect(page.getByTestId("intake-duplicate")).toHaveCount(0)
  await expect(page.getByText("Nenhuma pergunta ainda.")).toBeVisible()

  await page
    .getByRole("textbox", { name: "Pergunta" })
    .fill("Qual resultado o piloto confirma?")
  await page.getByRole("button", { name: "Pedir esclarecimento" }).click()
  await expect(page.getByTestId("intake-status")).toHaveText(
    "Precisa de informação",
  )
  await expect(page.getByRole("button", { name: "Promover" })).toHaveCount(0)
  await expect(page.getByTestId("intake-clarification")).toContainText(
    "Qual resultado o piloto confirma?",
  )
  await page
    .getByRole("textbox", { name: "Resposta" })
    .fill("O time confirma o resultado na fila.")
  await page.getByRole("button", { name: "Registrar resposta" }).click()
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")
  await expect(page.getByTestId("intake-clarification")).toContainText(
    "O time confirma o resultado na fila.",
  )
  await expect(
    page.getByRole("button", { name: "Pedir esclarecimento" }),
  ).toBeVisible()

  const snoozeDate = `${new Date().getFullYear() + 1}-06-15`
  await page.getByTestId("intake-snooze-date").click()
  const dateField = page.getByRole("textbox", { name: "Data da pausa" })
  await expect(dateField).toBeVisible()
  await dateField.fill(snoozeDate)
  await page.getByRole("button", { name: "Aplicar", exact: true }).click()
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")
  await expect(page.getByTestId("intake-triage-error")).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Pausar", exact: true }),
  ).toBeEnabled()
  await page.getByRole("button", { name: "Pausar", exact: true }).click()
  await expect(page.getByTestId("intake-status")).toHaveText("Pausado")
  await expect(page.getByTestId("intake-snooze")).toContainText("Pausado até")
  await expect(page.getByRole("button", { name: "Promover" })).toHaveCount(0)
  await page.getByRole("button", { name: "Retomar" }).click()
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")
  await expect(
    page.getByRole("button", { name: "Pausar", exact: true }),
  ).toBeVisible()

  await page.getByRole("link", { name: "Voltar à fila" }).click()
  await expect(page).toHaveURL(/\/intakes\?team=/)
  await expect(page.getByTestId("intake-queue-open")).toContainText(
    "Pedido do piloto",
  )
  await expect(page.getByTestId("intake-queue-open")).toContainText("Aberto")
  await expect(page.getByTestId("intake-queue-attention")).toHaveCount(0)
  await expect(page.getByTestId("intake-queue-rest")).toHaveCount(0)

  await page.getByRole("link", { name: "Pedido do piloto" }).click()
  await expect(page).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
  await page
    .getByRole("textbox", { name: "Motivo" })
    .fill("Fora do escopo do piloto.")
  await page.getByRole("button", { name: "Recusar" }).click()
  await expect(page.getByTestId("intake-status")).toHaveText("Recusado")
  await expect(page.getByTestId("intake-decline-reason")).toContainText(
    "Fora do escopo do piloto.",
  )
  await expect(page.getByRole("button", { name: "Recusar" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Promover" })).toHaveCount(0)

  await page.getByRole("link", { name: "Voltar à fila" }).click()
  await expect(page).toHaveURL(/\/intakes\?team=/)
  await expect(page.getByTestId("intake-queue-rest")).toContainText(
    "Pedido do piloto",
  )
  await expect(page.getByTestId("intake-queue-rest")).toContainText("Recusado")
  await expect(page.getByTestId("intake-queue-open")).toHaveCount(0)

  await page.getByRole("link", { name: "Novo intake" }).first().click()
  await expect(page).toHaveURL(/\/intakes\/new\?team=/)
  await page.getByRole("textbox", { name: "Título" }).fill("Pedido relacionado")
  await page
    .getByRole("textbox", { name: "Contexto" })
    .fill("Segunda demanda do mesmo time.")
  await page
    .getByRole("textbox", { name: "Resultado esperado" })
    .fill("Serve de referência para o duplicado.")
  await page.getByTestId("intake-submit").click()
  await expect(page).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Pedido relacionado",
  )
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")
  await page.getByTestId("intake-duplicate-picker").click()
  await page
    .getByRole("option", { name: "Pedido do piloto · Recusado" })
    .click()
  await page.getByTestId("intake-duplicate").click()
  await expect(page.getByTestId("intake-status")).toHaveText("Duplicado")
  await expect(page.getByTestId("intake-duplicate-of")).toContainText(
    "Pedido do piloto",
  )
  await expect(page.getByRole("button", { name: "Recusar" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Promover" })).toHaveCount(0)
})

test("promove um intake aberto para uma issue e abre o destino", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  await page.getByTestId("sidebar-team-intakes").click()
  await page.getByRole("link", { name: "Novo intake" }).first().click()
  await expect(page).toHaveURL(/\/intakes\/new\?team=/)
  await page
    .getByRole("textbox", { name: "Título" })
    .fill("Pedido para promover")
  await page
    .getByRole("textbox", { name: "Contexto" })
    .fill("Contexto da promoção.")
  await page
    .getByRole("textbox", { name: "Resultado esperado" })
    .fill("Vira uma issue.")
  await page.getByTestId("intake-submit").click()
  await expect(page).toHaveURL(/\/intakes\/[0-9a-f-]+\?team=/)
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")

  await page.getByTestId("intake-promotion-destination").click()
  await page.getByRole("option", { name: "Issue", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Título" })
    .fill("Issue promovida do piloto")
  await expect(page.getByTestId("intake-promote")).toBeEnabled()
  await page.getByTestId("intake-promote").click()

  await expect(page.getByTestId("intake-status")).toHaveText("Promovido")
  await expect(page.getByTestId("intake-promotion-target")).toHaveText("Issue")
  await expect(page.getByRole("button", { name: "Promover" })).toHaveCount(0)
  await expect(page.getByTestId("intake-promotion-link")).toHaveAttribute(
    "href",
    /\/issues\/[0-9a-f-]+/,
  )

  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByTestId("intake-status")).toHaveText("Promovido")
  await expect(page.getByTestId("intake-promotion-target")).toHaveText("Issue")
  await expect(page.getByTestId("intake-promotion-link")).toHaveAttribute(
    "href",
    /\/issues\/[0-9a-f-]+/,
  )
  await page.getByTestId("intake-promotion-link").click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+/)
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Issue promovida do piloto")
})

test("trocar de intake na mesma rota reinicia a proposta de promoção", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await page.getByTestId("sidebar-team-intakes").click()
  await page.getByRole("link", { name: "Novo intake" }).first().click()
  await page.getByRole("textbox", { name: "Título" }).fill("Pedido canônico")
  await page.getByTestId("intake-submit").click()
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")

  await page.getByRole("link", { name: "Voltar à fila" }).click()
  await page.getByRole("link", { name: "Novo intake" }).first().click()
  await page.getByRole("textbox", { name: "Título" }).fill("Pedido duplicado")
  await page.getByTestId("intake-submit").click()
  await expect(page.getByTestId("intake-status")).toHaveText("Aberto")
  await page.getByTestId("intake-duplicate-picker").click()
  await page.getByRole("option", { name: "Pedido canônico · Aberto" }).click()
  await page.getByTestId("intake-duplicate").click()
  await expect(page.getByTestId("intake-status")).toHaveText("Duplicado")

  await page.getByTestId("intake-duplicate-of").getByRole("link").click()
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "Pedido canônico",
  )
  await page.getByTestId("intake-promotion-destination").click()
  await page.getByRole("option", { name: "Issue", exact: true }).click()
  await expect(page.getByRole("textbox", { name: "Título" })).toHaveValue(
    "Pedido canônico",
  )
  await expect(page.getByTestId("intake-promotion-link")).toHaveCount(0)
})
