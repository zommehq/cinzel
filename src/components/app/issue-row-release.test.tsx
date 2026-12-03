// CIN-141: the release-readiness cluster of the issue row. The SSR half
// proves the state contract (`release-pr`/`data-state`), the list transport
// built by the server mapper (`releaseGithubView`: the six allowed keys,
// nothing of the card) and both locales. The browser half (esbuild +
// Chromium, the pattern of `issue-github-pr-panel.test.tsx`) proves the
// behavior the markup cannot: the decision popover opens every destination,
// the condensed 390px read opens the full CI state and the PR link,
// keyboard and focus survive, a replaced prop replaces the data, and the
// row issues no fetch. The page's stylesheet is compiled here by the
// product's own Tailwind engine (same `@tailwindcss/node` and oxide scanner
// the Vite plugin drives) over the row's sources — not a hand-written
// mirror — because the emitted rule order is part of the F2 proof. The
// router is a shim (both halves) that renders an <a> with the route and
// params it received, so the Inbox route grammar is asserted as passed.

import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join } from "node:path"
import { compile } from "@tailwindcss/node"
import { build, type Plugin } from "esbuild"
import { chromium, type Page } from "playwright"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, expect, test, vi } from "vitest"
import { IssueRow } from "@/components/app/issue-row"
import type {
  IssueReleaseDecision,
  IssueReleaseSummaryData,
} from "@/components/app/issue-row-release"
import {
  type GithubCiState,
  type IssueReleaseGithubView,
  releaseGithubView,
} from "@/lib/github-pr"
import { I18nProvider } from "@/lib/i18n/context"
import type { GithubPrLinkView } from "@/server/commands/github-pr"

vi.mock("@tanstack/react-router", async () => {
  const { createElement: h } = await import("react")
  return {
    Link: (props: {
      children?: import("react").ReactNode
      className?: string
      params?: Record<string, string>
      to?: string
    }) =>
      h(
        "a",
        {
          className: props.className,
          "data-params": props.params
            ? JSON.stringify(props.params)
            : undefined,
          "data-route": props.to,
          href: "#",
        },
        props.children,
      ),
  }
})

const NOW = new Date("2026-12-03T00:00:00Z")

type AvailableRow = Extract<
  Exclude<IssueReleaseGithubView, null>,
  { availability: "available" }
>

/** The list transport of a live link: the six allowed fields, nothing more. */
function rowFixture(overrides: Partial<AvailableRow> = {}): AvailableRow {
  return {
    availability: "available",
    canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
    checkState: "succeeded",
    prNumber: 42,
    prState: "open",
    quality: "fresh",
    ...overrides,
  }
}

/** The full card projection, with the fields the list must never carry. */
function cardFixture(): GithubPrLinkView {
  return {
    availability: "available",
    canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
    checkState: "succeeded",
    headSha: "abc1234deaffbbcc",
    id: "link-1",
    lastReadAt: NOW,
    nextReadAt: NOW,
    prNumber: 42,
    prState: "open",
    quality: "fresh",
  }
}

// A trail-bearing row: with a release present the row condenses this
// metadata below `sm`, which the 390px proof reads.
const issue = {
  assigneeName: "Ana Beltrão",
  createdAt: "2026-12-01T10:00:00Z",
  dueDate: "2026-12-30",
  id: "iss-1",
  key: "CIN-141",
  priority: "medium",
  status: "in_progress",
  subIssueCount: 2,
  title: "Publicar a versão 1.7.0",
} as const

const draft: IssueReleaseDecision = {
  id: "d-1",
  kind: "agent_draft",
  targetId: "run-7",
}
const update: IssueReleaseDecision = {
  id: "d-2",
  kind: "project_update",
  targetId: "proj-3",
}

function renderRow(
  locale: "en" | "pt-BR",
  release?: IssueReleaseSummaryData,
): string {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <IssueRow issue={issue} release={release} />
    </I18nProvider>,
  )
}

// ─────────────────────────────────────────────────────────────────────
// SSR: the state contract and the leak rule.
// ─────────────────────────────────────────────────────────────────────

