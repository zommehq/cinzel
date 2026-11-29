import { expect, type Page, test } from "@playwright/test"
import { dictionaryFor } from "@/lib/i18n/dictionary"

/**
 * CIN-100 (operator decision, 2026-11-03; round 3, 2026-11-04): every
 * rendered icon is exactly 16px. Since round 3 the size holds **by
 * construction**: the `unplugin-icons` customizer (`icon-plugin-options.ts`)
 * compiles every icon with `width`/`height` of 16, so this spec is a
 * regression probe, not the guarantee. It still measures every visible
 * `svg[viewBox="0 0 24 24"]` on each surface (an explicit `size-*` class
 * wins over the attribute, and so does CSS) and asserts the icon's layout
 * box (computed size, without the control's own transforms) is 16×16. The
 * hand-drawn auth brand mark reuses the 24×24 viewBox and is the only
 * excluded element. The editor's "/" menu icons are `?raw` strings that
 * `tiptap.ts` strips of `width`/`height` and sizes by CSS
 * (`rich-editor-slash-icon`), and this spec measures them here.
 *
 * The populated initiatives list adds the real classless case the plugin
 * covers: an initiative without an owner renders the classless
 * `<CircleUserIcon />` (the round-3 finding, 16.8px before the customizer).
 *
 * Run it like any other spec (`bun run test:e2e` drives the node dev
 * server with `AI_PROVIDER=fake` and its own database).
 */

const password = "Cinzel#2026!"

/** `src/lib/chrome.ts` sections — one app route per section. */
const APP_SECTIONS = [
  "dashboard",
  "issues",
  "my-issues",
  "inbox",
  "intakes",
  "board",
  "views",
  "projects",
  "initiatives",
  "roadmap",
  "cycles",
  "documents",
  "assistant",
  "activity",
] as const

/** `src/lib/settings-sections.ts` sections — the settings modal. */
const SETTINGS_SECTIONS = [
  "profile",
  "preferences",
  "notifications",
  "api-keys",
  "labels",
  "skills",
  "workspace",
  "teams",
  "members",
  "agents",
  "webhooks",
] as const

/** Every rendered Tabler icon carries this viewBox. */
const TABLER = 'svg[viewBox="0 0 24 24"]'

interface MeasuredSvg {
  h: number
  w: number
  /** Hand-drawn auth brand mark: excluded from the 16px assertion. */
  handDrawn: boolean
  /** Nearest `data-testid`/`data-slot`/`aria-label`, for the report. */
  id: string
  /** `getComputedStyle` of the svg itself (sub-pixel evidence). */
  cssH: string
  cssW: string
  /** Layout box in px (computed size without transforms). */
  layoutH: number
  layoutW: number
  /** The svg's own class list. */
  svgClass: string
  /** Nearest control's classes (who sizes the svg). */
  host: string
}

/**
 * Measures every visible 24×24 svg in the document. The assertion uses the
 * svg's **layout box** (computed width/height), not the transformed
 * rectangle: a control's own animation (the message scroller rests at
 * `opacity-0 scale-95` while inactive) scales the whole control and is not
 * an icon size. Popups scale in for about 150 ms, so it waits until two
 * consecutive reads agree.
 */
async function measureSvgs(page: Page): Promise<MeasuredSvg[]> {
  const svgs = page.locator(TABLER)
  const read = async (): Promise<MeasuredSvg[]> => {
    const count = await svgs.count()
    const out: MeasuredSvg[] = []
    for (let i = 0; i < count; i += 1) {
      const el = svgs.nth(i)
      if (!(await el.isVisible())) continue
      out.push(
        await el.evaluate((svg) => {
          const rect = svg.getBoundingClientRect()
          let id = "?"
          const scope =
            svg.parentElement?.parentElement?.parentElement?.parentElement
          for (const node of Array.from(
            scope?.querySelectorAll<HTMLElement>(
              "[data-testid],[data-slot],[aria-label]",
            ) ?? [],
          )) {
            const value =
              node.dataset.testId ??
              node.dataset.slot ??
              node.getAttribute("aria-label")
            if (value) {
              id = value
              break
            }
          }
          return {
            h: rect.height,
            w: rect.width,
            // The hand-drawn auth brand mark is the only 24×24 svg that is
            // not a Tabler icon: it fills a `fill-primary-foreground` group.
            handDrawn: !!svg.querySelector(
              'g[class*="fill-primary-foreground"]',
            ),
            id,
            cssH: getComputedStyle(svg).height,
            cssW: getComputedStyle(svg).width,
            layoutH: parseFloat(getComputedStyle(svg).height),
            layoutW: parseFloat(getComputedStyle(svg).width),
            svgClass: svg.getAttribute("class") ?? "",
            host:
              svg.closest("button, [data-slot]")?.getAttribute("class") ?? "?",
          }
        }),
      )
    }
    return out
  }
  let current = await read()
  for (let i = 0; i < 20; i += 1) {
    await page.waitForTimeout(50)
    const next = await read()
    if (JSON.stringify(next) === JSON.stringify(current)) return next
    current = next
  }
  return current
}

