import { expect, type Page, type Route, test } from "@playwright/test"

const password = "cinzel-dev-password"

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path, { waitUntil: "domcontentloaded" })
  await page.locator("html[data-hydrated]").waitFor()
}

async function waitForProjectSave(page: Page) {
  await expect(page.locator("[data-project-detail]")).toHaveAttribute(
    "data-saving",
    "false",
  )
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
    .fill("Acme Updates Workspace")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

async function createProject(page: Page, name: string) {
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  await page.getByRole("textbox", { name: "Nome" }).fill(name)
  await page.locator("#create-project-status").click()
  await page.getByRole("option", { exact: true, name: "Em andamento" }).click()
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/)
}

/** Matches the `/_serverFn/<id>` call of one server function by its name. */
function isServerFnCall(name: string) {
  return (url: URL) => {
    if (!url.pathname.startsWith("/_serverFn/")) return false
    const id = url.pathname.split("/")[2] ?? ""
    return Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64")
      .toString("utf8")
      .includes(name)
  }
}

/**
 * Pulls one string field out of a TanStack Start server-function response:
 * the envelope keeps keys (`k`) and values (`v`) in parallel slots, so a
 * plain `"field":"value"` regex never matches the serialized body.
 */
function fieldFromServerFnResponse(text: string, field: string): string | null {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return null
  }
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (Array.isArray(node)) {
      stack.push(...node)
      continue
    }
    if (!node || typeof node !== "object") continue
    const record = node as Record<string, unknown>
    for (const value of Object.values(record)) stack.push(value)
    const keys = record.k
    const values = record.v
    if (!Array.isArray(keys) || !Array.isArray(values)) continue
    const index = keys.indexOf(field)
    if (index < 0) continue
    const slot = values[index] as { s?: unknown } | undefined
    if (typeof slot?.s === "string") return slot.s
  }
  return null
}

async function postUpdate(page: Page, input: { body: string; health: string }) {
  await page.locator("#post-update-button").click()
  await page.locator("#project-update-health").click()
  await page.getByRole("option", { exact: true, name: input.health }).click()
  await page.locator("#project-update-body").fill(input.body)
  await page.locator("#project-update-submit").click()
  await expect(page.locator("[data-project-update-composer]")).toHaveCount(0)
}

test("publicar update muda o health no detalhe e na lista", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Search Relevance")

  // Before the first update the project reads "no update" everywhere.
  const latest = page.locator("[data-latest-update]")
  await expect(latest.locator("[data-health-state='none']")).toBeVisible()
  await expect(latest.getByText("Nenhum update publicado ainda.")).toBeVisible()
  await expect(page.locator("[data-updates]")).toContainText("Updates (0)")

  // The composer refuses an empty body before any request.
  await page.locator("#post-update-button").click()
  await expect(page.locator("#project-update-submit")).toBeDisabled()
  await page.getByRole("button", { name: "Cancelar" }).click()
  await expect(page.locator("[data-project-update-composer]")).toHaveCount(0)

  await postUpdate(page, {
    body: "Ranking model shipped to 10% of traffic.",
    health: "Em risco",
  })

  // Header badge (with age) and the row badge both carry the state.
  await expect(latest.locator("[data-health-state='at_risk']")).toHaveCount(2)
  await expect(latest).toContainText("Em risco · 0d")
  await expect(latest).toContainText("Piloto")
  await expect(latest).toContainText("Ranking model shipped to 10% of traffic.")
  await expect(page.locator("[data-updates]")).toContainText("Updates (1)")
  // The property sidebar mirrors the derived health and has no editor.
  await expect(page.locator("#project-health")).toHaveCount(0)
  await expect(
    page.locator("aside [data-health-state='at_risk']"),
  ).toBeVisible()

  // A second update becomes the latest; the feed keeps both, newest first.
  await postUpdate(page, {
    body: "Rollout at 100%, latency within budget.",
    health: "No caminho",
  })
  await expect(latest.locator("[data-health-state='on_track']")).toHaveCount(2)
  await expect(latest).toContainText("No caminho · 0d")
  await expect(page.locator("[data-updates]")).toContainText("Updates (2)")
  const rows = page.locator("[data-project-updates] [data-project-update]")
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText("Rollout at 100%")
  await expect(rows.nth(1)).toContainText("Ranking model shipped")
  // No edit or delete control on an update (append-only).
  await expect(rows.getByRole("button")).toHaveCount(0)

  // Persists across reload and drives the list column.
  await gotoHydrated(page, page.url())
  await expect(latest).toContainText("No caminho · 0d")
  await expect(page.locator("[data-updates]")).toContainText("Updates (2)")

  await gotoHydrated(page, "/projects")
  const row = page.locator("[data-health-state='on_track']")
  await expect(row).toBeVisible()
  await expect(row).toContainText("No caminho · 0d")
})