test("os cinco estados aparecem em release-pr com data-state, e a URL só existe nos vínculos autorizados", () => {
  // Mutation captured: collapsing the state mapping, letting `none` or
  // `unavailable` open a URL, or dropping `awaiting` navigation breaks one
  // of these five renders.
  const none = renderRow("pt-BR", { decisions: [], github: null })
  expect(none).toContain('data-state="none"')
  expect(none).toContain("Sem PR")
  expect(none).not.toContain("github.com")

  const awaiting = renderRow("pt-BR", {
    decisions: [],
    github: rowFixture({ quality: "awaiting" }),
  })
  expect(awaiting).toContain('data-state="awaiting"')
  // Parity with the card: an awaiting link is authorized and opens the PR.
  expect(awaiting).toContain('href="https://github.com/zommehq/cinzel/pull/42"')
  expect(awaiting).toContain("Aguardando a primeira leitura")

  const fresh = renderRow("pt-BR", {
    decisions: [],
    github: rowFixture({ quality: "fresh" }),
  })
  expect(fresh).toContain('data-state="fresh"')
  expect(fresh).toContain('target="_blank"')
  expect(fresh).toContain("Verificações aprovadas")

  const stale = renderRow("pt-BR", {
    decisions: [],
    github: rowFixture({ checkState: "failed", quality: "stale" }),
  })
  expect(stale).toContain('data-state="stale"')
  expect(stale).toContain("Verificações com falha")
  expect(stale).toContain("Leitura desatualizada")

  const unavailable = renderRow("pt-BR", {
    decisions: [],
    github: { availability: "unavailable" },
  })
  expect(unavailable).toContain('data-state="unavailable"')
  expect(unavailable).toContain("Vínculo indisponível")
  expect(unavailable).not.toContain("github.com")
  // The transport itself carries no identity for the hidden row (the card's
  // `linkId` never crosses the mapper — pinned in the next test).
})

test("o transporte da lista fixa as chaves: id, SHA e datas do cartão não cruzam", () => {
  // Invariant (F1, negative): the card projection carries headSha/id/
  // lastReadAt/nextReadAt and none may reach the list DTO — the mapper
  // answers the six allowed keys exactly, so any spread of the card (or a
  // new card field flowing through) breaks the equality or the key list.
  const projected = releaseGithubView(cardFixture())
  expect(projected).toEqual({
    availability: "available",
    canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
    checkState: "succeeded",
    prNumber: 42,
    prState: "open",
    quality: "fresh",
  })
  expect(Object.keys(projected ?? {}).sort()).toEqual([
    "availability",
    "canonicalUrl",
    "checkState",
    "prNumber",
    "prState",
    "quality",
  ])
  // The hidden row keeps no identity on the transport either, and no link
  // projects to null.
  expect(
    releaseGithubView({ availability: "unavailable", linkId: "lk-7" }),
  ).toEqual({ availability: "unavailable" })
  expect(releaseGithubView(null)).toBeNull()
  // Control: the DTO still renders the PR number, and none of the card
  // fields the row never received shows up in the markup.
  const markup = renderRow("pt-BR", {
    decisions: [],
    github: releaseGithubView(cardFixture()),
  })
  expect(markup).toContain("#42")
  expect(markup).not.toContain("abc1234deaffbbcc")
  expect(markup).not.toContain("link-1")
  expect(markup).not.toContain("2026-12-03T00")
})

test("estados de CI distintos, inclusive unknown e none, sem afirmar sucesso", () => {
  // Coverage by case: all six `githubCiStates` render the panel's own label.
  const ciLabels: Record<string, string> = {
    failed: "Verificações com falha",
    neutral: "Verificações neutras",
    none: "Sem verificações",
    pending: "Verificações pendentes",
    succeeded: "Verificações aprovadas",
    unknown: "Estado das verificações desconhecido",
  }
  for (const [state, label] of Object.entries(ciLabels)) {
    const markup = renderRow("pt-BR", {
      decisions: [],
      github: rowFixture({ checkState: state as GithubCiState }),
    })
    expect(markup).toContain(label)
    if (state !== "succeeded")
      expect(markup).not.toContain(">Verificações aprovadas")
  }
})

