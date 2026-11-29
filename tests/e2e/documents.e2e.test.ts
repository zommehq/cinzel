import { expect, type Page, test } from "@playwright/test"
import { chooseOption } from "./helpers/select"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `documents-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora")
  await page.getByRole("textbox", { name: "E-mail" }).fill(uniqueEmail())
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
    .fill("Workspace de documentos")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

test("cria e edita documento, compara versões, mascara vínculo e filtra atividade", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/documents")

  // The empty list offers the action twice (header and empty state).
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const createDialog = page.getByRole("dialog", { name: "Novo documento" })
  await createDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  const title = `Spec E2E ${Date.now()}`
  await createDialog.getByRole("textbox", { name: "Título" }).fill(title)
  await createDialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()

  await page.getByRole("button", { name: "Editar", exact: true }).click()
  const bodyEditor = page.getByRole("textbox", {
    name: "Escreva em Markdown…",
  })
  const unsavedBody = "Conteúdo antigo.\n\nLinha preservada."
  await bodyEditor.fill(unsavedBody)
  const renamedTitle = `${title} renomeado`
  const titleEditor = page.getByRole("textbox", { name: "Título", exact: true })
  await titleEditor.fill(renamedTitle)
  await titleEditor.press("Tab")
  await expect(titleEditor).toBeEnabled()
  await expect(titleEditor).toHaveValue(renamedTitle)
  await expect(page.getByRole("alert")).toHaveCount(0)
  await expect(bodyEditor).toHaveValue(unsavedBody)
  await page.getByRole("button", { name: "Salvar", exact: true }).click()
  await expect(
    page.getByText("Conteúdo antigo.", { exact: true }),
  ).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(titleEditor).toHaveValue(renamedTitle)
  await expect(
    page.getByText("Conteúdo antigo.", { exact: true }),
  ).toBeVisible()

  await page.getByRole("button", { name: "Editar", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Escreva em Markdown…" })
    .fill("Conteúdo atualizado.\n\nLinha preservada.")
  await page.getByRole("button", { name: "Salvar", exact: true }).click()
  await expect(
    page.getByText("Conteúdo atualizado.", { exact: true }),
  ).toBeVisible()

  await page.getByRole("tab", { name: "Histórico" }).click()
  const history = page.getByTestId("artifact-history")
  await expect(history.getByRole("button", { name: "Comparar" })).toBeVisible()
  // v1 is creation, v2 the title change, v3 the first body and v4 the second.
  await history.getByRole("button", { name: "De", exact: true }).click()
  await page.getByRole("option", { name: "v3", exact: true }).click()
  // The first popup animates out; wait for it to leave before opening the
  // next one, or both lists answer to "v4".
  await expect(
    page.getByRole("option", { name: "v3", exact: true }),
  ).toHaveCount(0)
  await history.getByRole("button", { name: "Para", exact: true }).click()
  await page.getByRole("option", { name: "v4", exact: true }).click()
  await history.getByRole("button", { name: "Comparar" }).click()
  await expect(history).toContainText("Conteúdo antigo.")
  await expect(history).toContainText("Conteúdo atualizado.")

  await page.getByRole("tab", { name: "Vínculos" }).click()
  await page.getByRole("button", { name: "Adicionar vínculo" }).first().click()
  await page.getByRole("button", { name: "Vincular a" }).click()
  await page.getByRole("option", { name: "Link externo", exact: true }).click()
  await page
    .getByRole("textbox", { name: "URL" })
    .fill("https://example.com/docs?token=segredo")
  await page.getByRole("button", { name: "Adicionar vínculo" }).last().click()
  const safeLink = page.getByRole("link", { name: /token=REDACTED/ })
  await expect(safeLink).toHaveAttribute(
    "href",
    "https://example.com/docs?token=REDACTED",
  )
  await expect(page.locator("body")).not.toContainText("segredo")
  await page
    .getByTestId("artifact-links")
    .getByRole("button", { name: "Remover vínculo", exact: true })
    .click()
  await expect(safeLink).toHaveCount(0)

  await page.getByRole("button", { name: "Adicionar vínculo" }).first().click()
  await page.getByRole("button", { name: "Vincular a" }).click()
  await page
    .getByRole("option", { name: "Evento de atividade", exact: true })
    .click()
  await page
    .getByRole("button", { name: "Evento de atividade", exact: true })
    .last()
    .click()
  await page.getByRole("option", { name: /criou o documento/ }).click()
  await page.getByRole("button", { name: "Adicionar vínculo" }).last().click()
  const eventLink = page.getByRole("link", {
    name: "criou o documento",
    exact: true,
  })
  await expect(eventLink).toBeVisible()
  const eventHref = await eventLink.getAttribute("href")
  if (!eventHref) throw new Error("Activity event link has no href")
  const eventUrl = new URL(eventHref, page.url())
  const eventId = eventUrl.searchParams.get("event")
  if (!eventId) throw new Error("Activity event link has no event id")
  await eventLink.click()
  await expect(page).toHaveURL(eventUrl.toString())
  const highlightedEvent = page.locator(`#activity-event-${eventId}`)
  await expect(highlightedEvent).toHaveClass(/bg-muted/)
  await expect(highlightedEvent).toContainText("criou o documento")
  await expect(
    page.getByText("editou o documento", { exact: true }).first(),
  ).toBeVisible()
  await expect(
    page.getByText(renamedTitle, { exact: true }).first(),
  ).toBeVisible()
  await page.getByRole("button", { name: "Autor", exact: true }).click()
  await page.getByRole("option", { name: "IA", exact: true }).click()
  await expect(page).toHaveURL(/(?:\?|&)actor=ai_agent(?:&|$)/)
  await expect(
    page.getByText("Nenhuma atividade com esses filtros", { exact: true }),
  ).toBeVisible()
})

