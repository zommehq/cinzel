import { expect, type Page, test } from "@playwright/test"
import { checkAndConfirm } from "./helpers/controls"
import { chooseOption } from "./helpers/select"
import {
  closeSettings,
  openSettingsFromUserMenu,
  settingsDialog,
  workspaceMenuItem,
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

  // The e-mail travels in sessionStorage, never in the URL.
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

async function createIssue(
  page: Page,
  input: { description?: string; priority?: string; title: string },
) {
  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill(input.title)
  if (input.description) {
    await page
      .getByRole("textbox", { name: "Descrição" })
      .fill(input.description)
  }
  if (input.priority) {
    const composer = page.getByRole("dialog", { name: "Nova issue" })
    await composer
      .getByRole("button", { exact: true, name: "Prioridade" })
      .click()
    // The picker's list is portaled to <body>, outside the dialog.
    await page
      .getByRole("option", { exact: true, name: input.priority })
      .click()
  }
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

test("rota protegida redireciona para sign-in", async ({ page }) => {
  await gotoHydrated(page, "/issues")
  await expect(page).toHaveURL(/\/sign-in$/)
  await expect(page.getByRole("heading", { name: "Entrar" })).toBeVisible()
})

test("preserva caracteres acentuados no nome do cadastro", async ({ page }) => {
  await gotoHydrated(page, "/sign-up")
  const name = page.getByRole("textbox", { name: "Nome" })
  const cdp = await page.context().newCDPSession(page)

  await name.focus()
  await cdp.send("Input.imeSetComposition", {
    selectionEnd: 3,
    selectionStart: 3,
    text: "Joã",
  })
  await cdp.send("Input.insertText", { text: "João da Conceição" })

  await expect(name).toHaveValue("João da Conceição")
})

test("preserva composição em campos multilinha", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Validar acentuação" })
  const description = page.locator(
    '#issue-detail-description[contenteditable="true"]',
  )
  const cdp = await page.context().newCDPSession(page)

  // The description is a Tiptap contenteditable once the async editor
  // mounts. The composer's textarea can remain visible during navigation;
  // target the editor host before driving the IME composition.
  await description.waitFor({ state: "visible", timeout: 15_000 })
  await description.focus()
  await cdp.send("Input.imeSetComposition", {
    selectionEnd: 9,
    selectionStart: 9,
    text: "Descrição",
  })
  await cdp.send("Input.insertText", {
    text: "Descrição com acentuação",
  })

  await expect(description).toHaveText("Descrição com acentuação")
})

test("cria conta, workspace e issue com tipo e prioridade", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()

  await createIssue(page, {
    description: "Contexto vindo do composer.",
    priority: "Alta",
    title: "Chrome Linear no D1",
  })

  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Chrome Linear no D1")
  // A saved description renders in the editor area (static view before the
  // async mount, contenteditable after), so assert its text on the wrapper.
  await expect(page.getByTestId("issue-description")).toContainText(
    "Contexto vindo do composer.",
  )
  await expect(page.getByTestId("picker-priority")).toHaveText("Alta")
  await expect(page.getByText("PLA-1")).toBeVisible()
})

test("edita título e descrição da issue com trilha de atividade", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Título original" })

  const title = page.getByRole("textbox", { name: "Título da issue" })
  await title.fill("Título revisado")
  await title.press("Enter")
  // The activity feed lives behind the "Atividade" tab on the issue detail.
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o título")).toBeVisible()

  // The description is a Tiptap editor: click the mounted host and type.
  const description = page.getByTestId("issue-description")
  const editor = description.locator("[contenteditable=true]")
  await editor.waitFor({ state: "visible", timeout: 15_000 })
  await editor.click()
  await page.keyboard.type("Critérios novos")
  await page.getByRole("button", { name: "Salvar descrição" }).click()
  await expect(page.getByText("alterou a descrição")).toBeVisible()

  await page.reload()
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Título revisado")
  await expect(page.getByTestId("issue-description")).toContainText(
    "Critérios novos",
  )
})

test("título vazio é recusado com mensagem traduzida", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Título que fica" })

  const title = page.getByRole("textbox", { name: "Título da issue" })
  await title.fill("   ")
  await title.press("Enter")
  await expect(page.getByRole("alert")).toHaveText("Título é obrigatório")
  await expect(title).toHaveValue("Título que fica")
})