test("projeto concluído mostra 'sem update esperado' e bloqueia o composer", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Legacy Billing Sunset")

  // Another tab closes the project with the dialog open: the post is refused
  // and the typed text stays.
  const button = page.locator("#post-update-button")
  const composer = page.locator("[data-project-update-composer]")
  await button.click()
  await expect(composer).toHaveCount(1)
  await page.locator("#project-update-body").fill("Update tardio.")
  const other = await page.context().newPage()
  await gotoHydrated(other, page.url())
  await other.locator("#project-status").click()
  await other.getByRole("option", { name: "Concluído" }).click()
  await waitForProjectSave(other)
  await other.close()

  await page.locator("#project-update-submit").click()
  await expect(composer.getByRole("alert")).toHaveText(
    "Projeto concluído ou cancelado não recebe updates",
  )
  await expect(page.locator("#project-update-body")).toHaveValue(
    "Update tardio.",
  )
  await page.getByRole("button", { name: "Cancelar" }).click()
  await expect(composer).toHaveCount(0)

  // The page picks the new status up through its live poll.
  await expect(button).toBeDisabled({ timeout: 15_000 })
  await expect(button).toHaveAttribute(
    "title",
    "Projeto concluído ou cancelado não recebe updates",
  )
  // The reason is visible text tied to the button, not only a tooltip.
  await expect(button).toHaveAttribute("aria-describedby", "post-update-reason")
  await expect(page.locator("#post-update-reason")).toHaveText(
    "Sem update esperado",
  )

  const latest = page.locator("[data-latest-update]")
  await expect(
    latest.locator("[data-health-state='not_expected']"),
  ).toBeVisible()
  await expect(latest).toContainText("Sem update esperado")

  await gotoHydrated(page, "/projects?archived=true")
  await expect(
    page.locator("[data-health-state='not_expected']"),
  ).toContainText("Sem update esperado")

  // Reopening the project re-enables the action without reopening the panel.
  await page.getByRole("link", { name: "Legacy Billing Sunset" }).click()
  await page.locator("#project-status").click()
  await page.getByRole("option", { name: "Pausado" }).click()
  await waitForProjectSave(page)
  await expect(page.locator("#post-update-button")).toBeEnabled()
  await expect(page.locator("#post-update-button")).not.toHaveAttribute(
    "aria-describedby",
    "post-update-reason",
  )
  await expect(page.locator("#post-update-reason")).toHaveCount(0)
  await expect(page.locator("[data-project-update-composer]")).toHaveCount(0)
  await expect(latest.locator("[data-health-state='none']")).toBeVisible()
})

test("publicar update abre um modal que não perde o texto num clique fora", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Update em modal")

  const button = page.locator("#post-update-button")
  await expect(button).toHaveAttribute("aria-haspopup", "dialog")
  await button.click()
  const dialog = page.getByRole("dialog", { name: "Publicar update" })
  await expect(dialog).toBeVisible()
  const body = dialog.locator("#project-update-body")
  await expect(body).toBeFocused()

  // A click on the overlay keeps the dialog and what was typed.
  await body.fill("Texto em andamento.")
  await page.mouse.click(5, 5)
  await expect(dialog).toBeVisible()
  await expect(body).toHaveValue("Texto em andamento.")

  // Escape discards it, and focus goes back to the button.
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(button).toBeFocused()
  await button.click()
  await expect(body).toHaveValue("")

  // Escape with the health picker open closes only the picker.
  await body.fill("Texto em andamento.")
  await page.locator("#project-update-health").click()
  const option = page.getByRole("option", { exact: true, name: "Em risco" })
  await expect(option).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(option).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await expect(body).toHaveValue("Texto em andamento.")

  // Cancel and a successful post both hand focus back to the button.
  await page.getByRole("button", { name: "Cancelar" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(button).toBeFocused()
  await button.click()
  await body.fill("Texto publicado.")
  await page.locator("#project-update-submit").click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator("[data-updates]")).toContainText("Texto publicado.")
  await expect(button).toBeFocused()
})