test("decisões: um gatilho com contagem, um link por destino na rota do Inbox; zero não pede controle", () => {
  // The mocked Link records `to`/params as attributes: the routes are the
  // pending-decision-row's, verbatim.
  const two = renderRow("pt-BR", {
    decisions: [draft, update],
    github: null,
  })
  expect(two).toContain('aria-label="2 decisões para abrir"')
  // Closed on the server: the list (and its routes, proven by the browser
  // half through the Link shim) is not in the SSR markup.
  expect(two).not.toContain('data-testid="release-pr-detail"')
  expect(two).not.toContain("Rascunho da IA para revisar")

  const zero = renderRow("pt-BR", { decisions: [], github: null })
  expect(zero).not.toContain('data-testid="release-decisions"')
  // The main issue link survives the cluster.
  expect(zero).toContain('data-route="/issues/$issueId"')
  // Condensação abaixo de sm só quando o release existe (o release nulo
  // conta como presente: o cluster é o dono do lado direito da linha);
  // sem release a trilha não ganha a classe. Prova de comportamento em
  // 390px no half do navegador.
  expect(two).toContain("max-sm:hidden")
  expect(zero).toContain("max-sm:hidden")
  expect(renderRow("pt-BR")).not.toContain("max-sm:hidden")
})

test("en: os rótulos novos e reaproveitados saem traduzidos", () => {
  const markup = renderRow("en", {
    decisions: [draft],
    github: { availability: "unavailable" },
  })
  expect(markup).toContain("Link unavailable")
  expect(markup).toContain('aria-label="1 decisions to open"')
  const none = renderRow("en", { decisions: [], github: null })
  expect(none).toContain("No PR")
})

// ─────────────────────────────────────────────────────────────────────
// Behavior in a real browser (esbuild IIFE + Chromium). `@tanstack/react-router`
// and `~icons/*` are in-bundle shims: the Link shim renders the route and
// params it was handed (navigation recorded), the icon stub is a 16px svg.
// The stylesheet is the real product Tailwind output: the same `@tailwindcss/
// node` compiler and oxide scanner the Vite plugin drives, fed with the row's
// own sources. The emitted order of `.hidden` against `.inline-flex` is part
// of what the F2 proof stands on, so no hand-written mirror may stand in.
// ─────────────────────────────────────────────────────────────────────

/** The sources whose classes the visibility proof may depend on. */
const PROOF_SOURCES = [
  "src/components/app/icon-button.tsx",
  "src/components/app/issue-row-release.tsx",
  "src/components/app/issue-row.tsx",
  "src/components/ui/button.tsx",
  "src/components/ui/popover.tsx",
  "src/components/ui/tooltip.tsx",
]

/**
 * Compile the row's utilities with the product's Tailwind engine. The entry
 * is the bare framework stylesheet — the utilities and their emission order
 * are the product's; the theme CSS variables only affect color, which no
 * assertion here reads. Candidates are every word-shaped token of the row's
 * own sources: the compiler keeps the ones that are utilities and drops the
 * rest, so a class added to a source ships without the list drifting.
 */