test("atribui responsável, comenta e a inbox pessoal não ecoa o próprio ator", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Precisa de responsável" })

  await page.getByTestId("picker-assignee").click()
  await page.getByRole("option", { name: "Piloto" }).click()
  await expect(page.getByTestId("picker-assignee")).toHaveText("Piloto")
  // The activity feed lives behind the "Atividade" tab on the issue detail.
  await page.getByTestId("issue-tab-activity").click()
  await expect(page.getByText("alterou o responsável")).toBeVisible()

  // The comment composer only renders under the "Comentários" tab.
  await page.getByTestId("issue-tab-comments").click()
  // The comment composer is a Tiptap contenteditable: click and type.
  const comment = page.getByRole("textbox", { name: "Escreva um comentário…" })
  await comment.click()
  await page.keyboard.type("Comentário do walkthrough")
  await page.getByRole("button", { name: "Comentar" }).click()
  await expect(page.getByText("Comentário do walkthrough")).toBeVisible()

  await page.getByRole("link", { name: "Minhas issues" }).click()
  await expect(page).toHaveURL(/\/my-issues/)
  await expect(
    page.getByRole("heading", { name: "Minhas issues" }),
  ).toBeVisible()
  await expect(page.getByTestId("my-issues-tab-assigned")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(page.getByText("Precisa de responsável").first()).toBeVisible()

  // The inbox is personal: the actor is never notified of their own events.
  await page.getByRole("link", { name: "Inbox" }).click()
  await expect(page).toHaveURL(/\/inbox/)
  await expect(page.getByTestId("inbox-list")).toBeVisible()
  await expect(page.getByText("Sua inbox está vazia.")).toBeVisible()
})

test("quadro avança o status do card", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Card do quadro" })

  await page.getByRole("link", { name: "Quadro" }).first().click()
  await expect(page).toHaveURL(/\/board\?team=/)
  // exact: the draggable card is a role=button whose name contains the
  // status button's label.
  await page
    .getByRole("button", {
      exact: true,
      name: "Avançar status de PLA-1 (A fazer)",
    })
    .click()
  await expect(
    page.getByRole("button", {
      exact: true,
      name: "Avançar status de PLA-1 (Em andamento)",
    }),
  ).toBeVisible()
})

test("filtro por time e limpar filtro", async ({ page }) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Issue do time" })

  // The sidebar team item scopes the list through the URL (`?team=<id>`).
  await page.getByRole("link", { name: "PLA · Platform" }).click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)
  await expect(
    page.getByRole("heading", { name: "Platform Issues" }),
  ).toBeVisible()
  await expect(page.getByText("Issue do time")).toBeVisible()
  // Team is a scope, not a property filter: no chip row, and "Limpar filtros"
  // stays hidden until a real dimension is set.
  await expect(page.getByTestId("issue-filter-chips")).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)

  await page.getByTestId("issue-filters-trigger").click()
  const filters = page.getByRole("menu", { name: "Adicionar filtro" })
  await filters.getByRole("menuitem", { name: "Status" }).click()
  await checkAndConfirm(
    page
      .getByRole("menu", { name: "Status" })
      .getByRole("menuitemcheckbox", { name: /^A fazer/ }),
  )
  await expect(page).toHaveURL(/team=/)
  await expect(page).toHaveURL(/status=todo/)
  await expect(page.getByText("Issue do time")).toBeVisible()
  await page.keyboard.press("Escape")

  const clear = page.getByRole("button", { name: "Limpar filtros" })
  await expect(clear).toBeVisible()
  await clear.click()
  await expect(page).toHaveURL(/\/issues\?team=[0-9a-f-]+$/)
  await expect(page).not.toHaveURL(/status=/)
  await expect(
    page.getByRole("heading", { name: "Platform Issues" }),
  ).toBeVisible()
  await expect(page.getByText("Issue do time")).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)
})

/**
 * The workspace slug in the current URL path. Slugs are unique across the
 * whole database and every test signs up a "Acme Engineering", so
 * the suffix (`-2`, `-3`, …) depends on the run: read it, never hardcode it.
 */
function pathSlug(page: Page): string {
  return new URL(page.url()).pathname.split("/")[1] ?? ""
}

/** `/<slug>/<rest>` at the end of the URL, for a slug read from the page. */
function slugPath(slug: string, rest: string): RegExp {
  return new RegExp(`/${slug}/${rest}$`)
}