test("o envio que falha no transporte mostra o erro e mantém o texto", async ({
  page,
}) => {
  await signUpWithWorkspace(page)
  await createProject(page, "Update sem rede")

  await page.locator("#post-update-button").click()
  const body = page.locator("#project-update-body")
  await body.fill("Texto que não pode sumir.")

  const abortPosts = (route: Route) =>
    route.request().method() === "POST" ? route.abort() : route.continue()
  await page.route("**/_serverFn/**", abortPosts)
  await page.locator("#project-update-submit").click()
  const composer = page.locator("[data-project-update-composer]")
  await expect(composer.getByRole("alert")).toBeVisible()
  await expect(body).toHaveValue("Texto que não pode sumir.")
  await expect(page.getByRole("button", { name: "Cancelar" })).toBeEnabled()
  await page.unroute("**/_serverFn/**", abortPosts)

  // The same dialog publishes once the network is back.
  await page.locator("#project-update-submit").click()
  await expect(composer).toHaveCount(0)
  await expect(page.locator("[data-updates]")).toContainText(
    "Texto que não pode sumir.",
  )
})

test("o modal abre à vista com a página rolada e o envio fica visível com texto longo", async ({
  page,
}) => {
  await page.setViewportSize({ height: 667, width: 390 })
  await signUpWithWorkspace(page)
  await createProject(page, "Update rolado")

  // The header is sticky, so the button stays on screen with the page scrolled.
  const updates = page.locator("[data-updates]")
  await updates.scrollIntoViewIfNeeded()
  await expect
    .poll(() =>
      updates.evaluate((element) => {
        let parent = element.parentElement
        while (parent && parent.scrollTop === 0) parent = parent.parentElement
        return parent?.scrollTop ?? 0
      }),
    )
    .toBeGreaterThan(0)
  const button = page.locator("#post-update-button")
  await expect(button).toBeInViewport()

  await button.click()
  const dialog = page.getByRole("dialog", { name: "Publicar update" })
  await expect(dialog).toBeInViewport({ ratio: 1 })

  await dialog.locator("#project-update-body").fill("linha\n".repeat(200))
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await expect(dialog.locator("#project-update-submit")).toBeInViewport({
    ratio: 1,
  })
})

