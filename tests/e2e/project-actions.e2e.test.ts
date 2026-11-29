import { mkdir, writeFile } from "node:fs/promises"
import { type Browser, expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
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

async function signUpWithWorkspace(page: Page) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await activateAccount(page, "Piloto", `projacoes-${suffix}@example.com`)
  await expect(page).toHaveURL(/\/onboarding$/)
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Acme Project Actions")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createProject(page: Page, name: string) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  // The URL changes before the detail loader settles: a full load of the
  // detail URL keeps the header menu and the list rows from racing the
  // list-to-detail swap (a pending swap unmounts an open row menu).
  await gotoHydrated(page, page.url())
}

/** Creates an issue through the header composer and lands on its detail. */
async function createIssue(page: Page, title: string) {
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** Links an existing issue to the project from the detail's Issues tab. */
async function linkIssueToProject(
  page: Page,
  projectUrl: string,
  issueTitle: string,
) {
  // The composer left us on the issue's detail: back to the project first.
  await gotoHydrated(page, projectUrl)
  await page.getByTestId("project-tab-issues").click()
  await page.locator("#link-issue-select").click()
  await page.getByRole("option", { name: issueTitle }).click()
}

/**
 * Archives the current detail page's project through the header menu; the
 * archived banner doubles as the sync point for the re-fetched data. Trash
 * needs the project archived first, so every trash flow starts here.
 */
async function archiveFromDetail(page: Page) {
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-archive").click()
  await expect(page.getByTestId("project-archived-banner")).toBeVisible()
}

/**
 * The owner invites a second human and the invitee signs up in a fresh
 * context of the same browser (the members spec's flow, verbatim): the
 * invite is consumed on verification and the member lands in the workspace.
 */
async function inviteMember(
  browser: Browser,
  ownerPage: Page,
  name: string,
  email: string,
) {
  await gotoHydrated(ownerPage, "/settings/members")
  await ownerPage.getByRole("textbox", { name: "E-mail" }).fill(email)
  await ownerPage.getByRole("button", { exact: true, name: "Papel" }).click()
  await ownerPage.getByRole("option", { exact: true, name: "Membro" }).click()
  await ownerPage.getByRole("button", { name: "Convidar" }).click()

  const inviteeContext = await browser.newContext({ locale: "pt-BR" })
  const inviteePage = await inviteeContext.newPage()
  await activateAccount(inviteePage, name, email)
  await expect(inviteePage).toHaveURL(/\/issues$/)
  return inviteePage
}

function projectRow(page: Page, name: string) {
  return page.locator("[data-project-row]").filter({ hasText: name })
}

test("menu: owner vê os três itens; membro vê só Renomear", async ({
  browser,
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Papéis")
  const member = await inviteMember(
    browser,
    page,
    "Membro",
    `${Date.now()}-membro@exemplo.dev`,
  )

  // Owner: rename, archive and trash (with the separator before them).
  await gotoHydrated(page, "/projects")
  const ownerMenu = projectRow(page, "Projeto Papéis").getByTestId(
    "project-actions-menu",
  )
  await ownerMenu.click()
  await expect(page.getByTestId("project-action-rename")).toBeEnabled()
  await expect(page.getByTestId("project-action-archive")).toBeVisible()
  await expect(page.getByTestId("project-action-trash")).toBeVisible()

  // Member: the same trigger lists only rename.
  await gotoHydrated(member, "/projects")
  const memberMenu = projectRow(member, "Projeto Papéis").getByTestId(
    "project-actions-menu",
  )
  await memberMenu.click()
  await expect(member.getByTestId("project-action-rename")).toBeVisible()
  await expect(member.getByTestId("project-action-archive")).toHaveCount(0)
  await expect(member.getByTestId("project-action-trash")).toHaveCount(0)
})

test("renomear no detalhe e na linha, sem reload", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Nome Antigo")

  // Detail header: the dialog focuses the field pre-filled with the name.
  const renameFromDetail = page.getByTestId("project-actions-menu")
  await renameFromDetail.click()
  await page.getByTestId("project-action-rename").click()
  const detailPanel = page.getByTestId("project-rename-panel")
  await expect(detailPanel).toBeVisible()
  await expect(page.locator("#project-rename-name")).toHaveValue("Nome Antigo")
  await expect(page.locator("#project-rename-name")).toBeFocused()
  await page.locator("#project-rename-name").fill("Nome Novo")
  await detailPanel.getByRole("button", { name: "Salvar alterações" }).click()
  await expect(page.locator("#project-name")).toHaveValue("Nome Novo")
  await expect(page.getByRole("heading", { name: "Nome Novo" })).toBeVisible()

  // Row: the list shows the new name after the second rename.
  await gotoHydrated(page, "/projects")
  await expect(projectRow(page, "Nome Novo")).toBeVisible()
  const rowMenu = projectRow(page, "Nome Novo").getByTestId(
    "project-actions-menu",
  )
  await rowMenu.click()
  await page.getByTestId("project-action-rename").click()
  const rowPanel = page.getByTestId("project-rename-panel")
  await expect(page.locator("#project-rename-name")).toHaveValue("Nome Novo")
  await page.locator("#project-rename-name").fill("Nome Final")
  await rowPanel.getByRole("button", { name: "Salvar alterações" }).click()
  await expect(projectRow(page, "Nome Final")).toBeVisible()
  await expect(projectRow(page, "Nome Novo")).toHaveCount(0)
})

test("arquivar: sai da lista, do roadmap, da sidebar e do ⌘K; ?archived com selo; direto abre com aviso", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Arquivo")
  const detailUrl = page.url()

  // Positive control: the roadmap renders the project's name before
  // archiving, so the absence below is a change, not a blank page.
  await gotoHydrated(page, "/roadmap")
  await expect(page.getByText("Projeto Arquivo", { exact: true })).toBeVisible()

  // Archive from the detail header menu.
  await gotoHydrated(page, detailUrl)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-archive").click()
  await gotoHydrated(page, "/projects")
  await expect(projectRow(page, "Projeto Arquivo")).toHaveCount(0)
  const toggle = page.getByTestId("projects-archived-toggle")
  await expect(toggle).toHaveText("Mostrar arquivados (1)")

  // Roadmap: the project is gone from the same default read.
  await gotoHydrated(page, "/roadmap")
  await expect(page.getByText("Projeto Arquivo", { exact: true })).toHaveCount(
    0,
  )

  // Sidebar: no project-name row; its only project surface is the static
  // "Projetos" nav link, which stays put.
  await expect(
    page
      .locator('[data-slot="sidebar"]')
      .filter({ hasText: "Projeto Arquivo" }),
  ).toHaveCount(0)
  await expect(page.getByTestId("sidebar-team-projects")).toBeVisible()

  // ⌘K: searching the project's name settles with no project row (the menu
  // indexes issues and documents), so nothing of the project shows.
  await page.keyboard.press("ControlOrMeta+k")
  const menu = page.getByRole("dialog", {
    name: "Buscar ou executar um comando…",
  })
  await menu.getByRole("combobox").fill("Projeto Arquivo")
  await expect(menu.getByTestId("command-searching")).toHaveCount(0)
  await expect(
    menu.getByRole("option", { name: /Projeto Arquivo/ }),
  ).toHaveCount(0)
  await page.keyboard.press("Escape")

  await gotoHydrated(page, "/projects?archived=true")
  const row = projectRow(page, "Projeto Arquivo")
  await expect(row).toBeVisible()
  await expect(row.getByText("Arquivado", { exact: true })).toBeVisible()

  // The direct link still opens the project, with the archived banner and
  // the unarchive button.
  await gotoHydrated(page, detailUrl)
  await expect(page.getByTestId("project-archived-banner")).toBeVisible()
  await expect(page.getByTestId("project-unarchive")).toBeVisible()
  await page.getByTestId("project-unarchive").click()
  await expect(page.getByTestId("project-archived-banner")).toHaveCount(0)

  // Unarchiving brings everything back: the list and the roadmap render it
  // again, the sidebar link is still there, and the ⌘K search still finds
  // no project row (it never indexed projects).
  await gotoHydrated(page, "/projects")
  await expect(projectRow(page, "Projeto Arquivo")).toBeVisible()
  await gotoHydrated(page, "/roadmap")
  await expect(page.getByText("Projeto Arquivo", { exact: true })).toBeVisible()
  await expect(page.getByTestId("sidebar-team-projects")).toBeVisible()
  await expect(
    page
      .locator('[data-slot="sidebar"]')
      .filter({ hasText: "Projeto Arquivo" }),
  ).toHaveCount(0)
  await page.keyboard.press("ControlOrMeta+k")
  await menu.getByRole("combobox").fill("Projeto Arquivo")
  await expect(menu.getByTestId("command-searching")).toHaveCount(0)
  await expect(
    menu.getByRole("option", { name: /Projeto Arquivo/ }),
  ).toHaveCount(0)
  await page.keyboard.press("Escape")
})