test("cria outro workspace e alterna o contexto pelo switcher", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  // The workspace lives in the URL path: the sign-up flow's `/issues`
  // landed canonicalized with the first workspace's slug.
  await expect(page).toHaveURL(/\/acme-engineering(-\d+)?\/issues$/)
  const home = pathSlug(page)
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Workspaces", exact: true }).click()

  await settings
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Design Ops")
  await settings.getByRole("button", { name: "Criar workspace" }).click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  // The settings modal makes the app inert; the switcher is usable again
  // once it closes. The new workspace is the cookie's active context, but
  // the slug in the address bar wins: closing stays in the URL's
  // workspace, and the switcher is how the user picks the other one.
  await closeSettings(page)
  await expect(page).toHaveURL(slugPath(home, "issues"))
  const userMenu = page.getByTestId("workspace-switcher").first()
  await expect(userMenu).toContainText("Acme Engineering")
  await userMenu.click()
  await expect(
    page.getByRole("menuitem", {
      name: "Acme Engineering Owner Workspace atual",
    }),
  ).toBeVisible()
  // The switcher changes the URL as well as the context: the new workspace's
  // slug is committed to the path, not kept in a query parameter.
  await workspaceMenuItem(page, "Design Ops").click()
  await expect(page).toHaveURL(/\/design-ops(-\d+)?\/issues$/)
  const ops = pathSlug(page)
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()
  await expect(userMenu).toContainText("Design Ops")
  await userMenu.click()
  await expect(
    page.getByRole("menuitem", { name: "Design Ops Owner Workspace atual" }),
  ).toBeVisible()
  // Switching back keeps the round trip: the original workspace's slug
  // returns to the path and its issues come with it.
  await workspaceMenuItem(page, "Acme Engineering").click()
  await expect(page).toHaveURL(slugPath(home, "issues"))
  await expect(userMenu).toContainText("Acme Engineering")
  await userMenu.click()
  await expect(
    page.getByRole("menuitem", {
      name: "Acme Engineering Owner Workspace atual",
    }),
  ).toBeVisible()
  await page.keyboard.press("Escape")

  // The team link is scoped to the URL's workspace: the sidebar's team of
  // the current context filters the list through the search params.
  await page.getByRole("link", { name: "PLA · Platform" }).click()
  await expect(page).toHaveURL(new RegExp(`/${home}/issues/?\\?team=`))
  await userMenu.click()
  await workspaceMenuItem(page, "Design Ops").click()
  await expect(page).toHaveURL(slugPath(ops, "issues"))
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()

  // A full document request for the other workspace's URL: the server
  // resolves the workspace from the page path, not from the cookie the
  // switcher just set, so the page renders in the URL's workspace.
  await gotoHydrated(page, `/${home}/issues`)
  await expect(page).toHaveURL(slugPath(home, "issues"))
  await expect(userMenu).toContainText("Acme Engineering")
})

test("carregamento completo de outro workspace grava o workspace no cookie", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await expect(page).toHaveURL(/\/acme-engineering(-\d+)?\/issues$/)
  const home = pathSlug(page)

  // A second workspace through settings: creating it makes it the cookie's
  // active context, and closing the modal stays on the first workspace's
  // URL, which renders from the path ahead of the cookie.
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Workspaces", exact: true }).click()
  await settings
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill("Design Ops")
  await settings.getByRole("button", { name: "Criar workspace" }).click()
  await expect(settings.getByText("Workspace criado.")).toBeVisible()
  await closeSettings(page)
  await expect(page).toHaveURL(slugPath(home, "issues"))

  // Round-trip the switcher so the cookie is the first workspace's by the
  // time the full load below asks for the second: the client-side switch
  // writes the cookie, the pre-existing behavior.
  const userMenu = page.getByTestId("workspace-switcher").first()
  await userMenu.click()
  await workspaceMenuItem(page, "Design Ops").click()
  await expect(page).toHaveURL(/\/design-ops(-\d+)?\/issues$/)
  const ops = pathSlug(page)
  await userMenu.click()
  await workspaceMenuItem(page, "Acme Engineering").click()
  await expect(page).toHaveURL(slugPath(home, "issues"))

  // A full document request for the second workspace's URL: the server
  // resolves it from the page path and records it in the
  // active-workspace cookie — the same write a client navigation makes —
  // so the page renders in the URL's workspace.
  await gotoHydrated(page, `/${ops}/issues`)
  await expect(userMenu).toContainText("Design Ops")

  // The slug-free load that used to fall back to the cookie's old
  // workspace now keeps the URL's workspace: the canonical redirect
  // carries the second workspace's slug.
  await page.goto("/issues")
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page).toHaveURL(slugPath(ops, "issues"))
  await expect(userMenu).toContainText("Design Ops")
})

