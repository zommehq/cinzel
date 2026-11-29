import { expect, type Page, test } from "@playwright/test"

const password = "Cinzel#2026!"

test.use({ locale: "pt-BR" })

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `assistant-floating-${suffix}@example.com`
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora IA")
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
    .fill("Workspace IA E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByTestId("header-new-issue").click()
  await page.getByRole("textbox", { name: "Título" }).fill(title)
  await page.getByRole("button", { exact: true, name: "Criar" }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** The panel keeps a 16px gap from the viewport edge. */
const PANEL_MARGIN_PX = 16

/** The panel sits at the bottom right, above the app footer. */
async function expectPanelAtBottomRight(page: Page) {
  const viewport = page.viewportSize()
  const box = await page.getByTestId("assistant-panel").boundingBox()
  const footerBox = await page.getByTestId("app-footer").boundingBox()
  if (!viewport || !box || !footerBox) throw new Error("no panel box")
  expect(box.x + box.width, "panel right edge").toBe(
    viewport.width - PANEL_MARGIN_PX,
  )
  expect(box.y + box.height, "panel bottom edge").toBe(footerBox.y - 10)
}

function panel(page: Page) {
  return page.getByRole("dialog", { name: "Assistente de IA" })
}

interface ExpectedAssistantContext {
  id: string | null
  type: "artifact" | "initiative" | "issue" | "none" | "project"
}

async function expectPromptContext(
  page: Page,
  context: ExpectedAssistantContext,
  prompt: string,
) {
  const dialog = panel(page)
  await dialog
    .getByRole("textbox", { name: "O que você precisa?" })
    .fill(prompt)
  const requestPromise = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/ai/chat",
  )
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/ai/chat",
  )
  await dialog.getByRole("button", { exact: true, name: "Enviar" }).click()
  const request = await requestPromise
  expect(request.postDataJSON().forwardedProps.contexts).toEqual(
    context.type === "none" ? [] : [context],
  )
  const response = await responsePromise
  expect(response.ok(), "the selected context is accepted by the server").toBe(
    true,
  )
  await expect(
    dialog.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  await expect(dialog.getByTestId("assistant-draft").first()).toBeVisible()
}

test("✨ do header: abre e fecha o popover; clique fora não fecha; Esc só com foco dentro", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const askAi = page.getByRole("button", { exact: true, name: "Pedir à IA" })
  const dialog = panel(page)

  // The header trigger is always available; the panel mounts on first open.
  await expect(askAi).toBeVisible()
  await expect(dialog).not.toBeAttached()

  await askAi.click()
  await expect(dialog).toBeVisible()
  await expect(askAi).toHaveAttribute("aria-expanded", "true")

  // Non-modal: a click on the page content does not close it.
  await page.locator("main").click({ position: { x: 8, y: 8 } })
  await expect(dialog).toBeVisible()

  // The header trigger toggles and regains focus when the panel closes.
  await askAi.click()
  await expect(dialog).not.toBeAttached()
  await expect(askAi).toBeFocused()
  await expect(askAi).toHaveAttribute("aria-expanded", "false")

  // Re-open; focus outside → Escape does not close it.
  await askAi.click()
  await expect(dialog).toBeVisible()
  await page.locator("main").click({ position: { x: 8, y: 8 } })
  await page.keyboard.press("Escape")
  await expect(dialog).toBeVisible()

  // Focus inside → Escape closes it and returns focus to the header trigger.
  await page.getByTestId("assistant-panel").focus()
  await page.keyboard.press("Escape")
  await expect(dialog).not.toBeAttached()
  await expect(askAi).toBeFocused()
})