test("lixeira bloqueada: sem arquivar, o item fica desabilitado com a explicação", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Bloqueio")

  await page.getByTestId("project-actions-menu").click()
  const trashItem = page.getByTestId("project-action-trash")
  await expect(trashItem).toBeDisabled()
  await expect(trashItem).toContainText(
    "Arquive o projeto antes de movê-lo para a lixeira.",
  )
  // The panel never opens from a disabled item.
  await expect(page.getByTestId("project-trash-panel")).toHaveCount(0)
})

test("lixeira: contagem real, foco em Cancelar, cancelar não muda, confirmar sai", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Lixeira")
  const detailUrl = page.url()
  await createIssue(page, "Issue Um")
  await createIssue(page, "Issue Dois")
  await linkIssueToProject(page, detailUrl, "Issue Um")
  await linkIssueToProject(page, detailUrl, "Issue Dois")

  // Trash needs the project archived first: the item is disabled until then.
  await archiveFromDetail(page)
  await page.getByTestId("project-actions-menu").click()
  await expect(page.getByTestId("project-action-trash")).toBeEnabled()
  await page.getByTestId("project-action-trash").click()
  const panel = page.getByTestId("project-trash-panel")
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('Mover "Projeto Lixeira" para a lixeira?')
  // The count is the live one re-read on open, not a list value.
  await expect(panel).toContainText(
    "As 2 issues deste projeto vão junto. Restaurar o projeto traz todas de volta.",
  )
  // Initial focus sits on Cancel.
  await expect(panel.getByRole("button", { name: "Cancelar" })).toBeFocused()

  // Cancel leaves everything in place.
  await panel.getByRole("button", { name: "Cancelar" }).click()
  await expect(panel).toHaveCount(0)
  await expect(page.locator("[data-project-detail]")).toBeVisible()

  // Confirm: the panel closes, the owner lands on the list, and the
  // project and its issues leave the default reads.
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(projectRow(page, "Projeto Lixeira")).toHaveCount(0)
  await gotoHydrated(page, "/issues")
  await expect(page.getByText("Issue Um", { exact: true })).toHaveCount(0)
  await expect(page.getByText("Issue Dois", { exact: true })).toHaveCount(0)

  // The project still resolves by its direct link, in the trash.
  await gotoHydrated(page, detailUrl)
  await expect(page.getByTestId("project-trash-banner")).toBeVisible()
})