// The activity feed and the link selector page with 50 events, so 51 events
// created after the target push it beyond the first page of both.
const NOISE_ISSUES = 51

test.describe("evento fora da primeira página", () => {
  // The 51 issue creations through the composer exceed the 30 s default test
  // timeout, so the block-level configure sets the ceiling instead. In CI the
  // test takes about 2.5 min, so the ceiling keeps a 2x margin over it.
  test.describe.configure({ timeout: 300_000 })

  test("vincula evento fora da primeira página e o deep link o destaca", async ({
    page,
  }) => {
    await signUpWithWorkspace(page)
    await gotoHydrated(page, "/documents")

    // Target document: its creation event is the deep link target.
    await page.getByRole("button", { name: "Novo documento" }).first().click()
    const createDialog = page.getByRole("dialog", { name: "Novo documento" })
    await createDialog.getByRole("button", { name: "Tipo" }).click()
    await page
      .getByRole("option", { name: "Especificação", exact: true })
      .click()
    const title = `Spec E2E antiga ${Date.now()}`
    await createDialog.getByRole("textbox", { name: "Título" }).fill(title)
    await createDialog
      .getByRole("button", { name: "Criar", exact: true })
      .click()
    await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
    const artifactUrl = page.url()

    // One issue creation is one `issue.created` activity event.
    for (let index = 1; index <= NOISE_ISSUES; index += 1) {
      await gotoHydrated(page, "/issues")
      await page.getByTestId("header-new-issue").click()
      const composer = page.getByRole("dialog", { name: "Nova issue" })
      await composer
        .getByRole("textbox", { name: "Título" })
        .fill(`Ruído ${index}`)
      await composer.getByRole("button", { name: "Criar", exact: true }).click()
      await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
    }

    // Proof the target is outside the initial page: the first 50 events are
    // the noise issues, and the target event is not among them.
    await gotoHydrated(page, "/activity")
    await expect(page.locator("[id^='activity-event-']")).toHaveCount(50)
    await expect(
      page.getByText("criou o documento", { exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Carregar mais" }),
    ).toBeVisible()

    // Link the old event through the dialog: it is not in the first 50
    // options, so load the next page and reopen the picker (the outside
    // click on the load button closes it).
    await gotoHydrated(page, artifactUrl)
    await page.getByRole("tab", { name: "Vínculos" }).click()
    await page
      .getByRole("button", { name: "Adicionar vínculo" })
      .first()
      .click()
    await page.getByRole("button", { name: "Vincular a" }).click()
    await page
      .getByRole("option", { name: "Evento de atividade", exact: true })
      .click()
    await page
      .getByRole("button", { name: "Evento de atividade", exact: true })
      .last()
      .click()
    const targetOption = page.getByRole("option", {
      name: /criou o documento/,
    })
    await expect(targetOption).toHaveCount(0)
    await page.getByRole("button", { name: "Carregar mais eventos" }).click()
    await page
      .getByRole("button", { name: "Evento de atividade", exact: true })
      .last()
      .click()
    await expect(targetOption).toBeVisible()
    await targetOption.click()
    await page.getByRole("button", { name: "Adicionar vínculo" }).last().click()
    const eventLink = page.getByRole("link", {
      name: "criou o documento",
      exact: true,
    })
    await expect(eventLink).toBeVisible()
    const eventHref = await eventLink.getAttribute("href")
    if (!eventHref) throw new Error("Activity event link has no href")
    const eventUrl = new URL(eventHref, page.url())
    const eventId = eventUrl.searchParams.get("event")
    if (!eventId) throw new Error("Activity event link has no event id")

    // The link keeps the actor filter (`actor=all`); the deep link loads the
    // old event and highlights it even though it is not in the first page.
    await eventLink.click()
    await expect(page).toHaveURL(eventUrl.toString())
    await expect(eventUrl.searchParams.get("actor")).toBe("all")
    const highlightedEvent = page.locator(`#activity-event-${eventId}`)
    await expect(highlightedEvent).toHaveClass(/bg-muted/)
    await expect(highlightedEvent).toContainText("criou o documento")
    await expect(page.getByText(title, { exact: true }).first()).toBeVisible()

    // Current contract: the actor filter is kept in the search and the event
    // param is cleared when the filter changes (route `updateSearch`).
    await page.getByRole("button", { name: "Autor", exact: true }).click()
    await page.getByRole("option", { name: "Pessoas", exact: true }).click()
    await expect(page).toHaveURL(/(?:\?|&)actor=human(?:&|$)/)
    await expect(new URL(page.url()).searchParams.get("event")).toBeNull()
    await expect(page.locator(`#activity-event-${eventId}`)).toHaveCount(0)
    await expect(
      page.getByText("criou a issue", { exact: true }).first(),
    ).toBeVisible()
  })
})

// T205447 / epic05 traceability T181826 finding 5: the project and
// initiative Documents surfaces had no E2E, and the recoverable version
// conflict (contract "outra pessoa ou agente salvou…") had no UI proof.
// Real UI commands only; the conflict uses two pages of the same browser
// context (same session, same account).
test("abas de documentos de projeto e iniciativa e conflito de versão recuperável na UI", async ({
  page,
}) => {
  test.setTimeout(60_000)
  await signUpWithWorkspace(page)

  // Sentinel: an unlinked document created through the real UI before any
  // project/initiative tab is visited. It exists in the workspace (checked
  // below via /documents), so a tab loader that dropped its
  // project/initiative filter would leak it into the linked-only list. The
  // absence is pinned by title, never by a global zero.
  const sentinelTitle = `Sentinela E2E ${Date.now()}`
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const sentinelDialog = page.getByRole("dialog", { name: "Novo documento" })
  await sentinelDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  await sentinelDialog
    .getByRole("textbox", { name: "Título" })
    .fill(sentinelTitle)
  await sentinelDialog
    .getByRole("button", { name: "Criar", exact: true })
    .click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  // …and it is visible in the workspace document list.
  await gotoHydrated(page, "/documents")
  await expect(
    page.getByRole("link", { name: sentinelTitle, exact: true }),
  ).toHaveCount(1)

  // --- Project Documents tab: empty state, create the already-linked
  // document from the tab, then navigate from the tab to the detail.
  await gotoHydrated(page, "/projects")
  // The create form opens behind the button in this baseline.
  await page.getByRole("button", { name: "Novo projeto" }).first().click()
  await page.locator("#create-project-name").fill("Projeto de documentos")
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  const projectUrl = page.url()

  await page.getByTestId("project-tab-documents").click()
  const projectDocs = page.getByTestId("project-documents")
  await expect(projectDocs).toBeVisible()
  await expect(projectDocs).toContainText("Nenhum documento ainda")

  const specTitle = `Spec E2E ${Date.now()}`
  await projectDocs
    .getByRole("button", { name: "Novo documento" })
    .first()
    .click()
  const createDialog = page.getByRole("dialog", { name: "Novo documento" })
  await createDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  await createDialog.getByRole("textbox", { name: "Título" }).fill(specTitle)
  await createDialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  const docUrl = page.url()

  // Back to the project: the tab lists the document with the project chip
  // (it was created already linked), and the row navigates to the detail.
  await gotoHydrated(page, projectUrl)
  await page.getByTestId("project-tab-documents").click()
  const specRow = projectDocs.getByRole("link", {
    name: specTitle,
    exact: true,
  })
  await expect(specRow).toBeVisible()
  await expect(
    projectDocs.getByText("Projeto de documentos", { exact: true }),
  ).toBeVisible()
  // …while the unlinked sentinel stays out of the project's linked list.
  await expect(
    projectDocs.getByRole("link", { name: sentinelTitle, exact: true }),
  ).toHaveCount(0)
  await specRow.click()
  await expect(page).toHaveURL(docUrl)

  // --- Initiative Documents section: the same proof.
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill("Iniciativa de documentos")
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  const initiativeUrl = page.url()

  const initiativeDocs = page.getByTestId("initiative-documents")
  await expect(initiativeDocs).toBeVisible()
  await expect(initiativeDocs).toContainText("Nenhum documento ainda")
  const retroTitle = `Retro E2E ${Date.now()}`
  await initiativeDocs
    .getByRole("button", { name: "Novo documento" })
    .first()
    .click()
  const retroDialog = page.getByRole("dialog", { name: "Novo documento" })
  await retroDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Retrospectiva", exact: true }).click()
  await retroDialog.getByRole("textbox", { name: "Título" }).fill(retroTitle)
  await retroDialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  const retroUrl = page.url()

  await gotoHydrated(page, initiativeUrl)
  const retroRow = initiativeDocs.getByRole("link", {
    name: retroTitle,
    exact: true,
  })
  await expect(retroRow).toBeVisible()
  // …and the sentinel (and the project's spec) stay out of the
  // initiative's linked list.
  await expect(
    initiativeDocs.getByRole("link", { name: sentinelTitle, exact: true }),
  ).toHaveCount(0)
  await retroRow.click()
  await expect(page).toHaveURL(retroUrl)

  // --- Version conflict: page A holds a stale copy of the body while
  // page B (same browser context, same session) saves a newer version.
  const pageB = await page.context().newPage()
  try {
    await gotoHydrated(page, docUrl)
    const editorA = page.getByTestId("artifact-editor")
    await editorA.getByRole("button", { name: "Editar", exact: true }).click()
    const bodyA = editorA.getByRole("textbox", {
      name: "Escreva em Markdown…",
    })
    await bodyA.fill("Edição da página A sobre a cópia antiga.")

    // Page B saves the newer version first.
    await gotoHydrated(pageB, docUrl)
    const editorB = pageB.getByTestId("artifact-editor")
    await editorB.getByRole("button", { name: "Editar", exact: true }).click()
    await editorB
      .getByRole("textbox", { name: "Escreva em Markdown…" })
      .fill("Edição da página B, versão mais nova.")
    await editorB.getByRole("button", { name: "Salvar", exact: true }).click()
    await expect(
      editorB.getByText("Edição da página B, versão mais nova.", {
        exact: true,
      }),
    ).toBeVisible()

    // Page A's save now conflicts: the translated warning shows, A's unsaved
    // text is preserved, and the editor stays alive.
    await editorA.getByRole("button", { name: "Salvar", exact: true }).click()
    await expect(editorA.getByRole("alert")).toHaveText(
      "Outra pessoa ou agente salvou uma versão mais nova. Recarregue para continuar.",
    )
    await expect(bodyA).toHaveValue("Edição da página A sobre a cópia antiga.")

    // The failed save created no version. Page A's own loader still holds
    // v1 (the save error only sets the alert, it does not invalidate the
    // router), so its version pickers — mounted only with 2+ versions —
    // are not mounted there yet; page B already invalidated its loader
    // when it saved v2, so the exact v1/v2 set (option order is
    // newest-first, compared as a set) is checked there.
    await pageB.getByRole("tab", { name: "Histórico" }).click()
    const historyStale = pageB.getByTestId("artifact-history")
    await historyStale
      .getByRole("button", { name: "Para", exact: true })
      .click()
    const optionsStale = pageB.getByRole("option", { name: /^v[1-9]+$/ })
    await expect(optionsStale).toHaveCount(2)
    expect((await optionsStale.allTextContents()).sort()).toEqual(["v1", "v2"])

    // Recovery: reload drops the conflict, shows the newer version, and A
    // can continue — the re-edit saves as v3.
    await page.reload()
    await page.locator("html[data-hydrated]").waitFor()
    const editorA2 = page.getByTestId("artifact-editor")
    await expect(
      editorA2.getByText("Edição da página B, versão mais nova.", {
        exact: true,
      }),
    ).toBeVisible()
    await expect(editorA2.getByRole("alert")).toHaveCount(0)
    await editorA2.getByRole("button", { name: "Editar", exact: true }).click()
    const bodyA2 = editorA2.getByRole("textbox", {
      name: "Escreva em Markdown…",
    })
    await bodyA2.fill("Edição da página A após o reload.")
    await editorA2.getByRole("button", { name: "Salvar", exact: true }).click()
    await expect(
      editorA2.getByText("Edição da página A após o reload.", { exact: true }),
    ).toBeVisible()

    // Exactly 3 versions in total (create, B's save, A's post-reload save):
    // the conflict duplicated nothing.
    await page.getByRole("tab", { name: "Histórico" }).click()
    const historyFinal = page.getByTestId("artifact-history")
    await historyFinal
      .getByRole("button", { name: "Para", exact: true })
      .click()
    const optionsFinal = page.getByRole("option", { name: /^v[1-9]+$/ })
    await expect(optionsFinal).toHaveCount(3)
    expect((await optionsFinal.allTextContents()).sort()).toEqual([
      "v1",
      "v2",
      "v3",
    ])
  } finally {
    await pageB.close()
  }

  // The conflict duplicated no document either: one row for the title.
  await gotoHydrated(page, "/documents")
  await expect(
    page.getByRole("link", { name: specTitle, exact: true }),
  ).toHaveCount(1)

  // …and no extra event: exactly two edits (B's save and A's post-reload
  // save) and three creations (the sentinel plus the two tab documents) in
  // the activity feed.
  await gotoHydrated(page, "/activity")
  await expect(
    page.getByText("editou o documento", { exact: true }),
  ).toHaveCount(2)
  await expect(
    page.getByText("criou o documento", { exact: true }),
  ).toHaveCount(3)
})

// T205447 / epic05 traceability T181826 finding 5(c): documents screens in
// the explicit English preference (cookie), following the auth-workspace
// flow — SSR lang, nav labels, tabs, history, and links. The browser locale
// stays pt-BR (the file-level test.use), so the cookie must win in SSR.
test("documentos em inglês: escolha explícita, SSR e rótulos de navegação, abas, histórico e vínculos", async ({
  page,
}) => {
  test.setTimeout(60_000)
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/settings/preferences")
  await chooseOption(page.getByRole("combobox", { name: "Idioma" }), "English")
  await expect(page.locator("html")).toHaveAttribute("lang", "en")

  // SSR: a fresh full document request is already translated server-side
  // even with a pt-BR browser signal — the explicit cookie wins.
  const response = await page.request.get("/documents", {
    headers: { "accept-language": "pt-BR,pt;q=0.9" },
  })
  expect(response.status()).toBe(200)
  const html = await response.text()
  expect(html).toContain('lang="en"')
  expect(html).toContain("No documents yet")
  expect(html).not.toContain("Nenhum documento ainda")

  await gotoHydrated(page, "/documents")
  await expect(page.locator("html")).toHaveAttribute("lang", "en")
  // Nav: the sidebar entry is the translated label.
  await expect(
    page
      .locator('[data-slot="sidebar"]')
      .first()
      .getByRole("link", { name: "Documents", exact: true }),
  ).toBeVisible()

  // Create through the translated dialog.
  await page.getByRole("button", { name: "New document" }).first().click()
  const createDialog = page.getByRole("dialog", { name: "New document" })
  await createDialog.getByRole("button", { name: "Type" }).click()
  await page.getByRole("option", { name: "Spec", exact: true }).click()
  const title = `Spec EN ${Date.now()}`
  await createDialog.getByRole("textbox", { name: "Title" }).fill(title)
  await createDialog
    .getByRole("button", { name: "Create", exact: true })
    .click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()

  // Tabs and the version row are translated.
  await expect(page.getByRole("tab", { name: "History" })).toBeVisible()
  await expect(page.getByRole("tab", { name: "Links" })).toBeVisible()
  await page.getByRole("tab", { name: "History" }).click()
  await expect(
    page.getByTestId("artifact-history").getByText("v1 by Autora"),
  ).toBeVisible()

  // Links: the same masking flow, in English.
  await page.getByRole("tab", { name: "Links" }).click()
  await page.getByRole("button", { name: "Add link" }).first().click()
  await page.getByRole("button", { name: "Link to" }).click()
  await page.getByRole("option", { name: "External link", exact: true }).click()
  await page
    .getByRole("textbox", { name: "URL" })
    .fill("https://example.com/docs?token=segredo")
  await page.getByRole("button", { name: "Add link" }).last().click()
  const safeLink = page.getByRole("link", { name: /token=REDACTED/ })
  await expect(safeLink).toHaveAttribute(
    "href",
    "https://example.com/docs?token=REDACTED",
  )
  await expect(page.locator("body")).not.toContainText("segredo")
})

// DJA-184: a document past the 20k read window tells the reader that part of
// the content is not displayed and reveals the last part through an explicit
// action. SSR and the first render stay at the 20k window; the raw body may
// sit in the loader payload, so the assertions are on the rendered DOM.
test("documento acima de 20k avisa conteúdo oculto e revela a cauda por ação explícita", async ({
  page,
}) => {
  test.setTimeout(60_000)
  await signUpWithWorkspace(page)
  await gotoHydrated(page, "/documents")

  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const createDialog = page.getByRole("dialog", { name: "Novo documento" })
  await createDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  const title = `Longo E2E ${Date.now()}`
  await createDialog.getByRole("textbox", { name: "Título" }).fill(title)
  await createDialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)

  const tail = "TRECHO-FINAL-184"
  // The body sits near the admitted ceiling (~194k, still under the 200k
  // cap): an unspaced 21k run that cannot wrap on its own, a ~172800-
  // character paragraph, the link pair and the tail, which is a paragraph
  // of its own so the exact-text locator matches its rendered <p>.
  const longBody = [
    "# Documento longo",
    "",
    "a".repeat(21_000),
    "",
    "conteúdo completo ".repeat(9_600),
    "",
    "Fim com [seguro](https://example.com/longo) e [inseguro](javascript:alert(1))",
    "",
    tail,
  ].join("\n")
  // The fixture must stay under the expanded ceiling, so the widened window
  // admits the whole source and the tail is provable after the click.
  expect(longBody.length).toBeLessThanOrEqual(200_000)

  await page.getByRole("button", { name: "Editar", exact: true }).click()
  const bodyEditor = page.getByRole("textbox", {
    name: "Escreva em Markdown…",
  })
  await bodyEditor.fill(longBody)
  await page.getByRole("button", { name: "Salvar", exact: true }).click()

  // Read view: the initial 20k window with the warning and the action — the
  // tail is absent from the rendered DOM and no unsafe link is a link.
  const warning = page.getByRole("status").filter({
    hasText: "Parte do conteúdo ainda não está exibida.",
  })
  // The reproduced overflow, measured on the Markdown element itself: the
  // wrapper must never scroll horizontally, unspaced run included.
  const markdown = page
    .getByTestId("artifact-editor")
    .locator('[data-slot="markdown"]')
  const wrapsWithinAvailableWidth = () =>
    expect
      .poll(async () =>
        markdown.first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      )
      .toBe(true)
  await expect(warning).toBeVisible()
  await expect(page.getByText(tail, { exact: true })).toHaveCount(0)
  await expect(page.locator('a[href="javascript:alert(1)"]')).toHaveCount(0)
  await wrapsWithinAvailableWidth()

  // The action is live after hydration and widens the window.
  const expand = page.getByRole("button", {
    name: "Mostrar conteúdo completo",
  })
  await expect(expand).toBeEnabled()
  await expand.click()
  await expect(page.getByText(tail, { exact: true })).toBeVisible()
  await expect(warning).toHaveCount(0)
  await expect(page.locator('a[href="javascript:alert(1)"]')).toHaveCount(0)
  await expect(page.getByRole("link", { name: "seguro" })).toHaveAttribute(
    "href",
    "https://example.com/longo",
  )
  // The widened window (~194k) must wrap just as well.
  await wrapsWithinAvailableWidth()

  // SSR round trip: the persisted body loads back at the initial window —
  // no expansion is inherited.
  await page.reload()
  await page.locator("html[data-hydrated]").waitFor()
  await expect(warning).toBeVisible()
  await expect(page.getByText(tail, { exact: true })).toHaveCount(0)
  await expand.click()
  await expect(page.getByText(tail, { exact: true })).toBeVisible()

  // Preview tab: the same contract on the in-flight source.
  await page.getByRole("button", { name: "Editar", exact: true }).click()
  await page.getByRole("tab", { name: "Prévia" }).click()
  await expect(warning).toBeVisible()
  await expect(page.getByText(tail, { exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "Mostrar conteúdo completo" }).click()
  await expect(page.getByText(tail, { exact: true })).toBeVisible()

  // The preview panel unmounts the edit panel, so the value is only readable
  // back on the Editar tab: the textarea is mounted again and still holds
  // the full body (persistence).
  await page.getByRole("tab", { name: "Editar", exact: true }).click()
  await expect(bodyEditor).toHaveValue(longBody)

  // A new (short) source starts at the default window: no warning, no action.
  const shortBody = "Corpo curto após a expansão."
  await bodyEditor.fill(shortBody)
  await page.getByRole("button", { name: "Salvar", exact: true }).click()
  await expect(page.getByText(shortBody, { exact: true })).toBeVisible()
  await expect(warning).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Mostrar conteúdo completo" }),
  ).toHaveCount(0)
})