for (const destination of ["projects", "assistant"]) {
  test(`foco ao fechar: acionador conectado e fallback em /${destination} após navegar`, async ({
    page,
  }) => {
    test.setTimeout(120_000)
    await page.addInitScript(() => {
      const focus = HTMLElement.prototype.focus
      HTMLElement.prototype.focus = function (
        this: HTMLElement,
        options?: FocusOptions,
      ) {
        if (!this.isConnected)
          document.documentElement.dataset.disconnectedFocus = "true"
        focus.call(this, options)
      }
    })
    await signUpWithWorkspace(page)
    const header = page.locator('[data-slot="page-header"]')
    const askAi = header.getByRole("button", {
      exact: true,
      name: "Pedir à IA",
    })
    const opener = await askAi.elementHandle()
    if (!opener) throw new Error("The issue list has no assistant trigger")

    // Control: the opener is still mounted when closing on the same page.
    await askAi.click()
    await expect(panel(page)).toBeVisible()
    await page.getByTestId("assistant-panel").focus()
    await page.keyboard.press("Escape")
    await expect(panel(page)).not.toBeAttached()
    expect(await opener.evaluate((element) => element.isConnected)).toBe(true)
    await expect(askAi).toBeFocused()

    await askAi.click()
    await expect(panel(page)).toBeVisible()
    await page.getByTestId(`sidebar-page-${destination}`).click()
    await expect(page).toHaveURL(new RegExp(`/${destination}$`))
    await expect(header.getByRole("heading")).toHaveText(
      destination === "projects" ? "Projetos" : "Assistente",
    )
    await expect
      .poll(() => opener.evaluate((element) => element.isConnected))
      .toBe(false)
    await expect(panel(page)).toBeVisible()
    if (destination === "assistant") await expect(askAi).toHaveCount(0)

    await page.getByTestId("assistant-panel").focus()
    await page.keyboard.press("Escape")
    await expect(panel(page)).not.toBeAttached()
    const target =
      destination === "projects"
        ? askAi
        : page.locator('main[data-slot="sidebar-inset"]')
    await expect.soft(target).toBeFocused()
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-disconnected-focus",
    )
    await opener.dispose()
  })
}

test("o popover cabe no viewport em 1024 e 1440", async ({ page }) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const dialog = panel(page)
  const body = page.getByTestId("assistant-panel")
  for (const [width, height] of [
    [1024, 768],
    [1440, 900],
  ] as const) {
    await page.setViewportSize({ width, height })
    await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
    await expect(dialog).toBeVisible()
    const box = await body.boundingBox()
    expect(box, `bounding box at ${width}px`).not.toBeNull()
    if (!box) throw new Error(`no bounding box at ${width}px`)
    expect(box.x, "left edge").toBeGreaterThanOrEqual(0)
    expect(box.y, "top edge").toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, "right edge").toBeLessThanOrEqual(width)
    expect(box.y + box.height, "bottom edge").toBeLessThanOrEqual(height)
    await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
    await expect(dialog).not.toBeAttached()
  }
})

test("o popover não cobre a barra lateral larga num viewport de 780px", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const sidebar = page.locator('[data-slot="sidebar-container"]')
  const handle = sidebar.getByRole("separator", {
    name: "Redimensionar barra lateral",
  })
  const handleBox = await handle.boundingBox()
  if (!handleBox) throw new Error("Sidebar resize handle is not visible")
  const startX = handleBox.x + handleBox.width / 2
  const startY = handleBox.y + 100
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX + 400, startY, { steps: 6 })
  await page.mouse.up()
  await expect(handle).toHaveAttribute("aria-valuenow", "400")

  await page.setViewportSize({ width: 780, height: 800 })
  await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
  await expect(panel(page)).toBeVisible()
  const sidebarBox = await sidebar.boundingBox()
  const box = await page.getByTestId("assistant-panel").boundingBox()
  if (!sidebarBox || !box) throw new Error("no bounding box at 780px")
  expect(sidebarBox.width, "sidebar width").toBe(400)
  expect(box.x, "panel left edge vs sidebar right edge").toBeGreaterThanOrEqual(
    sidebarBox.x + sidebarBox.width,
  )
  expect(box.x + box.width, "right edge").toBe(780 - PANEL_MARGIN_PX)
  expect(box.width, "narrowed beside the sidebar").toBeLessThan(400)
})