async function productTailwindCss(): Promise<string> {
  const require = createRequire(import.meta.url)
  const entry = require.resolve("tailwindcss/index.css")
  const [css, ...sources] = await Promise.all([
    readFile(entry, "utf8"),
    ...PROOF_SOURCES.map((rel) => readFile(join(process.cwd(), rel), "utf8")),
  ])
  const candidates = [
    ...new Set(
      sources
        .join("\n")
        .split(/[^A-Za-z0-9!/:.[\]%#()-]+/)
        .filter((token) => /[a-z]/.test(token)),
    ),
  ]
  const compiler = await compile(css, {
    base: process.cwd(),
    onDependency: () => {},
  })
  return compiler.build(candidates)
}

interface MountOptions {
  decisions?: IssueReleaseDecision[]
  github?: Record<string, unknown> | null
  locale?: "en" | "pt-BR"
  release?: boolean
}

declare global {
  interface Window {
    __fetches: number
    __linkFixture: (
      overrides?: Record<string, unknown>,
    ) => Record<string, unknown>
    __mountRow: (options: MountOptions) => void
    __nav: Array<{ href: string; to: string }>
  }
}

let rowScript = ""

beforeAll(async () => {
  const routerShim: Plugin = {
    name: "router-shim",
    setup(b) {
      b.onResolve({ filter: /^@tanstack\/react-router$/ }, () => ({
        namespace: "shim",
        path: "router",
      }))
      b.onResolve({ filter: /^~icons\// }, (args) => ({
        namespace: "shim",
        path: args.path,
      }))
      b.onLoad({ filter: /.*/, namespace: "shim" }, (args) =>
        args.path === "router"
          ? {
              contents: `
                import * as React from "react"
                export function Link(props) {
                  const href = String(props.to).replace(/\\$\\w+/g, function (seg) {
                    return encodeURIComponent(String((props.params || {})[seg.slice(1)] ?? ""))
                  })
                  return React.createElement("a", {
                    className: props.className,
                    href,
                    "data-route": props.to,
                    onClick: function (event) {
                      event.preventDefault()
                      window.__nav.push({ href, to: props.to })
                    },
                  }, props.children)
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }
          : {
              contents: `
                import * as React from "react"
                export default function Icon(props) {
                  return React.createElement("svg", Object.assign({ width: 16, height: 16 }, props))
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            },
      )
    },
  }
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    plugins: [routerShim],
    stdin: {
      contents: `
        import * as React from "react"
        import { createRoot } from "react-dom/client"
        import { TooltipProvider } from "@/components/ui/tooltip"
        import { I18nProvider } from "@/lib/i18n/context"
        import { IssueRow } from "@/components/app/issue-row"

        window.__nav = []
        window.__fetches = 0
        window.fetch = function () {
          window.__fetches += 1
          return Promise.resolve(new Response(""))
        }

        window.__linkFixture = function (overrides) {
          // The list transport: the six allowed fields only (F1).
          return Object.assign(
            {
              availability: "available",
              canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
              checkState: "succeeded",
              prNumber: 42,
              prState: "open",
              quality: "fresh",
            },
            overrides,
          )
        }

        let root = null
        window.__mountRow = function (options) {
          if (!root) root = createRoot(document.getElementById("root"))
          const issue = {
            assigneeName: "Ana Beltrão",
            createdAt: "2026-12-01T10:00:00Z",
            dueDate: "2026-12-30",
            id: "iss-1",
            key: "CIN-141",
            priority: "medium",
            status: "in_progress",
            subIssueCount: 2,
            title: "Publicar a versão 1.7.0",
          }
          const release =
            options.release === false
              ? undefined
              : {
                  github: options.github === undefined ? null : options.github,
                  decisions: options.decisions ?? [],
                }
          root.render(
            React.createElement(
              I18nProvider,
              { locale: options.locale ?? "pt-BR" },
              React.createElement(
                TooltipProvider,
                null,
                React.createElement(IssueRow, { issue, release }),
              ),
            ),
          )
        }
      `,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    write: false,
  })
  rowScript = bundle.outputFiles[0]?.text ?? ""
  harnessCss = await productTailwindCss()
  // F2 stands on the emission order of the real engine: `.hidden` comes
  // before `.inline-flex`, so a base display utility on the anchor would
  // beat the hiding rule below `md` (the regression this file pins).
  expect(harnessCss.indexOf(".hidden")).toBeLessThan(
    harnessCss.indexOf(".inline-flex"),
  )
  expect(harnessCss).toContain(".md\\:inline-flex")
  expect(harnessCss).toContain(".md\\:hidden")
})

/** The product-compiled stylesheet the browser page is given. */
let harnessCss = ""

async function withRow(
  options: MountOptions & { viewport?: { height: number; width: number } },
  run: (page: Page) => Promise<void>,
) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("http://row.test/**", (route) =>
      route.fulfill({
        body: '<html><body><div id="root"></div></body></html>',
        contentType: "text/html",
        status: 200,
      }),
    )
    await page.goto("http://row.test/")
    if (options.viewport !== undefined) {
      await page.setViewportSize(options.viewport)
    }
    await page.addStyleTag({ content: harnessCss })
    await page.addScriptTag({ content: rowScript })
    await page.evaluate((opts) => window.__mountRow(opts), options)
    await run(page)
    if (errors.length > 0) throw new Error(errors.join(" | "))
  } finally {
    await browser.close()
  }
}

