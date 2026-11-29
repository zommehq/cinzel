import { expect, type Locator, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

function uniqueEmail(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `${prefix}-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function submitSignUp(page: Page, name: string, email: string) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.getByRole("textbox", { name: "E-mail" }).fill(email)
  await page.getByRole("textbox", { name: "Senha" }).fill(password)
  await page.getByRole("button", { name: "Criar conta" }).click()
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
  await page.getByRole("textbox", { name: "Código de verificação" }).fill(code)
}

/** Sign-up and activation; where the user lands depends on pending invites. */
async function activateAccount(page: Page, name: string, email: string) {
  await submitSignUp(page, name, email)
  await enterCode(page, await developmentCode(page))
  await page.getByRole("button", { name: "Ativar conta" }).click()
}

async function createWorkspace(page: Page, name: string) {
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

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

function membersPanel(page: Page) {
  return page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
}

function memberRow(panel: Locator, email: string) {
  return panel.getByTestId("member-row").filter({ hasText: email })
}

test("convida por e-mail, o convidado entra no workspace, muda de papel e é removido", async ({
  browser,
  page,
}) => {
  const ownerEmail = uniqueEmail("dona")
  const inviteeEmail = uniqueEmail("convidada")
  // The invite is stored lower-cased; the owner types it mixed-case to prove
  // the match is case-free on the way in.
  const typedEmail = inviteeEmail.toUpperCase()

  await activateAccount(page, "Dona", ownerEmail)
  await createWorkspace(page, "Acme Membros")

  await gotoHydrated(page, "/settings/members")
  const panel = membersPanel(page)
  await expect(panel.getByText("Nenhum convite pendente.")).toBeVisible()
  const ownRow = memberRow(panel, ownerEmail)
  await expect(ownRow).toContainText("Você")
  await expect(ownRow).toContainText("Entrou em")
  // The sole owner cannot be demoted or removed, even by herself: the role is
  // a static badge that explains why, not a control.
  await expect(
    ownRow.getByRole("button", { name: "Alterar papel" }),
  ).toHaveCount(0)
  await expect(ownRow.getByText("Owner", { exact: true })).toHaveAttribute(
    "title",
    "O workspace precisa manter ao menos um owner",
  )
  await expect(ownRow.getByRole("button", { name: "Remover" })).toHaveCount(0)

  // Invite as admin.
  const inviteButton = panel.getByRole("button", { name: "Convidar" })
  await expect(inviteButton).toBeDisabled()
  await panel.getByRole("textbox", { name: "E-mail" }).fill(typedEmail)
  await panel.getByRole("button", { exact: true, name: "Papel" }).click()
  // The picker's list is portaled to <body>, outside the panel.
  await page.getByRole("option", { exact: true, name: "Admin" }).click()
  await inviteButton.click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
  const inviteRow = panel.getByTestId("invite-row")
  await expect(inviteRow).toHaveCount(1)
  await expect(inviteRow).toContainText(inviteeEmail)
  await expect(inviteRow).toContainText("Admin")
  await expect(inviteRow).toContainText("Convidado por Dona")
  await expect(inviteRow).toContainText("Expira em")

  // A second pending invite for the same address is refused with a domain key.
  await panel.getByRole("textbox", { name: "E-mail" }).fill(inviteeEmail)
  await inviteButton.click()
  await expect(panel.getByRole("alert")).toHaveText(
    "Já existe um convite pendente para este e-mail",
  )
  await expect(inviteRow).toHaveCount(1)

  // The invitee signs up with that e-mail and, once verified, lands straight
  // in the workspace with the invited role: no onboarding.
  const inviteeContext = await browser.newContext({ locale: "pt-BR" })
  const inviteePage = await inviteeContext.newPage()
  await activateAccount(inviteePage, "Convidada", inviteeEmail)
  await expect(inviteePage).toHaveURL(/\/issues$/)
  await gotoHydrated(inviteePage, "/settings/members")
  const inviteePanel = membersPanel(inviteePage)
  await expect(inviteePanel.getByTestId("member-row")).toHaveCount(2)
  // As admin she sees the invite form but cannot touch the owner.
  await expect(
    inviteePanel.getByRole("button", { name: "Convidar" }),
  ).toBeVisible()
  const ownerRowSeenByAdmin = memberRow(inviteePanel, ownerEmail)
  await expect(ownerRowSeenByAdmin).toContainText("Owner")
  await expect(
    ownerRowSeenByAdmin.getByRole("button", { name: "Alterar papel" }),
  ).toHaveCount(0)
  await expect(
    ownerRowSeenByAdmin.getByRole("button", { name: "Remover" }),
  ).toHaveCount(0)
  // Her own picker never offers "Owner": only an owner promotes to owner.
  const selfRow = memberRow(inviteePanel, inviteeEmail)
  const selfRole = selfRow.getByRole("button", {
    name: "Alterar papel de Convidada",
  })
  await expect(selfRole).toContainText("Admin")
  await selfRole.click()
  await expect(inviteePage.getByRole("option")).toHaveText(["Admin", "Membro"])
  await inviteePage.keyboard.press("Escape")

  // Back on the owner side the invite is consumed and the member is listed.
  await gotoHydrated(page, "/settings/members")
  await expect(panel.getByTestId("invite-row")).toHaveCount(0)
  await expect(panel.getByText("Nenhum convite pendente.")).toBeVisible()
  const inviteeRow = memberRow(panel, inviteeEmail)
  await expect(inviteeRow).toContainText("Convidada")
  const roleButton = inviteeRow.getByRole("button", {
    name: "Alterar papel de Convidada",
  })
  await expect(roleButton).toContainText("Admin")

  // A refused change surfaces the error and puts the picker back on the role
  // the row still holds.
  const isRoleChange = isServerFnCall("updateMemberRoleFn")
  // A refusal the Start client rejects with: a failed answer that is not
  // JSON is thrown with its text as the message (a JSON answer would be
  // handed back as the call's value).
  await page.route(isRoleChange, (route) =>
    route.fulfill({
      body: "errors.common.unknown",
      contentType: "text/plain",
      status: 500,
    }),
  )
  await roleButton.click()
  await page.getByRole("option", { exact: true, name: "Membro" }).click()
  await expect(panel.getByRole("alert")).toHaveText("Algo deu errado")
  await expect(roleButton).toContainText("Admin")
  await page.unroute(isRoleChange)

  // The owner demotes her to member.
  await roleButton.click()
  await page.getByRole("option", { exact: true, name: "Membro" }).click()
  await expect(panel.getByRole("status")).toHaveText("Papel atualizado.")
  await expect(roleButton).toContainText("Membro")

  // As member she only reads the list: no form, no pending section, no actions.
  await gotoHydrated(inviteePage, "/settings/members")
  await expect(inviteePanel.getByTestId("member-row")).toHaveCount(2)
  await expect(
    inviteePanel.getByRole("button", { name: "Convidar" }),
  ).toHaveCount(0)
  await expect(
    inviteePanel.getByRole("button", { name: "Alterar papel" }),
  ).toHaveCount(0)
  await expect(
    inviteePanel.getByRole("button", { name: "Remover" }),
  ).toHaveCount(0)
  await expect(inviteePanel.getByText("Convites pendentes")).toHaveCount(0)
  await expect(memberRow(inviteePanel, inviteeEmail)).toContainText("Membro")

  // The owner removes her; the next load sends her to create a workspace.
  await inviteeRow.getByRole("button", { name: "Remover" }).click()
  await expect(panel.getByRole("status")).toHaveText("Membro removido.")
  await expect(panel.getByTestId("member-row")).toHaveCount(1)

  await inviteePage.goto("/issues")
  await expect(inviteePage).toHaveURL(/\/onboarding$/)
  await inviteeContext.close()
})

test("revoga um convite pendente e o e-mail não entra mais no workspace", async ({
  browser,
  page,
}) => {
  const inviteeEmail = uniqueEmail("revogada")
  await activateAccount(page, "Dona", uniqueEmail("dona"))
  await createWorkspace(page, "Acme Revogação")

  await gotoHydrated(page, "/settings/members")
  const panel = membersPanel(page)
  await panel.getByRole("textbox", { name: "E-mail" }).fill(inviteeEmail)
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
  await expect(panel.getByTestId("invite-row")).toContainText("Membro")

  await panel.getByRole("button", { name: "Revogar convite" }).click()
  await expect(panel.getByRole("status")).toHaveText("Convite revogado.")
  await expect(panel.getByTestId("invite-row")).toHaveCount(0)

  const inviteeContext = await browser.newContext({ locale: "pt-BR" })
  const inviteePage = await inviteeContext.newPage()
  await activateAccount(inviteePage, "Revogada", inviteeEmail)
  await expect(inviteePage).toHaveURL(/\/onboarding$/)
  await inviteeContext.close()
})