test("conversa sobrevive à navegação; nova conversa e lista de conversas", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createIssue(page, `Issue conversa ${Date.now()}`)
  const dialog = panel(page)
  await page.getByRole("button", { name: "Pedir à IA" }).click()
  await expect(dialog).toBeVisible()

  // Send one prompt: the fake provider answers with the deterministic text.
  const prompt = page.getByRole("textbox", { name: "O que você precisa?" })
  await prompt.fill(`Resumo da conversa ${Date.now()}`)
  await page.getByRole("button", { exact: true, name: "Enviar" }).click()
  await expect(
    dialog.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
  await expect(dialog.getByTestId("assistant-draft").first()).toBeVisible()

  // In-app navigation keeps the panel and the conversation mounted.
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(dialog).toBeVisible()
  await expect(
    dialog.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()

  // The conversations list shows the run; the active row is marked.
  await page.getByTestId("assistant-threads-toggle").click()
  const threads = page.getByTestId("assistant-threads")
  await expect(threads).toBeVisible()
  await expect(
    threads.getByRole("button", { name: /Resumo da conversa/ }),
  ).toBeVisible()

  // "Nova conversa" returns to the empty conversation and clears the draft.
  await page.getByTestId("assistant-new-conversation").click()
  await expect(page.getByTestId("assistant-empty-state")).toBeVisible()
  await expect(prompt).toHaveValue("")

  // Picking the conversation restores its run (user + AI bubbles).
  await page.getByTestId("assistant-threads-toggle").click()
  await expect(threads).toBeVisible()
  await threads.getByRole("button", { name: /Resumo da conversa/ }).click()
  await expect(
    dialog.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()

  // The restored conversation shows the draft card again: the review
  // surface follows the restored run, not only the live one.
  await expect(dialog.getByTestId("assistant-draft").first()).toBeVisible()

  // The Back button closes the list (it is not the load-more toggle).
  await page.getByTestId("assistant-threads-toggle").click()
  await expect(threads).toBeVisible()
  await threads.getByRole("button", { name: "Voltar" }).click()
  await expect(threads).not.toBeVisible()
  await expect(
    dialog.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible()
})

test("dois composers: o painel e a página /assistant convivem com ids próprios", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createIssue(page, `Tela cheia ${Date.now()}`)
  const dialog = panel(page)
  await page.getByRole("button", { name: "Pedir à IA" }).click()
  await expect(dialog).toBeVisible()

  // The sidebar link navigates to /assistant while the panel stays open,
  // so two AssistantChat instances are mounted at once.
  await page.getByRole("link", { name: "Assistente" }).first().click()
  await expect(page).toHaveURL(/\/assistant/)
  await expect(dialog).toBeVisible()
  await expect(
    page
      .locator('[data-slot="page-header"]')
      .getByRole("button", { name: "Pedir à IA" }),
  ).toHaveCount(0)

  const textareas = page.getByTestId("assistant-prompt")
  await expect(textareas).toHaveCount(2)
  const ids: string[] = []
  for (let index = 0; index < 2; index += 1) {
    const id = await textareas.nth(index).getAttribute("id")
    expect(id, "every composer has an id").toBeTruthy()
    ids.push(id as string)
  }
  expect(new Set(ids).size, "the ids are distinct per instance").toBe(2)

  // Each composer is reachable by its own aria-label and no other.
  const labeled = page.getByRole("textbox", { name: "O que você precisa?" })
  await expect(labeled).toHaveCount(2)
})

test("issue na lixeira: a recusa do servidor chega traduzida no painel", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const title = `Lixeira ${Date.now()}`
  await createIssue(page, title)
  const issueUrl = page.url()

  await page.getByTestId("issue-trash-start").click()
  await page.getByTestId("issue-trash-confirm").click()
  await expect(page).toHaveURL(/\/issues$/)

  await gotoHydrated(page, issueUrl)
  await expect(page.getByTestId("issue-trash-banner")).toBeVisible()
  const dialog = panel(page)
  await page.getByTestId("issue-ask-ai").click()
  await expect(dialog).toBeVisible()

  const prompt = page.getByRole("textbox", { name: "O que você precisa?" })
  await expect(prompt).toBeVisible()
  await prompt.fill(`Resumo ${Date.now()}`)
  await page.getByRole("button", { exact: true, name: "Enviar" }).click()

  await expect(
    dialog.getByRole("alert").getByText("Essa issue está na lixeira"),
  ).toBeVisible()
  await expect(
    dialog.getByText("Algo deu errado", { exact: true }),
  ).not.toBeVisible()
})

test("contexto A→B: o gatilho da página troca o chip inicial do painel", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const titleA = `Contexto A ${Date.now()}`
  const titleB = `Contexto B ${Date.now()}`
  await createIssue(page, titleA)
  const urlA = page.url()

  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await createIssue(page, titleB)
  const urlB = page.url()

  // Open the panel on A, with A's context.
  await gotoHydrated(page, urlA)
  const dialog = panel(page)
  await page.getByTestId("issue-ask-ai").click()
  await expect(dialog).toBeVisible()
  const chips = dialog.getByTestId("assistant-context-chip")
  await expect(chips.filter({ hasText: titleA })).toBeVisible()

  // In-app navigation to B: the panel persists with A until B's trigger.
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.getByRole("link", { name: titleB }).click()
  await expect(page).toHaveURL(urlB)
  await expect(dialog).toBeVisible()

  await page.getByTestId("issue-ask-ai").click()

  // The initial chip switched to B and A was removed.
  await expect(chips.filter({ hasText: titleB })).toBeVisible()
  await expect(chips.filter({ hasText: titleA })).toHaveCount(0)
})

