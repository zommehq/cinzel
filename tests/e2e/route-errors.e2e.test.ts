import { expect, type Page, test } from "@playwright/test"

/**
 * Regression: consistent Solid Router error hydration.
 *
 * The router used to render a failed loader's error at DIFFERENT tree
 * positions on the server (inline, deep, inside `MatchInner`) and on the
 * client (thrown up to the `Errored`/`CatchBoundary` boundary, shallow),
 * so the Solid 2 hydration keys diverged: `Hydration key miss`, detached
 * client nodes, and the unclaimed SSR error nodes leaking into the next
 * client navigation as a stale duplicated error screen.
 *
 * The fix is the durable `@tanstack/react-router` package patch
 * (`patches/@tanstack%2Fsolid-router@2.0.0-rc.4.patch`): `MatchInner`
 * throws the match error on BOTH sides (server and client), so the SSR
 * renderer catches it in the match's `Errored` boundary — rendering the
 * error component and serializing the error for hydration — and the
 * hydrating client re-throws the restored error into the same boundary,
 * at the identical position, with the Solid 2 hydration keys aligned.
 * The boundary keeps the working client reset and the onCatch/
 * defaultOnCatch diagnostics. A companion durable `solid-js` patch
 * (`patches/solid-js@2.0.0-rc.4.patch`) resets the error boundary's SSR
 * fallback output owner before each fallback render, so an SSR re-run
 * (a pending loader resolving into an error, or an async dependency in
 * the fallback) cannot consume fallback child keys that the client never
 * consumed. This spec guards the behavior end to end. The reverse
 * mutation (reverting either patch) is a browser comparison owned by the
 * root orchestrator — not executed here.
 *
 * Scenarios (each asserts the translated error, no `Hydration key miss`,
 * no `pageerror`, exactly one `role=alert` after each client navigation —
 * the leak guard — the error screen's way back, and a valid-route
 * recovery):
 * 1. Direct URL of a missing issue (SSR) + client-side navigation to it.
 * 2. Direct URL of a DELETED view (SSR) + client-side navigation to it.
 * 3. Direct URL of a HIDDEN (personal) view as another member (SSR) +
 *    client-side navigation to it.
 */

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

async function createWorkspace(page: Page, name: string) {
  await expect(page).toHaveURL(/\/onboarding$/)
  await page.getByRole("textbox", { name: "Nome do workspace" }).fill(name)
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** Invites `email` into the current workspace with the Membro role. */
async function inviteMember(page: Page, email: string) {
  await gotoHydrated(page, "/settings/members")
  const panel = page.locator("section", {
    has: page.getByRole("heading", { name: "Membros" }),
  })
  await panel.getByRole("textbox", { name: "E-mail" }).fill(email)
  await panel.getByRole("button", { exact: true, name: "Papel" }).click()
  // The picker's list is portaled to <body>, outside the panel.
  await page.getByRole("option", { exact: true, name: "Membro" }).click()
  await panel.getByRole("button", { name: "Convidar" }).click()
  await expect(panel.getByRole("status")).toHaveText(
    "Convite enviado por e-mail.",
  )
}

/** Creates through the composer from the list; lands on the detail. */
async function createIssue(page: Page, title: string) {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
}

/** Opens "Salvar view" from the list and submits it; lands on the view. */
async function saveView(
  page: Page,
  input: { name: string; visibility: string },
) {
  // Icon-only trigger: the accessible name is the `aria-label`, same as the
  // tooltip (same as `views.e2e.test.ts`).
  const trigger = page.getByTestId("save-view-trigger")
  await expect(trigger).toHaveAccessibleName("Salvar view")
  await trigger.click()
  const dialog = page.getByRole("dialog", { name: /Salvar/ })
  await dialog.getByRole("textbox", { name: "Nome" }).fill(input.name)
  await dialog.getByRole("button", { name: "Visibilidade" }).click()
  // The picker's popover is portaled: its options live in their own
  // "Visibilidade" dialog, not inside the "Salvar view" one.
  await page
    .getByRole("dialog", { name: "Visibilidade" })
    .getByRole("option", { exact: true, name: input.visibility })
    .click()
  await dialog.getByRole("button", { name: /^Salvar/ }).click()
  await expect(page).toHaveURL(/\/views\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name: input.name })).toBeVisible()
  return page.url()
}

function row(page: Page, key: string) {
  return page.locator(`[data-slot="issue-row"]`, {
    has: page.getByText(key, { exact: true }),
  })
}

/** The `ViewError` way back: a `Button as={Link}` on the error screen. */
function viewErrorBackLink(page: Page) {
  return page.locator('a[data-slot="button"]', {
    hasText: "Todas as issues",
  })
}