test("o slug do workspace vai na URL do card e os links internos o mantêm", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Card com slug" })
  // The public URL carries the workspace in the path: `/<slug>/issues/<id>`.
  const match = new URL(page.url()).pathname.match(
    /^\/([^/]+)\/issues\/([0-9a-f-]+)$/,
  )
  expect(match).not.toBeNull()
  const slug = match?.[1] ?? ""
  expect(slug).toMatch(/^acme-engineering(-\d+)?$/)

  // A full document request with the slug in the path: the server resolves
  // the workspace from the path itself (no header, no switch) and the card
  // renders in the right context.
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue("Card com slug")

  // Internal navigation keeps the slug: the router's output rewrite commits
  // the prefixed public path while the routes stay slug-free internally.
  await page.getByRole("link", { name: "Minhas issues" }).click()
  await expect(page).toHaveURL(slugPath(slug, "my-issues"))
  await page.getByRole("link", { name: "Inbox" }).click()
  await expect(page).toHaveURL(slugPath(slug, "inbox"))
})

test("URL sem slug é canônica para o slug ativo", async ({ page }) => {
  await signUpWithWorkspace(page)
  await expect(page).toHaveURL(/\/acme-engineering(-\d+)?\/issues$/)
  const home = pathSlug(page)
  expect(home).toMatch(/^acme-engineering(-\d+)?$/)
  // An old `/issues` link (no slug) still works: the layout canonicalizes
  // it with a replace redirect that carries the active workspace's slug.
  await page.goto("/issues")
  await expect(page).toHaveURL(slugPath(home, "issues"))
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()

  // Same for another app section: the canonical form is the slug-prefixed
  // path, and the page renders in the cookie's workspace.
  await page.goto("/projects")
  await expect(page).toHaveURL(slugPath(home, "projects"))
})

test("slug de workspace alheio mostra o erro sem revelar a existência", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await expect(page).toHaveURL(/\/acme-engineering(-\d+)?\/issues$/)
  const home = pathSlug(page)
  // A well-formed slug the user is not a member of (it may not even exist):
  // the layout must not switch the context, must not redirect to the user's
  // own workspace, and must answer with the same invalid-workspace error
  // either way.
  const foreign = `nao-membro-${Date.now().toString(36)}`
  await page.goto(`/${foreign}/issues`)
  await expect(page).toHaveURL(slugPath(foreign, "issues"))
  await expect(
    page.getByRole("heading", { name: "Não foi possível carregar a página" }),
  ).toBeVisible()
  await expect(page.getByRole("alert")).toHaveText("Workspace inválido")

  // The context is untouched: the user's own slug still renders their app.
  await page.goto(`/${home}/issues`)
  await expect(
    page.getByRole("heading", { name: "Todas as issues" }),
  ).toBeVisible()
})