/** The header trigger toggles the current record and re-targets another record. */
test("gatilho contextual: segundo clique fecha; troca de registro re-aponta; header fecha", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  // Both records exist before the panel opens: `createIssue` does a full
  // page load, and a full page load starts the panel closed — so every
  // navigation with the panel open below is in-app (client side).
  const titleA = `Contextual A ${Date.now()}`
  await createIssue(page, titleA)
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  const titleB = `Contextual B ${Date.now()}`
  await createIssue(page, titleB)
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  const dialog = panel(page)
  const chips = dialog.getByTestId("assistant-context-chip")

  // In-app navigation to A, then the contextual trigger: the panel opens
  // with A's context.
  await page.getByRole("link", { name: titleA }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await page.getByTestId("issue-ask-ai").click()
  await expect(dialog).toBeVisible()
  await expect(chips.filter({ hasText: titleA })).toBeVisible()

  const askAi = page.getByTestId("issue-ask-ai")
  await expect(askAi).toHaveAttribute("aria-expanded", "true")

  // Second click on the same record toggles the panel closed; the next one
  // re-opens it, still in A's context.
  await askAi.click()
  await expect(dialog).not.toBeAttached()
  await expect(askAi).toHaveAttribute("aria-expanded", "false")
  await askAi.click()
  await expect(dialog).toBeVisible()
  await expect(chips.filter({ hasText: titleA })).toBeVisible()

  // In-app navigation to B with the panel open: it persists with A's
  // context until B's contextual trigger re-targets the panel.
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.getByRole("link", { name: titleB }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(dialog).toBeVisible()
  // On B the trigger is not expanded (the panel runs in A's context), and
  // clicking it re-targets the context to B instead of closing.
  await expect(page.getByTestId("issue-ask-ai")).toHaveAttribute(
    "aria-expanded",
    "false",
  )
  await page.getByTestId("issue-ask-ai").click()
  await expect(dialog).toBeVisible()
  await expect(chips.filter({ hasText: titleB })).toBeVisible()
  await expect(chips.filter({ hasText: titleA })).toHaveCount(0)

  // The current header trigger closes the panel and regains focus.
  await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
  await expect(dialog).not.toBeAttached()
  await expect(
    page.getByRole("button", { exact: true, name: "Pedir à IA" }),
  ).toBeFocused()
})

/**
 * Pin "troque a ordem dos icons" (operator capture `d9058e36`, pin
 * `20ae59af`): the panel header shows the Nova conversa button to the left
 * of the Conversas button, and each control keeps its own function.
 */
test("header do painel: Nova conversa à esquerda de Conversas, com as funções preservadas", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const dialog = panel(page)

  await page.getByRole("button", { exact: true, name: "Pedir à IA" }).click()
  await expect(dialog).toBeVisible()
  const header = page.getByTestId("assistant-panel").locator("header").first()
  const newConversation = header.getByTestId("assistant-new-conversation")
  const threadsToggle = header.getByTestId("assistant-threads-toggle")
  await expect(newConversation).toBeVisible()
  await expect(threadsToggle).toBeVisible()

  // Observable order: the header is a plain `flex` row, so the DOM sequence
  // of the two controls is the visual one; the horizontal boxes agree too.
  const order = await header.evaluate((el) =>
    [...el.querySelectorAll("[data-testid]")].map(
      (el) => el.getAttribute("data-testid") ?? "",
    ),
  )
  expect(order.indexOf("assistant-new-conversation")).toBeGreaterThanOrEqual(0)
  expect(order.indexOf("assistant-new-conversation")).toBeLessThan(
    order.indexOf("assistant-threads-toggle"),
  )
  const newBox = await newConversation.boundingBox()
  const threadsBox = await threadsToggle.boundingBox()
  expect(newBox, "new-conversation box").not.toBeNull()
  expect(threadsBox, "threads-toggle box").not.toBeNull()
  if (newBox && threadsBox)
    expect(
      newBox.x + newBox.width,
      "left of the conversations button",
    ).toBeLessThanOrEqual(threadsBox.x)

  // Each control keeps its own function. "Nova conversa" keeps the panel on
  // the empty conversation (composer still there).
  const prompt = page.getByRole("textbox", { name: "O que você precisa?" })
  await prompt.fill("Rascunho anterior à nova conversa")
  await newConversation.click()
  await expect(dialog).toBeVisible()
  await expect(prompt).toHaveValue("")
  await expect(page.getByTestId("assistant-empty-state")).toBeVisible()
  await expect(
    page.getByRole("textbox", { name: "O que você precisa?" }),
  ).toBeVisible()
  // "Conversas" toggles the conversations list open and closed.
  const threads = page.getByTestId("assistant-threads")
  await threadsToggle.click()
  await expect(threads).toBeVisible()
  await threadsToggle.click()
  await expect(threads).not.toBeVisible()
})