/** The `RouteError` has no link of its own; the sidebar entry recovers. */
function sidebarAllIssues(page: Page) {
  return page.getByRole("link", { name: "Todas as issues" })
}

/**
 * Client-side navigation the way the browser's Back/forward does it: move
 * the URL, then fire `popstate`. The router runs its full client pipeline
 * (loaders included, no SSR), so a failing loader renders the error screen
 * entirely on the client. Synthetic because no app control links to a
 * nonexistent/stranded URL; the history + popstate pair is what the
 * browser's own navigation events look like.
 */
async function clientNavigate(page: Page, path: string) {
  await page.evaluate((next) => {
    history.pushState({}, "", next)
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }))
  }, path)
}

/** A uuid that matches the route param but never exists in the fixture. */
const GHOST_ISSUE = "/issues/00000000-0000-4000-8000-000000000000"

/**
 * Issue half: the detail route has no `errorComponent` of its own, so a
 * failing loader renders the router's `defaultErrorComponent`
 * (`RouteError`, `src/router.tsx`) for both the direct URL and the
 * internal navigation.
 */
test("issue inexistente: erro traduzido, hidratação limpa e rota válida intacta", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const hydrationMisses: string[] = []
  const pageErrors: string[] = []
  page.on("console", (message) => {
    if (
      message.type() === "warning" &&
      /Hydration key miss/i.test(message.text())
    ) {
      hydrationMisses.push(message.text())
    }
  })
  page.on("pageerror", (error) => pageErrors.push(String(error)))

  await activateAccount(page, "Dona", uniqueEmail("err-issue"))
  await createWorkspace(page, "Acme Erros")
  const title = `Issue válida ${Date.now()}`
  await createIssue(page, title)
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  // Direct URL (full page load) of an issue that does not exist: the server
  // renders the error screen and the client must hydrate it in place.
  await gotoHydrated(page, GHOST_ISSUE)
  await expect(
    page.getByRole("heading", { name: "Não foi possível carregar a página" }),
  ).toBeVisible()
  await expect(page.getByText("Issue não encontrada")).toBeVisible()
  // Leak guard on the direct SSR load itself: an unclaimed SSR error node
  // from a key miss would already show as a second `role=alert` here.
  await expect(page.getByRole("alert")).toHaveCount(1)

  // Recovery through the app chrome, and the control: the issue that does
  // exist still opens its detail after the error screen.
  await sidebarAllIssues(page).click()
  await expect(page).toHaveURL(/\/issues$/)
  await page.getByRole("link", { name: title }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  await expect(page.getByTestId("issue-properties")).toBeVisible()
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  // Internal navigation (no SSR at all) to the same nonexistent issue.
  await clientNavigate(page, GHOST_ISSUE)
  // The address bar carries the workspace slug before the internal path.
  await expect(page).toHaveURL(
    new RegExp(`^https?://[^/]+/[^/]+${GHOST_ISSUE}$`),
  )
  await expect(
    page.getByRole("heading", { name: "Não foi possível carregar a página" }),
  ).toBeVisible()
  await expect(page.getByText("Issue não encontrada")).toBeVisible()
  // One alert only: the current error. A leaked, unclaimed SSR error node
  // from a key miss would show up as a second `role=alert`.
  await expect(page.getByRole("alert")).toHaveCount(1)
  await sidebarAllIssues(page).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, "PLA-1")).toBeVisible()

  // Checked last: the hydration events of every full load above have flushed.
  expect(hydrationMisses).toEqual([])
  expect(pageErrors).toEqual([])
})

/**
 * View half (deleted): a deleted personal view fails the loader with the
 * not-found refusal, which the route's own `ViewError`
 * (`src/routes/_app/views.$viewId.tsx`) renders. The fixture is disposable:
 * a personal view created and deleted through the existing operations, the
 * same as `views.e2e.test.ts`.
 */