test("o solicitante encontra a decisão concorrente explicada e chega à trilha", async ({
  page,
}) => {
  test.setTimeout(180_000)
  await signUpWithWorkspace(page)
  await createProject(page, "Corrida semanal")
  const projectUrl = page.url()
  await postUpdate(page, { body: "Base publicada.", health: "No caminho" })

  // Deterministic gate for the race: the generation POST runs for real on
  // the server, but its response is held at the browser edge until the
  // reviewer (a second page) decides. The requester therefore navigates
  // over a draft that is already applied or rejected.
  const gates: { promise: Promise<void>; resolve: () => void }[] = []
  const runs: string[] = []
  const holdGeneration = async (route: Route) => {
    const response = await route.fetch()
    const text = await response.text()
    const runId = fieldFromServerFnResponse(text, "runId")
    if (!runId) {
      throw new Error(
        `generation response carries no runId: ${text.slice(0, 300)}`,
      )
    }
    runs.push(runId)
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    gates.push({ promise, resolve })
    await promise
    await route.fulfill({ response })
  }
  const isGeneration = isServerFnCall("generateWeeklyProjectUpdateFn")
  await page.route("**/_serverFn/**", (route) => {
    if (
      route.request().method() === "POST" &&
      isGeneration(new URL(route.request().url()))
    ) {
      void holdGeneration(route)
      return
    }
    void route.continue()
  })
  const reviewer = await page.context().newPage()
  const draft = page.getByTestId("assistant-draft")
  const updates = page.locator("[data-project-updates] [data-project-update]")
  const generateButton = page.getByRole("button", {
    name: "Gerar rascunho semanal",
  })

  // First race: the approval lands before the requester navigates.
  await generateButton.click()
  await expect.poll(() => gates.length).toBe(1)
  await gotoHydrated(reviewer, `/assistant/runs/${runs[0]}`)
  const reviewerDraft = reviewer.getByTestId("assistant-draft")
  await expect(reviewerDraft).toContainText("Pendente")
  await reviewerDraft
    .getByRole("button", { name: "Aplicar", exact: true })
    .click()
  await expect(reviewerDraft).toContainText("Aplicado.")
  gates[0]?.resolve()
  await expect(page).toHaveURL(new RegExp(`/assistant/runs/${runs[0]}$`))
  await expect(draft.getByText("já foi aprovado na revisão")).toBeVisible()
  await expect(
    draft.getByText(/Decisão registrada por Piloto em /),
  ).toBeVisible()
  // The applied card keeps the existing record link and reason surface,
  // and carries the direct trail link alongside it.
  await expect(
    draft.getByRole("link", { name: "Abrir registro" }),
  ).toBeVisible()
  const appliedTrail = draft.getByRole("link", {
    name: "Ver a atividade do projeto",
  })
  await expect(appliedTrail).toBeVisible()

  // The explanation survives a reload of the run page.
  await gotoHydrated(page, page.url())
  await expect(draft.getByText("já foi aprovado na revisão")).toBeVisible()
  await expect(appliedTrail).toBeVisible()

  // The trail of the approval: the link opens the activity tab, where the
  // applied event carries the run link of this very run.
  await appliedTrail.click()
  await expect(page).toHaveURL(/[?&]tab=activity$/)
  await expect(page.getByTestId("project-tab-activity")).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect(
    page
      .getByTestId("project-activity-row")
      .filter({ hasText: "aprovou um rascunho da IA" })
      .getByRole("link", { name: "Ver execução" }),
  ).toHaveAttribute("href", new RegExp(`/assistant/runs/${runs[0]}$`))

  // The deep link survives a reload: the trail tab stays open.
  await gotoHydrated(page, page.url())
  await expect(page.getByTestId("project-tab-activity")).toHaveAttribute(
    "aria-selected",
    "true",
  )

  // The existing milestone filter keeps its precedence over the tab link.
  await gotoHydrated(page, `${projectUrl}?milestone=inexistente&tab=activity`)
  await expect(page.getByTestId("project-tab-issues")).toHaveAttribute(
    "aria-selected",
    "true",
  )

  // Second race: the rejection lands before navigation, and the card
  // offers the same trail of the decision.
  await gotoHydrated(page, projectUrl)
  await generateButton.click()
  await expect.poll(() => gates.length).toBe(2)
  await gotoHydrated(reviewer, `/assistant/runs/${runs[1]}`)
  await reviewerDraft
    .getByRole("button", { name: "Rejeitar", exact: true })
    .click()
  await reviewerDraft
    .getByRole("button", { name: "Confirmar rejeição" })
    .click()
  await expect(reviewerDraft).toContainText("Rejeitado")
  gates[1]?.resolve()
  await expect(page).toHaveURL(new RegExp(`/assistant/runs/${runs[1]}$`))
  await expect(draft.getByText("já foi rejeitado na revisão")).toBeVisible()
  const rejectedTrail = draft.getByRole("link", {
    name: "Ver a atividade do projeto",
  })
  await expect(rejectedTrail).toBeVisible()
  await rejectedTrail.click()
  await expect(page).toHaveURL(/[?&]tab=activity$/)
  await expect(
    page
      .getByTestId("project-activity-row")
      .filter({ hasText: "rejeitou um rascunho da IA" })
      .getByRole("link", { name: "Ver execução" }),
  ).toHaveAttribute("href", new RegExp(`/assistant/runs/${runs[1]}$`))

  // Exactly one publication, checked back on the overview tab: the
  // approval posted the weekly body once, the rejection posted nothing
  // alongside the manual base update.
  await page.getByTestId("project-tab-overview").click()
  await expect(updates).toHaveCount(2)
  await expect(updates.filter({ hasText: "Base publicada." })).toHaveCount(1)
  await expect(
    updates.filter({ hasText: "Resumo semanal para revisão." }),
  ).toHaveCount(1)

  // Retry after a real generation failure through the server path: the
  // stale page clicks generate on a project another page just closed, so
  // the refusal arrives as the real server error, and the action is
  // retryable once the project reopens.
  await page.unroute("**/_serverFn/**")
  // Page A stays on the project screen as it was loaded while the project
  // was open; closing it on the reviewer's page makes the next click fail
  // with the real server refusal, and the button stays actionable.
  await gotoHydrated(reviewer, projectUrl)
  await reviewer.locator("#project-status").click()
  await reviewer.getByRole("option", { name: "Concluído" }).click()
  await waitForProjectSave(reviewer)
  await generateButton.click()
  await expect(page.getByRole("alert")).toHaveText(
    "Projeto concluído ou cancelado não recebe updates",
  )
  await expect(generateButton).toBeEnabled()

  await reviewer.locator("#project-status").click()
  await reviewer.getByRole("option", { name: "Pausado" }).click()
  await waitForProjectSave(reviewer)
  await gotoHydrated(page, projectUrl)
  await generateButton.click()
  await expect(page).toHaveURL(/\/assistant\/runs\/[0-9a-f-]+$/)
  await expect(draft).toContainText("Pendente")

  await reviewer.close()
})