/**
 * Asserts every measured icon renders at 16×16 and logs the evidence. An
 * empty list is a failure on its own: a surface without a single 24×24 svg
 * means the measurement saw nothing (the wrong surface, an early read, a
 * broken selector), so a surface that legitimately has no icon must say so
 * explicitly with `emptyOk` and the reason in a comment at the call.
 */
function expect16px(surface: string, svgs: MeasuredSvg[], emptyOk = false) {
  const icons = svgs.filter((s) => !s.handDrawn)
  if (icons.length === 0) {
    expect(
      emptyOk,
      `${surface}: no 24×24 icon measured — pass emptyOk only with a commented reason`,
    ).toBe(true)
  }
  const offenders = icons.filter((s) => s.layoutW !== 16 || s.layoutH !== 16)
  expect(
    offenders.map(
      (s) =>
        `${s.id} → ${Math.round(s.w * 100) / 100}×${Math.round(s.h * 100) / 100}` +
        ` (css ${s.cssW}×${s.cssH}) svg[. ${s.svgClass}]` +
        ` host[. ${s.host.slice(0, 80)}]`,
    ),
  ).toEqual([])
  const handDrawn = svgs.filter((s) => s.handDrawn).length
  console.log(
    `[icon-sizes] ${surface}: ${icons.length} ícone(s) de 24×24, todos 16×16` +
      (handDrawn ? ` (${handDrawn} marca de auth à mão excluída)` : ""),
  )
}

async function gotoHydrated(page: Page, path: string) {
  await page.goto(path)
  await page.locator("html[data-hydrated]").waitFor()
}

function uniqueEmail() {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return `icons-${suffix}@example.com`
}

async function signUpWithWorkspace(page: Page) {
  await gotoHydrated(page, "/sign-up")
  await page.getByRole("textbox", { name: "Nome" }).fill("Autora Ícones")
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
    .fill("Workspace Ícones E2E")
  await page.getByRole("button", { name: "Continuar" }).click()
  await expect(page).toHaveURL(/\/issues$/)
}

/** `#/issues` → "Nova issue" → title → create; lands on the detail. */
async function createIssue(page: Page, title: string): Promise<string> {
  await gotoHydrated(page, "/issues")
  await page.getByRole("button", { name: "Nova issue" }).click()
  const composer = page.getByRole("dialog", { name: "Nova issue" })
  await composer.getByRole("textbox", { name: "Título" }).fill(title)
  await composer.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/)
  const match = page.url().match(/\/issues\/([0-9a-f-]+)$/)
  if (!match) throw new Error(`Issue detail url not found in ${page.url()}`)
  return match[1]
}

test.use({ locale: "pt-BR" })

test("sign-in e as 14 seções do app medem 16px", async ({ page }) => {
  // 1.1 min on a loaded machine with the 120s ceiling; the CI runner is
  // slower, so round 3 raises the timeout to 240s.
  test.setTimeout(240_000)
  await gotoHydrated(page, "/sign-in")
  await gotoHydrated(page, "/")
  expect16px("/sign-in (anônimo)", await measureSvgs(page))

  await signUpWithWorkspace(page)
  for (const section of APP_SECTIONS) {
    await gotoHydrated(page, `/${section}`)
    expect16px(`/${section}`, await measureSvgs(page))
  }
})

test("issues: lista, board, detalhe, editor e menu / medem 16px", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  const issueId = await createIssue(page, "Ícone da rodada 2")

  await gotoHydrated(page, "/issues")
  expect16px("/issues (lista)", await measureSvgs(page))

  await gotoHydrated(page, "/board")
  expect16px("/board", await measureSvgs(page))

  await gotoHydrated(page, `/issues/${issueId}`)
  expect16px("/issues/<id> (detalhe)", await measureSvgs(page))

  // Editor: the toolbar renders above the description.
  const editor = page
    .getByTestId("issue-description")
    .locator("[contenteditable=true]")
  await editor.click()
  expect16px("/issues/<id> (editor com toolbar)", await measureSvgs(page))

  // The "/" slash menu (imperative popup on the body).
  await page.keyboard.press("/")
  const slash = page.locator('[data-slot="rich-editor-slash"]')
  await expect(slash).toBeVisible()
  expect16px("/issues/<id> (menu /)", await measureSvgs(page))
  // The slash plugin has no Escape binding; blur the editor instead.
  await page.getByRole("heading", { level: 1 }).click()
})