test("conflito: issue criada com o alerta aberto, a confirmação relê a contagem", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Conflito")
  const detailUrl = page.url()
  await createIssue(page, "Issue Base")
  await linkIssueToProject(page, detailUrl, "Issue Base")

  // Open the confirm panel: it reads the live count (1) before showing it.
  await archiveFromDetail(page)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  const panel = page.getByTestId("project-trash-panel")
  await expect(panel).toBeVisible()
  await expect(panel).toContainText(
    "A issue deste projeto vai junto. Restaurar o projeto traz ela de volta.",
  )

  // A second tab (same session) creates and links a real issue while the
  // panel is open: a real write, not an intercepted response. The project's
  // own Issues tab links it (the issue-page picker only lists live projects,
  // and this one is archived for the trash to be offered).
  const otherPage = await page.context().newPage()
  await gotoHydrated(otherPage, "/issues")
  await createIssue(otherPage, "Issue Atraso")
  await linkIssueToProject(otherPage, detailUrl, "Issue Atraso")

  // The first confirm is refused: nothing is trashed, the panel stays open
  // with the re-read count and the error, and the second confirm passes.
  await page.getByTestId("project-trash-confirm").click()
  await expect(panel).toBeVisible()
  await expect(panel.getByRole("alert")).toContainText(
    "O número de issues mudou. Atualize o projeto e confirme novamente.",
  )
  await expect(panel).toContainText(
    "As 2 issues deste projeto vão junto. Restaurar o projeto traz todas de volta.",
  )
  // The project is still live under the open panel: same page, same row.
  await expect(page).toHaveURL(detailUrl)
  await expect(page.locator("[data-project-detail]")).toBeVisible()

  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(projectRow(page, "Projeto Conflito")).toHaveCount(0)
  await otherPage.close()
})

test("erro sem conflito: desarquivado com o alerta aberto, o confirm fecha com toast", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Reverso")
  const detailUrl = page.url()
  await createIssue(page, "Issue Reversa")
  await linkIssueToProject(page, detailUrl, "Issue Reversa")

  // Archive (trash needs it), then open the confirm panel: it reads the
  // live count (1) before showing it.
  await archiveFromDetail(page)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  const panel = page.getByTestId("project-trash-panel")
  await expect(panel).toBeVisible()
  await expect(panel).toContainText(
    "A issue deste projeto vai junto. Restaurar o projeto traz ela de volta.",
  )

  // A second tab (same session) unarchives the project: a real write, not
  // an intercepted response.
  const otherPage = await page.context().newPage()
  await gotoHydrated(otherPage, detailUrl)
  await expect(otherPage.getByTestId("project-archived-banner")).toBeVisible()
  await otherPage.getByTestId("project-unarchive").click()
  await expect(otherPage.getByTestId("project-archived-banner")).toHaveCount(0)

  // The confirm is refused with a non-conflict error: the panel closes
  // and the error shows in a toast; nothing goes to the trash.
  await page.getByTestId("project-trash-confirm").click()
  await expect(panel).toHaveCount(0)
  await expect(
    page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "Arquive o projeto antes de enviá-lo à lixeira." }),
  ).toBeVisible()

  // The project is live again (unarchived by the other tab): it is in the
  // default list and out of the trash.
  await gotoHydrated(page, "/projects")
  await expect(projectRow(page, "Projeto Reverso")).toBeVisible()
  await gotoHydrated(page, "/projects?deleted=true")
  await expect(projectRow(page, "Projeto Reverso")).toHaveCount(0)
  await otherPage.close()
})

test("restaurar: lixeira da lista e aviso da página; volta arquivado com as issues", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Volta")
  const detailUrl = page.url()
  await createIssue(page, "Issue Volta")
  const issueUrl = page.url()
  await linkIssueToProject(page, detailUrl, "Issue Volta")

  // Trash from the detail page: archive first (the item is disabled
  // otherwise), then confirm.
  await archiveFromDetail(page)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)

  // Restore from the trash view (list row button).
  await gotoHydrated(page, "/projects?deleted=true")
  await expect(page.getByTestId("projects-trash-tab")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  const row = projectRow(page, "Projeto Volta")
  await expect(row).toBeVisible()
  await row.getByRole("button", { name: "Restaurar" }).click()
  await expect(row).toHaveCount(0)
  await gotoHydrated(page, "/projects")
  await expect(projectRow(page, "Projeto Volta")).toHaveCount(0)
  // It came back archived: the direct link opens with the archived banner.
  await gotoHydrated(page, detailUrl)
  await expect(page.getByTestId("project-archived-banner")).toBeVisible()

  // The linked issue is back with the project.
  await page.getByTestId("project-tab-issues").click()
  await expect(page.getByText("Issue Volta", { exact: true })).toBeVisible()

  // An issue that is already in the trash stays there: restoring the
  // project does not bring it back.
  await gotoHydrated(page, issueUrl)
  await page.getByTestId("issue-trash-start").click()
  await page.getByTestId("issue-trash-confirm").click()
  await expect(page).toHaveURL(/\/issues$/)

  // Trash again and restore from the page banner: the banner gives way to
  // the archived one and the edit controls stay usable again.
  await gotoHydrated(page, detailUrl)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)
  await gotoHydrated(page, detailUrl)
  await expect(page.getByTestId("project-trash-banner")).toBeVisible()
  await expect(page.locator("#project-name")).toBeDisabled()
  await page.getByTestId("project-restore").click()
  await expect(page.getByTestId("project-trash-banner")).toHaveCount(0)
  await expect(page.getByTestId("project-archived-banner")).toBeVisible()
  await expect(page.locator("#project-name")).toBeEnabled()

  // The issue trashed before the project's restore is still in the trash.
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
})