test("revisa o rascunho semanal antes de publicar o update", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  await createProject(page, "Revisão semanal")
  const projectUrl = page.url()
  const source = "O piloto entrou em produção de teste."
  const editedUpdate = "Texto confirmado na revisão semanal."
  await postUpdate(page, { body: source, health: "No caminho" })

  const generateButton = page.getByRole("button", {
    name: "Gerar rascunho semanal",
  })
  const draft = page.getByTestId("assistant-draft")
  const updates = page.locator("[data-project-updates] [data-project-update]")
  await generateButton.click()
  await expect(page).toHaveURL(/\/assistant\/runs\/[0-9a-f-]+$/)
  const firstRun = page.url()
  await expect(draft).toContainText("Fontes usadas")
  await expect(draft).toContainText(source)
  await expect(draft).toContainText("Faltam dados:")

  await gotoHydrated(page, projectUrl)
  await expect(updates).toHaveCount(1)
  await page.getByRole("link", { name: "Revisar rascunho" }).press("Enter")
  await expect(page).toHaveURL(firstRun)
  await draft.getByRole("button", { name: "Rejeitar", exact: true }).click()
  await draft.getByRole("button", { name: "Confirmar rejeição" }).click()
  await expect(draft).toContainText("Rejeitado")

  await gotoHydrated(page, projectUrl)
  await expect(updates).toHaveCount(1)
  await generateButton.click()
  await expect(page).toHaveURL(/\/assistant\/runs\/[0-9a-f-]+$/)
  await expect(page).not.toHaveURL(firstRun)
  const editAndApply = draft.getByRole("button", { name: "Editar e aplicar" })
  await editAndApply.click()
  await draft
    .getByRole("textbox", { name: "Texto do update" })
    .fill(editedUpdate)
  await editAndApply.click()
  await expect(draft).toContainText("Aplicado.")
  const appliedProject = draft.getByRole("link", { name: "Abrir registro" })
  await expect(appliedProject).toBeVisible()
  await appliedProject.click()
  await expect(page).toHaveURL(projectUrl)
  await expect(updates).toHaveCount(2)
  await expect(updates.first()).toContainText(editedUpdate)
  await expect(updates.first()).toContainText("Piloto")
  await expect(updates.last()).toContainText(source)
})