test("detalhes de projeto, iniciativa, ciclo e documento medem 16px", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)

  // Project: the #project-icon avatar renders its icon at 16×16.
  await gotoHydrated(page, "/projects")
  await page.locator("#new-project-button").click()
  const projectName = `Projeto ícones ${Date.now()}`
  // The create form is inline at the top of the list.
  await page.locator("#create-project-name").fill(projectName)
  await page
    .locator("form")
    .getByRole("button", { name: "Novo projeto" })
    .click()
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/, { timeout: 15_000 })
  expect16px("/projects/<id> (detalhe)", await measureSvgs(page))
  // The #project-icon testid is on the FolderIcon svg (16×16 box), and the
  // mt-1.5 keeps its center on the first title line (1px tolerance).
  const projectIcon = page.getByTestId("project-icon")
  const projectIconBox = await projectIcon.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    return {
      h: rect.height,
      w: rect.width,
      handDrawn: false,
      id: "project-icon",
      cssH: style.height,
      cssW: style.width,
      layoutH: parseFloat(style.height),
      layoutW: parseFloat(style.width),
      svgClass: "",
      host: el.getAttribute("class") ?? "",
    }
  })
  expect16px("/projects/<id> (#project-icon)", [projectIconBox])
  const centers = await projectIcon.evaluate((el) => {
    const icon = el.getBoundingClientRect()
    const title = document.getElementById("project-name")
    if (!(title instanceof HTMLElement)) {
      throw new Error("project title not found")
    }
    const titleStyle = getComputedStyle(title)
    const lineHeight = parseFloat(titleStyle.lineHeight)
    return {
      icon: icon.top + icon.height / 2,
      line:
        title.getBoundingClientRect().top +
        parseFloat(titleStyle.paddingTop) +
        lineHeight / 2,
    }
  })
  expect(Math.abs(centers.icon - centers.line)).toBeLessThanOrEqual(1)
  console.log(
    `[icon-sizes] /projects/<id> (#project-icon): centrado na 1ª linha (Δ ${Math.abs(centers.icon - centers.line).toFixed(2)}px ≤ 1px)`,
  )

  // Initiative: header actions and the empty timeline.
  await gotoHydrated(page, "/initiatives")
  await page.getByTestId("initiative-create").click()
  const initiativeName = `Iniciativa ícones ${Date.now()}`
  await page.getByRole("textbox", { name: "Nome" }).fill(initiativeName)
  // The create form defaults the owner to the current user (the command
  // makes the actor the owner when the field is omitted): clear it, so the
  // row carries no owner and renders the classless <CircleUserIcon />.
  await page.getByTestId("initiative-owner").click()
  await page.getByRole("option", { name: "Sem responsável" }).click()
  await page
    .getByRole("button", { name: "Criar iniciativa", exact: true })
    .click()
  await expect(page).toHaveURL(/\/initiatives\/[0-9a-f-]+$/, {
    timeout: 15_000,
  })
  expect16px("/initiatives/<id> (detalhe)", await measureSvgs(page))

  // The populated initiatives list (round 3): the initiative created above
  // has no owner, so its row renders the classless <CircleUserIcon /> —
  // the real case the 16px plugin guarantee covers (it measured 16.8px
  // without the customizer). The svg's own computed size is 16px.
  await gotoHydrated(page, "/initiatives")
  const ownerNone = page.getByRole("img", { name: "Sem responsável" })
  await expect(ownerNone).toBeVisible()
  const ownerNoneIcon = ownerNone.locator("svg")
  const ownerNoneBox = await ownerNoneIcon.evaluate((svg) => ({
    h: parseFloat(getComputedStyle(svg).height),
    w: parseFloat(getComputedStyle(svg).width),
  }))
  expect(ownerNoneBox.w).toBe(16)
  expect(ownerNoneBox.h).toBe(16)
  console.log(
    `[icon-sizes] /initiatives (lista populada): "Sem responsável" → ${ownerNoneBox.w}×${ownerNoneBox.h} (16×16, sem classe)`,
  )
  expect16px("/initiatives (lista populada)", await measureSvgs(page))

  // Cycle: create form (date pickers) and detail with the empty burn-up.
  await page.getByRole("link", { name: "Ciclos" }).first().click()
  await expect(page).toHaveURL(/\/cycles\?team=/)
  await page.getByRole("button", { name: "Novo ciclo" }).click()
  const form = page.getByTestId("cycle-create-form")
  await form.locator("#create-cycle-name").fill("Ícones")
  await form.locator("#create-cycle-start").click()
  const start = page.getByTestId("create-cycle-start-input")
  await expect(start).toBeVisible()
  await start.fill("2026-11-02")
  await start.press("Enter")
  await form.locator("#create-cycle-end").click()
  const end = page.getByTestId("create-cycle-end-input")
  await expect(end).toBeVisible()
  await end.fill("2026-11-06")
  await end.press("Enter")
  await form.getByRole("button", { name: "Novo ciclo" }).click()
  await expect(page).toHaveURL(/\/cycles\/[0-9a-f-]+/)
  expect16px("/cycles/<id> (detalhe)", await measureSvgs(page))

  // Document: the detail renders the document header and empty body.
  await gotoHydrated(page, "/documents")
  await page.getByRole("button", { name: "Novo documento" }).first().click()
  const dialog = page.getByRole("dialog", { name: "Novo documento" })
  await dialog.getByRole("button", { name: "Tipo" }).click()
  await page.getByRole("option", { name: "Especificação", exact: true }).click()
  const documentTitle = `Documento ícones ${Date.now()}`
  await dialog.getByRole("textbox", { name: "Título" }).fill(documentTitle)
  await dialog.getByRole("button", { name: "Criar", exact: true }).click()
  await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/)
  expect16px("/documents/<id> (detalhe)", await measureSvgs(page))
})