test("issue de projeto na lixeira: rótulo mascarado no picker e crumb, recusa e nome de volta", async ({
  page,
}, testInfo) => {
  // This full trash/restore flow also captures four visual states. Its
  // hydration waits exhausted the CI test budget at the final project tab;
  // keep the individual assertions bounded while allowing the whole journey.
  test.slow()
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Erro")
  const detailUrl = page.url()
  await createIssue(page, "Issue Órfã")
  const issueUrl = page.url()
  await linkIssueToProject(page, detailUrl, "Issue Órfã")

  // Live control: the picker shows the project's real name before the
  // trash, so the masked label below is a change, not a blank value.
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("picker-project")).toContainText("Projeto Erro")

  // Archive first: trash is only offered for archived projects.
  await gotoHydrated(page, detailUrl)
  await archiveFromDetail(page)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)

  // The issue detail still resolves: the masked project reads as the
  // trash label on both surfaces — the properties picker and the header
  // crumb, which keeps the link to the real project id — and the server
  // refuses the issue's restore while the project is trashed.
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
  await expect(page.getByTestId("picker-project")).toContainText(
    "Projeto na lixeira",
  )
  await expect(
    page.getByRole("link", { name: "Projeto na lixeira", exact: true }),
  ).toBeVisible()
  await page.getByTestId("issue-restore").click()
  // `role=alert` takes its accessible name only from aria-label, so match
  // the error paragraph by its text (the page carries another alert).
  await expect(
    page.getByRole("alert").filter({
      hasText: "Restaure o projeto antes de restaurar esta issue.",
    }),
  ).toBeVisible()
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()

  // Captures of the two masked surfaces (crumb and picker) in both
  // themes and viewports, for the independent visual pass; the console
  // must stay clean across the captures.
  const consoleErrors: string[] = []
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text())
  })
  page.on("pageerror", (error) => consoleErrors.push(String(error)))
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value: string) => localStorage.setItem("cinzel.theme", value),
      theme,
    )
    await gotoHydrated(page, issueUrl)
    for (const size of [
      { height: 667, width: 390 },
      { height: 800, width: 1280 },
    ]) {
      await page.setViewportSize(size)
      await expect(page.getByTestId("picker-project")).toContainText(
        "Projeto na lixeira",
      )
      await page.screenshot({
        fullPage: true,
        path: testInfo.outputPath(
          `trash-label-${theme}-${size.width}x${size.height}.png`,
        ),
      })
    }
  }
  expect(consoleErrors).toEqual([])

  // The English label for the same mask, through the explicit cookie;
  // back to pt-BR before any Portuguese locator.
  await page.context().addCookies([
    {
      name: "cinzel_locale",
      value: "en",
      url: new URL(page.url()).origin,
    },
  ])
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("picker-project")).toContainText(
    "Project in trash",
  )
  await page.context().addCookies([
    {
      name: "cinzel_locale",
      value: "pt-BR",
      url: new URL(page.url()).origin,
    },
  ])

  // Restoring the project brings the issue back, the name comes back
  // (the project returns archived, outside the default options), and the
  // link survives.
  await gotoHydrated(page, detailUrl)
  await page.getByTestId("project-restore").click()
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("issue-trash-banner")).toHaveCount(0)
  await expect(page.getByTestId("picker-project")).toContainText("Projeto Erro")
  await gotoHydrated(page, detailUrl)
  await page.getByTestId("project-tab-issues").click()
  await expect(page.getByText("Issue Órfã", { exact: true })).toBeVisible()
})

test("seletor: issue de projeto arquivado mantém o nome do projeto", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Seletor")
  const detailUrl = page.url()
  // A live project the issue can be moved to from the picker.
  await createProject(page, "Projeto Alternativo")
  const altUrl = page.url()
  await createIssue(page, "Issue Seletor")
  const issueUrl = page.url()
  await linkIssueToProject(page, detailUrl, "Issue Seletor")

  // Archive the project through its detail menu.
  await gotoHydrated(page, detailUrl)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-archive").click()
  await expect(page.getByTestId("project-archived-banner")).toBeVisible()

  // The issue's project picker keeps the archived project's name as the
  // selected value, although the project is out of the default options.
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("picker-project")).toContainText(
    "Projeto Seletor",
  )

  // The panel marks the archived project as the selected option, so the
  // current value is visible and can be changed or cleared.
  await page.getByTestId("picker-project").click()
  const currentOption = page.getByRole("option", { name: "Projeto Seletor" })
  await expect(currentOption).toBeVisible()
  await expect(currentOption).toHaveAttribute("data-checked", "true")

  // Switching from the panel works: the write lands and the trigger
  // follows the re-read data.
  await page.getByRole("option", { name: "Projeto Alternativo" }).click()
  await expect(page.getByTestId("picker-project")).toHaveText(
    "Projeto Alternativo",
  )
  // The write is real: the issue now sits in the new project's Issues tab.
  await gotoHydrated(page, altUrl)
  await page.getByTestId("project-tab-issues").click()
  await expect(page.getByText("Issue Seletor", { exact: true })).toBeVisible()
})

test("390x667: menus, diálogos e avisos ficam na tela", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Mobile")
  const detailUrl = page.url()
  await createIssue(page, "Issue Mobile")
  await linkIssueToProject(page, detailUrl, "Issue Mobile")
  await page.setViewportSize({ height: 667, width: 390 })

  // Row menu: the trigger and every item of the open menu stay in view.
  await gotoHydrated(page, "/projects")
  const rowMenu = projectRow(page, "Projeto Mobile").getByTestId(
    "project-actions-menu",
  )
  await expect(rowMenu).toBeInViewport()
  await rowMenu.click()
  await expect(page.getByTestId("project-action-rename")).toBeInViewport()
  await expect(page.getByTestId("project-action-archive")).toBeInViewport()
  await expect(page.getByTestId("project-action-trash")).toBeInViewport()
  await page.keyboard.press("Escape")

  // Detail: header menu, rename dialog and trash dialog in view.
  await gotoHydrated(page, detailUrl)
  const headerMenu = page.getByTestId("project-actions-menu")
  await expect(headerMenu).toBeInViewport()
  await headerMenu.click()
  await page.getByTestId("project-action-rename").click()
  await expect(page.getByTestId("project-rename-panel")).toBeInViewport()
  await expect(page.locator("#project-rename-name")).toBeInViewport()
  await page
    .getByTestId("project-rename-panel")
    .getByRole("button", { name: "Cancelar" })
    .click()

  // Banners: archived and trash both fit with their actions. Archive
  // first (the trash item is disabled until then), then open the panel.
  await archiveFromDetail(page)
  await expect(page.getByTestId("project-archived-banner")).toBeInViewport()
  await expect(page.getByTestId("project-unarchive")).toBeInViewport()
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await expect(page.getByTestId("project-trash-panel")).toBeInViewport()
  await expect(page.getByTestId("project-trash-confirm")).toBeInViewport()
  await page.getByRole("button", { name: "Cancelar" }).click()
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)
  await gotoHydrated(page, detailUrl)
  await expect(page.getByTestId("project-trash-banner")).toBeInViewport()
  await expect(page.getByTestId("project-restore")).toBeInViewport()
})