test("administra time e mantém lista, board e composer no mesmo escopo", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createIssue(page, { title: "Issue Platform" })
  await openSettingsFromUserMenu(page)
  const settings = settingsDialog(page)
  await settings.getByRole("link", { name: "Times", exact: true }).click()

  await settings.getByRole("textbox", { name: "Nome do time" }).fill("Quality")
  await settings.getByRole("textbox", { name: "Chave do time" }).fill("QA")
  await settings
    .getByRole("textbox", { name: "Descrição do time" })
    .fill("Interface delivery")
  await settings.getByRole("button", { name: "Criar time" }).click()
  await expect(settings.getByText("Time criado.")).toBeVisible()

  const quality = settings
    .getByRole("listitem")
    .filter({ hasText: "QA · Quality" })
  await quality.getByRole("button", { name: "Editar time" }).click()
  const teamEditor = settings
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: "Salvar time" }) })
  await teamEditor
    .getByRole("textbox", { name: "Nome do time" })
    .fill("Quality Engineering")
  await teamEditor.getByRole("button", { name: "Salvar time" }).click()
  await expect(settings.getByText("Time atualizado.")).toBeVisible()

  // The team link is in the app sidebar, inert under the modal. The modal
  // opened over the issue just created, and closing it stays there.
  await closeSettings(page)
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await page.getByRole("link", { name: "QA · Quality Engineering" }).click()
  await expect(page).toHaveURL(/\/issues\/?\?team=/)
  await expect(
    page.getByRole("heading", { name: "Quality Engineering Issues" }),
  ).toBeVisible()
  await expect(page.getByText("Issue Platform")).not.toBeVisible()

  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  const teamPicker = composer.getByRole("button", {
    exact: true,
    name: "Time",
  })
  await expect(teamPicker).toContainText("QA · Quality Engineering")
  await page.keyboard.press("Escape")
  await expect(composer).not.toBeVisible()
  await page.getByRole("button", { name: "Nova issue" }).click()
  await expect(teamPicker).toContainText("QA · Quality Engineering")
  await page.getByRole("textbox", { name: "Título" }).fill("Issue Quality")
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page.getByText("QA-1")).toBeVisible()

  await page.getByRole("link", { name: "QA · Quality Engineering" }).click()
  // The team page also links to its board; use the sidebar's.
  await page
    .getByTestId("sidebar-workspace")
    .getByRole("link", { name: "Quadro" })
    .click()
  await expect(page).toHaveURL(/\/board\?team=/)
  await expect(
    page.getByRole("heading", { name: "Quality Engineering Quadro" }),
  ).toBeVisible()
  await expect(page.getByText("Issue Quality")).toBeVisible()
  await expect(page.getByText("Issue Platform")).not.toBeVisible()

  // The team is the board's scope, not a filter: "Limpar filtros" only shows
  // with filter dimensions, so the team board keeps its scope.
  await expect(
    page.getByRole("button", { name: "Limpar filtros" }),
  ).toHaveCount(0)
})

test("configurações trocam nome e tema escuro", async ({ page }) => {
  await signUpWithWorkspace(page)
  await openSettingsFromUserMenu(page)
  await expect(page).toHaveURL(/\/issues\?settings=profile$/)
  const settings = settingsDialog(page)

  await settings
    .getByRole("textbox", { exact: true, name: "Nome" })
    .fill("Piloto Renomeado")
  await settings.getByRole("button", { name: "Salvar nome" }).click()
  await expect(settings.getByText("Nome atualizado.")).toBeVisible()

  await settings
    .getByRole("link", { name: "Preferências", exact: true })
    .click()
  await expect(page).toHaveURL(/\/issues\?settings=preferences$/)
  await chooseOption(settings.getByRole("combobox", { name: "Tema" }), "Escuro")
  await expect(page.locator("html")).toHaveClass(/dark/)
  await page.reload()
  await expect(page.locator("html")).toHaveClass(/dark/)
  // The reload reopens the modal on the same section.
  await expect(settings.getByRole("combobox", { name: "Tema" })).toBeVisible()
})

test("erro de loader usa mensagem traduzida", async ({ page }) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/issues/issue-inexistente")

  await expect(
    page.getByRole("heading", {
      name: "Não foi possível carregar a página",
    }),
  ).toBeVisible()
  await expect(page.getByRole("alert")).toHaveText("Issue não encontrada")
})

test("escolha explícita de idioma sobrepõe o navegador e persiste", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  // The old deep link opens the settings modal on the preferences section.
  await gotoHydrated(page, "/settings/preferences")
  await expect(page).toHaveURL(/\/issues\?settings=preferences$/)
  const settings = settingsDialog(page)

  await chooseOption(
    settings.getByRole("combobox", { name: "Idioma" }),
    "English",
  )
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible()
  await expect(page.locator("html")).toHaveAttribute("lang", "en")

  // Survives a full document request: the choice lives in a cookie the server reads.
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible()
  await expect(page.locator("html")).toHaveAttribute("lang", "en")
  // The modal's own chrome is translated too.
  await expect(
    settings.getByRole("button", { exact: true, name: "Close" }),
  ).toBeVisible()

  await chooseOption(
    settings.getByRole("combobox", { name: "Language" }),
    "From browser",
  )
  await expect(
    page.getByRole("heading", { name: "Configurações" }),
  ).toBeVisible()
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR")
})