test("desktop: o resumo é âncora do PR e o gatilho abre cada destino pela rota do Inbox", async () => {
  await withRow(
    {
      decisions: [draft, update],
      github: {
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: "failed",
        prNumber: 42,
        prState: "open",
        quality: "fresh",
      },
      viewport: { height: 800, width: 1280 },
    },
    async (page) => {
      // The cluster renders inline: the anchor shows number and CI state
      // (its accessible name comes from the content, the title is the
      // GitHub hint).
      const anchor = page.getByRole("link", { name: /#42/ })
      await anchor.waitFor({ state: "visible" })
      expect(await anchor.textContent()).toContain("Verificações com falha")
      await page
        .getByRole("button", { name: "2 decisões para abrir" })
        .waitFor({ state: "visible" })
      // Open the decisions group: one link per destination, routes verbatim.
      await page.getByTestId("release-decisions").click()
      const list = page.getByTestId("release-decisions-list")
      await list.waitFor({ state: "visible" })
      const runLink = list.getByRole("link", {
        name: "Rascunho da IA para revisar",
      })
      const projectLink = list.getByRole("link", {
        name: "Update do projeto atrasado",
      })
      expect(await runLink.getAttribute("href")).toBe("/assistant/runs/run-7")
      expect(await projectLink.getAttribute("href")).toBe("/projects/proj-3")
      // Choosing a destination travels there (the shim records route and
      // params, in the order clicked — a single entry, one navigation).
      await runLink.click()
      await expect
        .poll(async () => page.evaluate(() => window.__nav.length))
        .toBe(1)
      expect(await page.evaluate(() => window.__nav)).toEqual([
        { href: "/assistant/runs/run-7", to: "/assistant/runs/$runId" },
      ])
      // No duplicated PR link: one visible anchor to GitHub with the popover
      // open (the decision links point at app routes, the narrow variant is
      // display-none below `md` and the detail anchor is not mounted).
      expect(await page.locator('a[href*="github.com"]:visible').count()).toBe(
        1,
      )
      // The row makes no requests of its own.
      expect(await page.evaluate(() => window.__fetches)).toBe(0)
    },
  )
})

test("390px: o resumo condensado abre a leitura completa e o link do PR; foco por teclado volta ao gatilho", async () => {
  await withRow(
    {
      decisions: [draft],
      github: {
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: "failed",
        prNumber: 42,
        prState: "open",
        quality: "stale",
      },
      viewport: { height: 800, width: 390 },
    },
    async (page) => {
      // The desktop anchor is hidden (one exists, not visible); the title
      // keeps a layout box.
      const blank = page.locator('a[target="_blank"]')
      expect(await blank.count()).toBe(1)
      expect(await blank.first().isVisible()).toBe(false)
      await page
        .locator('a[data-route="/issues/$issueId"]')
        .waitFor({ state: "visible" })
      const trigger = page.getByRole("button", {
        name: "Detalhes do pull request #42",
      })
      await trigger.waitFor({ state: "visible" })
      const box = await trigger.boundingBox()
      expect(box).not.toBeNull()
      expect(box?.height).toBeGreaterThanOrEqual(28)
      expect(box?.width).toBeGreaterThanOrEqual(28)
      // The amendment's layout proof: with a release the secondary trail
      // (labels, due, assignee, created) retires below `sm`, so every
      // control keeps its own width, overlaps nothing and stays on the line.
      expect(await page.locator('[data-slot="issue-meta"]').isVisible()).toBe(
        false,
      )
      const rowBox = await page.locator('[data-slot="issue-row"]').boundingBox()
      if (!rowBox) throw new Error("The issue row has no layout box")
      const boxes = (
        await Promise.all(
          [
            page.locator('a[data-route="/issues/$issueId"]'),
            trigger,
            page.getByTestId("release-decisions"),
          ].map(async (locator) => locator.boundingBox()),
        )
      ).filter((candidate) => candidate !== null)
      expect(boxes).toHaveLength(3)
      for (const candidate of boxes) {
        expect(candidate.x).toBeGreaterThanOrEqual(rowBox.x - 0.5)
        expect(candidate.x + candidate.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width + 0.5,
        )
      }
      // No overlap: ordered by x, each control ends where the next starts.
      const ordered = boxes.sort((left, right) => left.x - right.x)
      for (let index = 1; index < ordered.length; index += 1) {
        expect(ordered[index].x).toBeGreaterThanOrEqual(
          ordered[index - 1].x + ordered[index - 1].width,
        )
      }
      // The number-carrying controls own their width: the PR trigger holds
      // icon + number + chevron, the decision button its 28px box.
      expect(box?.width).toBeGreaterThanOrEqual(40)
      const decisionsBox = await page
        .getByTestId("release-decisions")
        .boundingBox()
      expect(decisionsBox?.width).toBeGreaterThanOrEqual(28)
      // Keyboard: Enter opens, Escape returns focus to the trigger.
      await trigger.focus()
      await page.keyboard.press("Enter")
      const detail = page.getByTestId("release-pr-detail")
      await detail.waitFor({ state: "visible" })
      const detailText = (await detail.textContent()) ?? ""
      expect(detailText).toContain("Verificações com falha")
      expect(detailText).toContain("Leitura desatualizada")
      expect(detailText).toContain("Aberto")
      expect(
        await detail
          .getByRole("link", { name: "Abrir pull request no GitHub" })
          .getAttribute("href"),
      ).toBe("https://github.com/zommehq/cinzel/pull/42")
      await page.keyboard.press("Escape")
      await expect
        .poll(async () => page.getByTestId("release-pr-detail").count())
        .toBe(0)
      expect(
        await page.evaluate(() =>
          document.activeElement?.getAttribute("aria-label"),
        ),
      ).toBe("Detalhes do pull request #42")
      // No horizontal overflow past the viewport at phone width.
      expect(
        await page.evaluate(
          () =>
            document.documentElement.getBoundingClientRect().right <=
            window.innerWidth,
        ),
      ).toBe(true)
    },
  )
})

test("a nova prop substitui a antiga; sem ações o popover se retira e o foco segue utilizável", async () => {
  await withRow(
    {
      decisions: [draft, update],
      github: {
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: "succeeded",
        prNumber: 42,
        prState: "open",
        quality: "fresh",
      },
      viewport: { height: 800, width: 1280 },
    },
    async (page) => {
      // A swap while the popover is open replaces the data in place.
      await page.getByTestId("release-decisions").click()
      await page
        .getByRole("link", { name: "Update do projeto atrasado" })
        .waitFor({ state: "visible" })
      await page.evaluate(
        (decisions) => {
          window.__mountRow({
            decisions,
            github: window.__linkFixture({
              checkState: "pending",
              quality: "stale",
            }),
          })
        },
        [update],
      )
      expect(
        await page
          .getByRole("link", { name: "Rascunho da IA para revisar" })
          .count(),
      ).toBe(0)
      expect(
        await page
          .getByRole("link", { name: "Update do projeto atrasado" })
          .count(),
      ).toBe(1)
      expect(
        await page.getByTestId("release-pr").first().getAttribute("data-state"),
      ).toBe("stale")

      // The actions stop existing: the control and the open popover retire,
      // focus is not stranded on a removed node and keyboard keeps working.
      await page.evaluate(() =>
        window.__mountRow({ decisions: [], github: null }),
      )
      expect(await page.getByTestId("release-decisions").count()).toBe(0)
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="release-decisions-list"]') ===
          null,
      )
      const stranded = await page.evaluate(
        () =>
          document.activeElement === null ||
          !document.body.contains(document.activeElement),
      )
      expect(stranded).toBe(false)
      await page.keyboard.press("Tab")
      expect(
        await page.evaluate(
          () =>
            document.activeElement !== null &&
            document.activeElement !== document.body,
        ),
      ).toBe(true)
    },
  )
})