async function trashFromDetail(page: Page) {
  await archiveFromDetail(page)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)
}

type ServerFnIdentity = { file: string; export: string }

// The node-provider E2E wrapper uses Vite's development RPC IDs.
function serverFnIdentity(url: string): ServerFnIdentity | null {
  const id = new URL(url).pathname.split("/_serverFn/")[1]
  if (!id) return null
  try {
    const fn: unknown = JSON.parse(
      Buffer.from(id, "base64url").toString("utf8"),
    )
    if (
      fn &&
      typeof fn === "object" &&
      "file" in fn &&
      typeof fn.file === "string" &&
      "export" in fn &&
      typeof fn.export === "string"
    )
      return { file: fn.file, export: fn.export }
  } catch {
    // An unreadable ID remains a forbidden attempt in the observer.
  }
  return null
}

// listArtifacts reads; pollLive reads plus the presence heartbeat.
// Every other POST of serverFn, including unknown IDs, stays forbidden.
function isProjectReadOrPresence(fn: ServerFnIdentity | null) {
  return (
    fn?.file === "/src/server/fns.ts?tss-serverfn-split" &&
    (fn.export === "pollLiveFn_createServerFn_handler" ||
      fn.export === "listArtifactsFn_createServerFn_handler")
  )
}

async function refreshRemote(page: Page) {
  await page.bringToFront()
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  )
  await expect(page.getByTestId("project-trash-banner")).toBeVisible({
    timeout: 20000,
  })
}

test("F1: Todos os projetos sai da lixeira", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/projects?deleted=true")
  await page.getByTestId("projects-tab-all").click()
  await expect(page).not.toHaveURL(/deleted=true/)
  await expect(page.getByTestId("projects-tab-all")).toHaveAttribute(
    "aria-selected",
    "true",
  )
})

for (const control of [
  "project-status",
  "project-priority",
  "project-team",
  "project-lead",
  "project-start-date",
  "project-target-date",
  "project-initiative",
  "composer",
  "link-issue-picker",
  "document-composer",
]) {
  test(`F2: lixeira remota fecha ${control}, conserva descrição e restore reabilita`, async ({
    page,
  }) => {
    test.setTimeout(90000)
    await signUpWithWorkspace(page)
    await createProject(page, "Portal remoto")
    const detail = page.url()
    const other = await page.context().newPage()
    try {
      await gotoHydrated(other, detail)
      await page
        .getByTestId("project-description")
        .locator("[contenteditable=true]")
        .fill("Rascunho local preservado")
      if (control === "composer") {
        await page.locator("#post-update-button").click()
        await page.locator("#project-update-body").fill("Update local")
      } else if (control === "document-composer") {
        await page.getByTestId("project-tab-documents").click()
        await page
          .getByRole("button", { name: "Novo documento", exact: true })
          .click()
      } else {
        if (control === "link-issue-picker")
          await page.getByTestId("project-tab-issues").click()
        await page.getByTestId(control).click()
      }
      await expect(page.getByRole("dialog")).toBeVisible()
      await trashFromDetail(other)
      await refreshRemote(page)
      const writes: (ServerFnIdentity | { unrecognizedId: string })[] = []
      page.on("request", (request) => {
        if (
          request.method() !== "POST" ||
          !request.url().includes("/_serverFn/")
        )
          return
        const identity = serverFnIdentity(request.url())
        if (!isProjectReadOrPresence(identity))
          writes.push(
            identity ?? { unrecognizedId: new URL(request.url()).pathname },
          )
      })
      await expect(page.getByRole("dialog")).toHaveCount(0)
      await expect(page.getByTestId("project-description")).toContainText(
        "Rascunho local preservado",
      )
      await expect(
        page.getByRole("button", { name: "Salvar alterações", exact: true }),
      ).toBeDisabled()
      await page.getByTestId("project-tab-issues").click()
      await page.getByTestId("project-tab-activity").click()
      await page.getByTestId("project-tab-overview").click()
      expect(writes).toEqual([])
      await gotoHydrated(other, detail)
      await other.getByTestId("project-restore").click()
      await expect(other.getByTestId("project-trash-banner")).toHaveCount(0)
      await page.bringToFront()
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      )
      await expect(page.getByTestId("project-trash-banner")).toHaveCount(0, {
        timeout: 20000,
      })
      await expect(
        page.getByRole("button", { name: "Salvar alterações", exact: true }),
      ).toBeEnabled()
      await expect(page.getByTestId("project-description")).toContainText(
        "Rascunho local preservado",
      )
      await page.getByTestId("project-status").click()
      await page
        .getByRole("option", { name: "Em andamento", exact: true })
        .click()
      await expect(page.getByTestId("project-status")).toContainText(
        "Em andamento",
      )
      expect(writes).toEqual([
        {
          file: "/src/server/fns.ts?tss-serverfn-split",
          export: "updateProjectFn_createServerFn_handler",
        },
      ])
      await gotoHydrated(other, detail)
      await expect(other.getByTestId("project-status")).toContainText(
        "Em andamento",
      )
    } finally {
      await other.close()
    }
  })
}