/**
 * The settings modal's anchor per section: the breadcrumb names the section
 * (the same mapping as `settingsNavLabel`, `src/components/app/settings-nav.tsx`).
 * Waiting for it — not just for the open dialog — keeps the measurement off
 * another section's content, pending or not.
 */
const SETTINGS_ANCHOR_KEY: Record<(typeof SETTINGS_SECTIONS)[number], string> =
  {
    profile: "settings.nav.profile",
    preferences: "settings.nav.preferences",
    notifications: "settings.nav.notifications",
    "api-keys": "settings.apiKeys.title",
    labels: "settings.labels.title",
    skills: "settings.nav.skills",
    workspace: "settings.workspaces",
    teams: "settings.teams",
    agents: "settings.agents.title",
    members: "settings.members.title",
    webhooks: "settings.webhooks.title",
  }

/** `pt-BR` labels, pinned like the spec's locale. */
const PT_BR = dictionaryFor("pt-BR")

test("modal de configurações nas 11 seções mede 16px", async ({ page }) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)
  for (const section of SETTINGS_SECTIONS) {
    await gotoHydrated(page, `/issues?settings=${section}`)
    const dialog = page.getByTestId("settings-dialog")
    await expect(dialog).toBeVisible()
    // The section's anchor: the modal's breadcrumb names that section.
    await expect(dialog.locator('[data-slot="breadcrumb-page"]')).toHaveText(
      PT_BR[SETTINGS_ANCHOR_KEY[section] as keyof typeof PT_BR],
    )
    // The content loaded before measuring: no pending state, no error.
    await expect(dialog.getByTestId("settings-pending")).toHaveCount(0)
    await expect(dialog.getByRole("alert")).toHaveCount(0)
    expect16px(`configurações › ${section}`, await measureSvgs(page))
  }
})

test("menu de comando, painel ✨ e assistente com execução fake medem 16px", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await signUpWithWorkspace(page)

  // Command menu (⌘K / Ctrl-K): a dialog over the current page.
  await gotoHydrated(page, "/issues")
  await page.keyboard.press("ControlOrMeta+k")
  await expect(page.getByTestId("command-menu")).toBeVisible()
  expect16px("menu de comando", await measureSvgs(page))
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("command-menu")).toBeHidden()

  // The ✨ assistant panel over the page header.
  await page.locator("[data-assistant-trigger]").first().click()
  await expect(page.getByTestId("assistant-panel")).toBeVisible()
  expect16px("painel ✨", await measureSvgs(page))
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("assistant-panel")).toBeHidden()

  // The assistant page with a fake-provider run: the run renders its trace
  // (event icons + phase icons) above the draft.
  await gotoHydrated(page, "/assistant")
  const composer = page.getByRole("textbox", { name: "O que você precisa?" })
  await composer.fill(
    `Crie um rascunho de issue para validar ícones ${Date.now()}`,
  )
  await page.getByRole("button", { name: "Enviar", exact: true }).click()
  await expect(
    page.getByText("Rascunho pronto para revisão.", { exact: true }),
  ).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId("assistant-draft").first()).toBeVisible()
  expect16px("/assistant (execução fake com trace)", await measureSvgs(page))
})