test("contexto por @: Escape fecha o popup e mantém a consulta no composer", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createIssue(page, `Contexto A ${Date.now()}`)
  await createIssue(page, `Contexto B ${Date.now()}`)
  await page.getByRole("button", { name: "Pedir à IA" }).click()
  const dialog = panel(page)
  const prompt = dialog.getByTestId("assistant-prompt")
  const popup = dialog.getByTestId("assistant-context-popup")
  for (let round = 0; round < 3; round++) {
    await prompt.fill("@")
    await expect(popup).toBeVisible()
    await prompt.press("Escape")
    await expect(popup).not.toBeVisible()
    await expect(prompt).toHaveValue("@")
    await prompt.fill("")
  }
})

/**
 * Operator pins 2 and 3: the header's ✨ shows the open state through
 * `aria-expanded`, a second click closes the panel, and the panel sits at the
 * bottom right whenever the header's ✨ opens it.
 */
test("✨ do header: aria-expanded, segundo clique fecha e painel à direita", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  await signUpWithWorkspace(page)
  await createIssue(page, `Painel à direita ${Date.now()}`)
  const dialog = panel(page)
  const askAi = page.getByTestId("issue-ask-ai")
  await expect(askAi).toHaveAttribute("aria-expanded", "false")

  await askAi.click()
  await expect(dialog).toBeVisible()
  await expect(askAi).toHaveAttribute("aria-expanded", "true")
  await expectPanelAtBottomRight(page)
  // Open state: light primary background and the primary color.
  const primary = await page.evaluate(() => {
    const probe = document.createElement("span")
    probe.style.color = "var(--primary)"
    document.body.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  })
  await page.mouse.move(0, 0)
  await expect(askAi).toHaveCSS("color", primary)

  await askAi.click()
  await expect(dialog).not.toBeAttached()
  await expect(askAi).toHaveAttribute("aria-expanded", "false")
  await expect(askAi).not.toHaveCSS("color", primary)

  await expect(askAi).toBeFocused()
  await askAi.click()
  await expect(dialog).toBeVisible()
  await expectPanelAtBottomRight(page)
  await page.mouse.move(0, 0)
  await expect(askAi).toHaveCSS("color", primary)
  await askAi.click()
  await expect(dialog).not.toBeAttached()
})

test("pins do assistente: headers gerais sempre oferecem ✨ e alternam sem contexto", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)
  const dialog = panel(page)
  const header = page.locator('[data-slot="page-header"]')
  const askAi = header.getByRole("button", { exact: true, name: "Pedir à IA" })

  for (const path of ["/issues", "/projects", "/inbox", "/my-issues"]) {
    await gotoHydrated(page, path)
    await expect(askAi, path).toBeVisible()
    await expect(dialog).not.toBeAttached()
    await askAi.click()
    await expect(dialog).toBeVisible()
    await expect(askAi).toHaveAttribute("aria-expanded", "true")
    await expect(dialog.getByTestId("assistant-context-chip")).toHaveCount(0)
    await expectPromptContext(
      page,
      { id: null, type: "none" },
      `Contexto geral ${path} ${Date.now()}`,
    )
    await askAi.click()
    await expect(dialog).not.toBeAttached()
    await expect(askAi).toHaveAttribute("aria-expanded", "false")
    await expect(askAi).toBeFocused()
  }

  await gotoHydrated(page, "/issues")
  await page.getByTestId("save-view-trigger").click()
  const saveDialog = page.getByRole("dialog", { name: /Salvar/ })
  const viewName = `View IA ${Date.now()}`
  await saveDialog.getByRole("textbox", { name: "Nome" }).fill(viewName)
  await saveDialog.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: viewName })).toBeVisible()
  await expect(askAi).toBeVisible()
  await askAi.click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByTestId("assistant-context-chip")).toHaveCount(0)
  await expectPromptContext(
    page,
    { id: null, type: "none" },
    `Contexto geral ${viewName}`,
  )
  await askAi.click()
  await expect(dialog).not.toBeAttached()
  await expect(askAi).toBeFocused()
})