for (const restoreBeforeReread of [false, true]) {
  test(`F2: progress recusado ${restoreBeforeReread ? "restore-before-reread" : "trash-estável"} conserva detalhe, rascunho e restore`, async ({
    page,
  }, testInfo) => {
    await signUpWithWorkspace(page)
    await createProject(page, "Portal corrida")
    const detail = page.url()
    const other = await page.context().newPage()
    const events: string[] = []
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let reached = () => {}
    const held = new Promise<void>((resolve) => {
      reached = resolve
    })
    let releaseRecovery = () => {}
    const recoveryReleased = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    let reachedRecovery = () => {}
    const recoveryHeld = new Promise<void>((resolve) => {
      reachedRecovery = resolve
    })
    let armRecovery = false
    let recoveryIntercepted = false
    let intercepted = false
    let trashed = false
    const isRpc = (url: string, name: string) => {
      const fn = serverFnIdentity(url)
      return (
        fn?.file === "/src/server/fns.ts?tss-serverfn-split" &&
        fn.export === `${name}_createServerFn_handler`
      )
    }
    try {
      await gotoHydrated(other, detail)
      await page
        .getByTestId("project-description")
        .locator("[contenteditable=true]")
        .fill("Rascunho da corrida preservado")
      await page.getByTestId("project-priority").click()
      await expect(page.getByRole("dialog")).toBeVisible()
      // Hold only the real series request, before it reaches the server.
      // The loader has already awaited getProject; all responses stay real.
      await page.route("**/_serverFn/**", async (route) => {
        if (
          !intercepted &&
          isRpc(route.request().url(), "projectProgressSeriesFn")
        ) {
          intercepted = true
          events.push("series-held")
          reached()
          await released
        }
        if (
          armRecovery &&
          !recoveryIntercepted &&
          isRpc(route.request().url(), "getProjectFn")
        ) {
          recoveryIntercepted = true
          events.push("recovery-project-held")
          reachedRecovery()
          await recoveryReleased
        }
        await route.continue()
      })
      const projectRead = page.waitForResponse((response) =>
        isRpc(response.url(), "getProjectFn"),
      )
      await archiveFromDetail(other)
      await page.bringToFront()
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      )
      const live = await projectRead
      expect(live.ok()).toBe(true)
      const liveBody = await live.text()
      expect(liveBody).toContain("Portal corrida")
      expect(liveBody).not.toContain("errors.project.notFound")
      await held
      // No trash has run yet: this getProject and the DB still describe a
      // live (possibly archived) project. Now commit trash in the other tab.
      events.push("live-read-before-trash")
      await other.getByTestId("project-actions-menu").click()
      await other.getByTestId("project-action-trash").click()
      await other.getByTestId("project-trash-confirm").click()
      await expect(other).toHaveURL(/\/projects$/)
      trashed = true
      await gotoHydrated(other, detail)
      await expect(other.getByTestId("project-trash-banner")).toBeVisible()
      events.push("trash-committed")
      const seriesResponse = page.waitForResponse((response) =>
        isRpc(response.url(), "projectProgressSeriesFn"),
      )
      armRecovery = restoreBeforeReread
      release()
      const refused = await seriesResponse
      expect(await refused.text()).toContain("errors.project.notFound")
      events.push("real-series-notFound")
      if (restoreBeforeReread) {
        await recoveryHeld
        await other.getByTestId("project-restore").click()
        await expect(other.getByTestId("project-trash-banner")).toHaveCount(0)
        trashed = false
        events.push("restore-before-reread-committed")
        const recovered = page.waitForResponse((response) =>
          isRpc(response.url(), "getProjectFn"),
        )
        releaseRecovery()
        const fresh = await recovered
        expect(fresh.ok()).toBe(true)
        expect(await fresh.text()).toContain("Portal corrida")
        events.push("real-recovery-project-returned")
      }
      const banner = page.getByTestId("project-trash-banner")
      const notFound = page.getByText("Projeto não encontrado", { exact: true })
      const currentBanner = restoreBeforeReread
        ? page.getByTestId("project-archived-banner")
        : banner
      await expect(currentBanner.or(notFound)).toBeVisible()
      await page.screenshot({
        path: testInfo.outputPath("lifecycle-result.png"),
      })
      await testInfo.attach("lifecycle-result", {
        path: testInfo.outputPath("lifecycle-result.png"),
        contentType: "image/png",
      })
      // Mutation captured: original loader rejects the entire detail here.
      await expect(notFound).toHaveCount(0)
      if (restoreBeforeReread) {
        await expect(currentBanner).toBeVisible()
        await expect(banner).toHaveCount(0)
        await page.keyboard.press("Escape")
      } else {
        await expect(banner).toBeVisible()
        await expect(page.getByRole("dialog")).toHaveCount(0)
        await expect(page.getByTestId("project-description")).toContainText(
          "Rascunho da corrida preservado",
        )
        await expect(page.locator("#project-name")).toBeDisabled()
        await expect(
          page.getByRole("button", { name: "Salvar alterações", exact: true }),
        ).toBeDisabled()
        await other.getByTestId("project-restore").click()
        await expect(other.getByTestId("project-trash-banner")).toHaveCount(0)
        trashed = false
      }
      await page.bringToFront()
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      )
      await expect(banner).toHaveCount(0)
      await expect(page.locator("#project-name")).toBeEnabled()
      await expect(
        page.getByRole("button", { name: "Salvar alterações", exact: true }),
      ).toBeEnabled()
      await expect(page.getByTestId("project-description")).toContainText(
        "Rascunho da corrida preservado",
      )
      await page.getByTestId("project-status").click()
      await page
        .getByRole("option", { name: "Em andamento", exact: true })
        .click()
      await expect(page.getByTestId("project-status")).toContainText(
        "Em andamento",
      )
      await gotoHydrated(other, detail)
      await expect(other.getByTestId("project-status")).toContainText(
        "Em andamento",
      )
      events.push("restored-update-persisted")
    } finally {
      release()
      releaseRecovery()
      await page.unrouteAll({ behavior: "wait" })
      try {
        if (trashed) {
          await gotoHydrated(other, detail)
          await other.getByTestId("project-restore").click()
          await expect(other.getByTestId("project-trash-banner")).toHaveCount(0)
          events.push("finally-restored")
        }
      } finally {
        await other.close()
        const orderPath = testInfo.outputPath("lifecycle-order.json")
        await mkdir(testInfo.outputDir, { recursive: true })
        await writeFile(orderPath, JSON.stringify(events))
        await testInfo.attach("lifecycle-order", {
          path: orderPath,
          contentType: "application/json",
        })
      }
    }
  })
}