test("seletores de preferência ignoram interação antes do cliente ficar disponível", async ({
  page,
}) => {
  await signUpWithWorkspace(page)

  // Deterministic gate: the preferences client module only reaches the
  // browser when the test releases it. The settings modal (and its
  // preferences section) renders only on the client, after hydration: while
  // the module is held there is no selector to interact with at all, and
  // once it is released the selectors arrive enabled with the stored value.
  const preferencesModule = "**/src/components/app/settings/preferences.tsx*"
  let heldModules = 0
  let hold: Promise<void> = Promise.resolve()
  let release = () => {}
  const gate = () => {
    hold = new Promise<void>((resolve) => {
      release = resolve
    })
  }
  await page.route(preferencesModule, async (route) => {
    heldModules += 1
    await hold
    await route.continue()
  })

  try {
    gate()
    // DOMContentLoaded may depend on the held module; observe the SSR document
    // after commit, and prove our gate actually intercepted the client request.
    await page.goto("/settings/preferences", { waitUntil: "commit" })
    await expect.poll(() => heldModules).toBeGreaterThan(0)

    // No selector exists before the client module runs: SSR never renders
    // the modal's sections, so nothing can take input too early.
    await expect(page.locator("#language")).toHaveCount(0)
    await expect(page.getByRole("combobox", { name: "Tema" })).toHaveCount(0)

    release()
    const settings = settingsDialog(page)
    await expect(
      settings.getByRole("combobox", { name: "Idioma" }),
    ).toBeEnabled()
    await expect(settings.getByRole("combobox", { name: "Tema" })).toBeEnabled()
    await expect(page.locator("#language")).toHaveText("Do navegador")

    await chooseOption(
      settings.getByRole("combobox", { name: "Idioma" }),
      "English",
    )
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible()
    await expect(page.locator("html")).toHaveAttribute("lang", "en")

    // Full document reload: still nothing to interact with until the client
    // module is released, then the persisted explicit value.
    const heldBeforeReload = heldModules
    gate()
    await page.reload({ waitUntil: "commit" })
    await expect.poll(() => heldModules).toBeGreaterThan(heldBeforeReload)
    await expect(page.locator("#language")).toHaveCount(0)

    release()
    await expect(
      settings.getByRole("combobox", { name: "Language" }),
    ).toBeEnabled()
    await expect(page.locator("#language")).toHaveText("English")

    // Explicit English survives the reload; clearing it restores the browser locale.
    await expect(
      settings.getByRole("button", { exact: true, name: "Close" }),
    ).toBeVisible()
    await chooseOption(
      settings.getByRole("combobox", { name: "Language" }),
      "From browser",
    )
    await expect(
      page.getByRole("heading", { name: "Configurações" }),
    ).toBeVisible()
    await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR")
  } finally {
    release()
    if (!page.isClosed()) {
      await page.unroute(preferencesModule)
    }
  }
})

test.describe("navegador em inglês", () => {
  test.use({ locale: "en-US" })

  test("SSR usa o locale do navegador sem escolha explícita", async ({
    page,
  }) => {
    await gotoHydrated(page, "/sign-in")
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible()
    await expect(page.getByRole("textbox", { name: "Email" })).toBeVisible()

    // The very first HTML must already be translated — no post-hydration flip.
    const response = await page.request.get("/sign-in", {
      headers: { "accept-language": "en-US,en;q=0.9" },
    })
    const html = await response.text()
    expect(html).toContain('lang="en"')
    expect(html).toContain("Sign in")
    expect(html).not.toContain("Entrar")
  })
})

test("detalhe empilha propriedades no mobile", async ({ page }) => {
  await page.setViewportSize({ height: 844, width: 390 })
  await signUpWithWorkspace(page)

  await page.getByRole("button", { name: "Nova issue" }).click()
  await page.getByRole("textbox", { name: "Título" }).fill("Issue no mobile")
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)

  const properties = page.getByRole("heading", { name: "Propriedades" })
  const titleField = page.getByRole("textbox", { name: "Título da issue" })
  const propertiesBox = await properties.boundingBox()
  const titleBox = await titleField.boundingBox()
  expect(propertiesBox).not.toBeNull()
  expect(titleBox).not.toBeNull()
  expect(propertiesBox?.y ?? 0).toBeLessThan(titleBox?.y ?? 0)

  await page.getByRole("button", { name: "Abrir navegação" }).click()
  await page.getByRole("link", { name: "Inbox" }).click()
  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByTestId("inbox-list")).toBeVisible()
  await expect(page.getByText("Sua inbox está vazia.")).toBeVisible()
})