test("pins do assistente: headers de registros mantêm contexto de issue, projeto, documento e iniciativa", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)
  const dialog = panel(page)
  const askAi = page.locator('[data-slot="page-header"]').getByRole("button", {
    exact: true,
    name: "Pedir à IA",
  })
  const expectRecordContext = async (
    name: string,
    type: ExpectedAssistantContext["type"],
  ) => {
    await expect(askAi).toBeVisible()
    await askAi.click()
    await expect(dialog).toBeVisible()
    await expect(
      dialog.getByTestId("assistant-context-chip").filter({ hasText: name }),
    ).toBeVisible()
    const id = new URL(page.url()).pathname.split("/").at(-1)
    if (!id) throw new Error("Record URL has no id")
    await expectPromptContext(page, { id, type }, `Contexto de ${name}`)
    await askAi.click()
    await expect(dialog).not.toBeAttached()
    await expect(askAi).toBeFocused()
  }

  const issueName = `Issue contexto ${Date.now()}`
  await createIssue(page, issueName)
  await expect(
    page.getByRole("textbox", { name: "Título da issue" }),
  ).toHaveValue(issueName)
  await expectRecordContext(issueName, "issue")

  const projectName = `Projeto contexto ${Date.now()}`
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(projectName)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: projectName })).toBeVisible()
  await expectRecordContext(projectName, "project")

  const documentName = `Documento contexto ${Date.now()}`
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const documentDialog = page.getByRole("dialog", { name: "Novo documento" })
  await documentDialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { exact: true, name: "Especificação" }).click()
  await documentDialog
    .getByRole("textbox", { name: "Título" })
    .fill(documentName)
  await documentDialog
    .getByRole("button", { exact: true, name: "Criar" })
    .click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: documentName })).toBeVisible()
  await expectRecordContext(documentName, "artifact")

  const initiativeName = `Iniciativa contexto ${Date.now()}`
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  await page.getByTestId("initiative-name").fill(initiativeName)
  await page.getByTestId("initiative-create-submit").click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/)
  await expect(
    page.getByRole("heading", { name: initiativeName }),
  ).toBeVisible()
  await expectRecordContext(initiativeName, "initiative")
})

test("pins do assistente: ✨ mede 28px, sem overflow, claro e escuro em 1440 e 390", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)
  const header = page.locator('[data-slot="page-header"]')
  const askAi = header.getByRole("button", { exact: true, name: "Pedir à IA" })
  const dialog = panel(page)

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await expect(page.locator("html")).toHaveClass(
      scheme === "dark" ? /dark/ : /^(?!.*\bdark\b)/,
    )
    for (const viewport of [
      { height: 900, width: 1440 },
      { height: 844, width: 390 },
    ]) {
      await page.setViewportSize(viewport)
      await expect(askAi).toBeVisible()
      const box = await askAi.boundingBox()
      if (!box) throw new Error("Header trigger has no bounding box")
      expect(box.width).toBe(28)
      expect(box.height).toBe(28)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
      expect(
        await header.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true)
      // Viewport changes also reposition the focused trigger's tooltip.
      await expect
        .poll(() =>
          page.evaluate(() =>
            Math.max(
              0,
              document.documentElement.scrollWidth - window.innerWidth,
            ),
          ),
        )
        .toBe(0)
      await page.screenshot({
        path: testInfo.outputPath(
          `assistant-header-${scheme}-${viewport.width}.png`,
        ),
      })

      await askAi.click()
      await expect(dialog).toBeVisible()
      if (viewport.width >= 640) {
        await expectPanelAtBottomRight(page)
      } else {
        const panelBox = await page.getByTestId("assistant-panel").boundingBox()
        if (!panelBox) throw new Error("Mobile panel has no bounding box")
        expect(panelBox).toEqual({ x: 0, y: 0, ...viewport })
      }
      await page.screenshot({
        path: testInfo.outputPath(
          `assistant-panel-${scheme}-${viewport.width}.png`,
        ),
      })
      // The mobile panel covers its opener, so Escape closes both layouts.
      await page.getByTestId("assistant-panel").focus()
      await page.keyboard.press("Escape")
      await expect(dialog).not.toBeAttached()
      await expect(askAi).toBeFocused()
    }
  }
})