test("F3: navegar durante lixeira pendente conserva destino", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Pendente")
  const detail = page.url(),
    id = detail.split("/").at(-1)!
  await gotoHydrated(page, "/issues")
  await page.locator('a[href$="/projects"]:visible').first().click()
  await projectRow(page, "Pendente")
    .getByRole("link", { name: "Pendente", exact: true })
    .click()
  await expect(page).toHaveURL(detail)
  await expect(page.locator("#project-name")).toHaveValue("Pendente")
  await archiveFromDetail(page)
  let held = false,
    attempts = 0
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route("**/_serverFn/**", async (route) => {
    const request = route.request(),
      body = request.postData() ?? ""
    if (
      request.method() === "POST" &&
      body.includes("expectedIssueCount") &&
      body.includes(id)
    ) {
      attempts++
      const response = await route.fetch()
      held = true
      await released
      await route.fulfill({ response })
    } else await route.continue()
  })
  let confirming = Promise.resolve()
  let clickError: unknown
  try {
    await page.getByTestId("project-actions-menu").click()
    await page.getByTestId("project-action-trash").click()
    confirming = page
      .getByTestId("project-trash-confirm")
      .click({ noWaitAfter: true })
      .catch((error) => {
        clickError = error
      })
    await expect.poll(() => held).toBe(true)
    await page.goBack()
    await expect(page).toHaveURL(/\/projects$/)
    await page.locator('a[href$="/issues"]:visible').first().click()
    await expect(page).toHaveURL(/\/issues$/)
    const desired = page.url()
    release()
    await confirming
    if (clickError) throw clickError
    await page.unrouteAll({ behavior: "wait" })
    await page.waitForTimeout(1500)
    expect(page.url()).toBe(desired)
    expect(attempts).toBe(1)
  } finally {
    release()
    await confirming
    await page.unrouteAll({ behavior: "wait" })
  }
})

test("F4: busca da seleção arquivada não mostra vazio; limpar continua funcionando", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Busca Arquivado")
  const detail = page.url()
  await createIssue(page, "Issue busca")
  const issue = page.url()
  await linkIssueToProject(page, detail, "Issue busca")
  await archiveFromDetail(page)
  await gotoHydrated(page, issue)
  await page.getByTestId("picker-project").click()
  const search = page.locator("[data-slot=picker-search]")
  await search.fill("Busca Arquivado")
  await expect(
    page.getByRole("option", { name: "Busca Arquivado", exact: true }),
  ).toBeVisible()
  await expect(page.getByText("Nada encontrado", { exact: true })).toHaveCount(
    0,
  )
  await search.fill("inexistente")
  await expect(page.getByText("Nada encontrado", { exact: true })).toBeVisible()
  await search.fill("")
  await page.getByRole("option", { name: "Sem projeto", exact: true }).click()
  await expect(page.getByTestId("picker-project")).toContainText("Sem projeto")
})

test("F5: projeto na lixeira não monta anexos nem mostra erro de alvo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Anexos")
  const detail = page.url()
  await expect(page.getByTestId("attachment-section")).toBeVisible()
  await createIssue(page, "Anexo issue lixeira")
  const issue = page.url()
  await linkIssueToProject(page, detail, "Anexo issue lixeira")

  // Active control: the issue in its live project mounts the panel, so
  // the absence below is a state change, not a blank page.
  await gotoHydrated(page, issue)
  await expect(page.getByTestId("attachment-section")).toBeVisible()

  await gotoHydrated(page, detail)
  await trashFromDetail(page)
  await gotoHydrated(page, detail)
  await expect(page.getByTestId("project-trash-banner")).toBeVisible()
  await expect(
    page.getByText("Projeto não encontrado", { exact: true }),
  ).toHaveCount(0)
  await expect(page.locator('[data-testid="attachment-section"]')).toHaveCount(
    0,
  )
  await gotoHydrated(page, issue)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
  await expect(
    page.getByText("Issue não encontrada", { exact: true }),
  ).toHaveCount(0)
  await expect(page.locator('[data-testid="attachment-section"]')).toHaveCount(
    0,
  )

  // Restoring the project brings the issue back out of the trash and the
  // panel with it.
  await gotoHydrated(page, detail)
  await page.getByTestId("project-restore").click()
  await expect(page.getByTestId("project-trash-banner")).toHaveCount(0)
  await gotoHydrated(page, issue)
  await expect(page.getByTestId("issue-trash-banner")).toHaveCount(0)
  await expect(page.getByTestId("attachment-section")).toBeVisible()
})

async function expectWholeName(page: Page, name: string) {
  const link = projectRow(page, name).getByRole("link", { exact: true, name })
  await expect(link).toBeVisible()
  expect(await link.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  )
}