test("view deletada: erro traduzido, link de retorno e hidratação limpa", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const hydrationMisses: string[] = []
  const pageErrors: string[] = []
  page.on("console", (message) => {
    if (
      message.type() === "warning" &&
      /Hydration key miss/i.test(message.text())
    ) {
      hydrationMisses.push(message.text())
    }
  })
  page.on("pageerror", (error) => pageErrors.push(String(error)))

  await activateAccount(page, "Dona", uniqueEmail("err-view"))
  await createWorkspace(page, "Acme Erros")
  await createIssue(page, `Issue da view ${Date.now()}`)
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)

  // A personal view the owner deletes: its URL is left stranded, so the
  // loader now fails with the not-found refusal.
  const viewUrl = await saveView(page, { name: "Órfã", visibility: "Pessoal" })
  await page.getByTestId("view-delete").click()
  await page.getByTestId("view-delete-confirm").click()
  await expect(page).toHaveURL(/\/issues$/)

  // Direct URL (full page load) of the deleted view: the server renders the
  // `ViewError` and the client must hydrate it in place.
  await gotoHydrated(page, viewUrl)
  await expect(page.getByText("View não encontrada")).toBeVisible()
  // Leak guard on the direct SSR load itself: an unclaimed SSR error node
  // from a key miss would already show as a second `role=alert` here.
  await expect(page.getByRole("alert")).toHaveCount(1)
  // The error screen's own way back must be interactive: clicking it
  // returns to the list.
  const viewBack = viewErrorBackLink(page)
  await expect(viewBack).toBeVisible()
  await viewBack.click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, "PLA-1")).toBeVisible()

  // Internal navigation (no SSR) to the same stranded URL.
  await clientNavigate(page, viewUrl)
  await expect(page).toHaveURL(viewUrl)
  await expect(page.getByText("View não encontrada")).toBeVisible()
  // One alert only (the leak guard), and the back link works again.
  await expect(page.getByRole("alert")).toHaveCount(1)
  await viewErrorBackLink(page).click()
  await expect(page).toHaveURL(/\/issues$/)
  await expect(row(page, "PLA-1")).toBeVisible()

  // Checked last: the hydration events of the full load above have flushed.
  expect(hydrationMisses).toEqual([])
  expect(pageErrors).toEqual([])
})

/**
 * View half (hidden, two real users): the owner's PERSONAL view is refused
 * for another member by the loader (the membership/visibility check in the
 * same route), so the member's direct URL gets the SSR `ViewError` and the
 * client-side navigation gets the identical screen. Uses two real normal
 * accounts — the member joins by invite, exactly like
 * `views.e2e.test.ts` — no synthetic session or forged membership.
 */
test("view pessoal oculta: erro para outro membro e hidratação limpa", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000)
  const hydrationMisses: string[] = []
  const pageErrors: string[] = []
  for (const target of [page]) {
    target.on("console", (message) => {
      if (
        message.type() === "warning" &&
        /Hydration key miss/i.test(message.text())
      ) {
        hydrationMisses.push(message.text())
      }
    })
    target.on("pageerror", (error) => pageErrors.push(String(error)))
  }
  const memberEmail = uniqueEmail("err-membro")

  // Owner: personal view, then leave it through the error-free path.
  await activateAccount(page, "Dona", uniqueEmail("err-hidden"))
  await createWorkspace(page, "Acme Erros")
  await createIssue(page, `Issue da view ${Date.now()}`)
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  const viewUrl = await saveView(page, {
    name: "Só minha",
    visibility: "Pessoal",
  })
  await page.getByRole("link", { name: "Todas as issues" }).click()
  await expect(page).toHaveURL(/\/issues$/)
  await inviteMember(page, memberEmail)

  // Member: joins by invite, then hits the owner's personal view URL.
  const memberContext = await browser.newContext({ locale: "pt-BR" })
  try {
    const memberPage = await memberContext.newPage()
    memberPage.on("console", (message) => {
      if (
        message.type() === "warning" &&
        /Hydration key miss/i.test(message.text())
      ) {
        hydrationMisses.push(message.text())
      }
    })
    memberPage.on("pageerror", (error) => pageErrors.push(String(error)))
    await activateAccount(memberPage, "Membro", memberEmail)
    await expect(memberPage).toHaveURL(/\/issues$/)

    // Direct URL (full page load) of the hidden view: the server renders the
    // `ViewError` for the member and the client must hydrate it in place.
    await gotoHydrated(memberPage, viewUrl)
    await expect(memberPage.getByText("View não encontrada")).toBeVisible()
    await expect(memberPage.getByRole("alert")).toHaveCount(1)
    const memberBack = viewErrorBackLink(memberPage)
    await expect(memberBack).toBeVisible()
    await memberBack.click()
    await expect(memberPage).toHaveURL(/\/issues$/)

    // Internal navigation (no SSR) to the same hidden view URL.
    await clientNavigate(memberPage, viewUrl)
    await expect(memberPage).toHaveURL(viewUrl)
    await expect(memberPage.getByText("View não encontrada")).toBeVisible()
    // One alert only (the leak guard), and the back link works again.
    await expect(memberPage.getByRole("alert")).toHaveCount(1)
    await viewErrorBackLink(memberPage).click()
    await expect(memberPage).toHaveURL(/\/issues$/)
  } finally {
    await memberContext.close()
  }

  // The owner is unaffected: their personal view still opens.
  await gotoHydrated(page, viewUrl)
  await expect(page.getByRole("heading", { name: "Só minha" })).toBeVisible()

  // Checked last: the hydration events of every full load above have flushed.
  expect(hydrationMisses).toEqual([])
  expect(pageErrors).toEqual([])
})