test("F7: o selo de arquivado não corta o nome na lista, em 1280 e 390", async ({
  page,
}) => {
  const sizes = [
    { height: 800, width: 1280 },
    { height: 667, width: 390 },
  ]
  await signUpWithWorkspace(page)
  await createProject(page, "Projeto Selo")
  const detail = page.url()
  await archiveFromDetail(page)
  for (const size of sizes) {
    await page.setViewportSize(size)
    await gotoHydrated(page, "/projects?archived=true")
    await expect(
      projectRow(page, "Projeto Selo").getByText("Arquivado", { exact: true }),
    ).toBeVisible()
    await expectWholeName(page, "Projeto Selo")
  }
  await gotoHydrated(page, detail)
  await page.getByTestId("project-actions-menu").click()
  await page.getByTestId("project-action-trash").click()
  await page.getByTestId("project-trash-confirm").click()
  await expect(page).toHaveURL(/\/projects$/)
  for (const size of sizes) {
    await page.setViewportSize(size)
    await gotoHydrated(page, "/projects?deleted=true")
    await expect(
      projectRow(page, "Projeto Selo").getByRole("button", {
        name: "Restaurar",
      }),
    ).toBeVisible()
    await expectWholeName(page, "Projeto Selo")
  }
})

test("F6: filtro arquivado mantém nome e milestone sem oferecer outros arquivados", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Filtro Arquivado")
  const detail = page.url(),
    id = detail.split("/").at(-1)!
  await page.getByTestId("milestone-name").fill("Marco Arquivado")
  await page.getByTestId("milestone-create").click()
  await expect(
    page.getByTestId("milestone-row").filter({ hasText: "Marco Arquivado" }),
  ).toBeVisible()
  await createIssue(page, "Issue filtro")
  await page.getByTestId("picker-project").click()
  await page
    .getByRole("option", { name: "Filtro Arquivado", exact: true })
    .click()
  await expect(page.getByTestId("picker-project")).toContainText(
    "Filtro Arquivado",
  )
  await page.getByTestId("picker-milestone").click()
  await page.getByRole("option", { name: /Marco Arquivado/ }).click()
  await gotoHydrated(page, `/issues?project=${id}`)
  await page.getByTestId("issue-filters-trigger").click()
  await page.getByRole("menuitem", { name: "Milestone", exact: true }).click()
  await checkAndConfirm(
    page.getByRole("menuitemcheckbox", { name: /Marco Arquivado/ }),
  )
  await page.keyboard.press("Escape")
  const filtered = page.url()
  await page.getByTestId("save-view-trigger").click()
  const saveView = page.getByRole("dialog", { name: /Salvar/ })
  await saveView
    .getByRole("textbox", { name: "Nome" })
    .fill("Filtro persistido")
  await saveView.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)
  const savedView = page.url()
  const other = await page.context().newPage()
  try {
    await gotoHydrated(other, detail)
    await archiveFromDetail(other)
    await createProject(other, "Outro Arquivado")
    await archiveFromDetail(other)
    await gotoHydrated(page, filtered)
    const chips = page.getByTestId("issue-filter-chips")
    await expect(chips).toContainText("Filtro Arquivado")
    await expect(chips).toContainText("Marco Arquivado")
    await expect(chips).not.toContainText(id)
    await gotoHydrated(page, savedView)
    await expect(chips).toContainText("Filtro Arquivado")
    await expect(chips).toContainText("Marco Arquivado")
    await page.getByTestId("issue-filters-trigger").click()
    await page.getByRole("menuitem", { name: /^Projeto(?:\s|$)/ }).click()
    await expect(
      page.getByRole("menuitemcheckbox", { name: /Filtro Arquivado/ }),
    ).toBeVisible()
    await expect(
      page.getByRole("menuitemcheckbox", { name: /Outro Arquivado/ }),
    ).toHaveCount(0)
    await page.keyboard.press("Escape")
    await gotoHydrated(other, detail)
    await other.getByTestId("project-actions-menu").click()
    await other.getByTestId("project-action-trash").click()
    await other.getByTestId("project-trash-confirm").click()
    await expect(other).toHaveURL(/\/projects$/)
    await gotoHydrated(page, `/issues?project=${id}`)
    await expect(chips).toContainText("Projeto indisponível")
    await expect(chips).not.toContainText(id)
    await gotoHydrated(page, savedView)
    await expect(chips).toContainText("Projeto indisponível")
    await page
      .context()
      .addCookies([
        { name: "cinzel_locale", value: "en", url: new URL(page.url()).origin },
      ])
    await gotoHydrated(page, `/issues?project=${id}`)
    await expect(chips).toContainText("Unavailable project")
    await expect(chips).not.toContainText(id)
  } finally {
    await other.close()
  }
})

test("bulk-project: não oferece arquivado; ativo e sem projeto continuam disponíveis", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Destino Arquivado")
  await archiveFromDetail(page)
  await createProject(page, "Destino Ativo")
  await createIssue(page, "Issue sem projeto para lote")
  const issueUrl = page.url()
  await expect(page.getByTestId("picker-project")).toContainText("Sem projeto")
  await gotoHydrated(page, "/issues")
  const row = page
    .locator('[data-slot="issue-row"]')
    .filter({ hasText: "Issue sem projeto para lote" })
  await checkAndConfirm(row.getByRole("checkbox"))
  await page.getByTestId("bulk-project").click()
  const menu = page.getByRole("menu", { name: "Projeto", exact: true })
  await expect(
    menu.getByRole("menuitem", { name: "Sem projeto", exact: true }),
  ).toBeVisible()
  await expect(
    menu.getByRole("menuitem", { name: "Destino Ativo", exact: true }),
  ).toBeVisible()
  await expect(
    menu.getByRole("menuitem", { name: "Destino Arquivado", exact: true }),
  ).toHaveCount(0)
  await menu
    .getByRole("menuitem", { name: "Destino Ativo", exact: true })
    .click()
  await expect(page.getByTestId("selection-bar-status")).toHaveText(
    "1 issues atualizadas.",
  )
  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("picker-project")).toContainText(
    "Destino Ativo",
  )
})
