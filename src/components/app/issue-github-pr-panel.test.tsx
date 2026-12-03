import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, expect, test } from "vitest"
import {
  IssueGithubPrPanel,
  type IssueGithubPrReadState,
} from "@/components/app/issue-github-pr-panel"
import { I18nProvider } from "@/lib/i18n/context"
import type { GithubPrLinkView } from "@/server/commands/github-pr"

const NOW = new Date("2026-12-03T00:00:00Z")

/**
 * `quality` is the scheduler's contract on an available link; HEAD's domain
 * type may not carry it yet (the widening lives in the component), so the
 * fixture accepts it as an extra key.
 */
type LinkFixtureOverrides = Partial<GithubPrLinkView> & {
  quality?: "awaiting" | "fresh" | "stale"
}

function linkFixture(overrides: LinkFixtureOverrides = {}): GithubPrLinkView {
  return {
    availability: "available",
    canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
    checkState: "succeeded",
    headSha: "abc1234",
    id: "link-1",
    lastReadAt: NOW,
    nextReadAt: NOW,
    prNumber: 42,
    prState: "open",
    ...overrides,
  } as GithubPrLinkView
}

function renderPanel(
  locale: "pt-BR" | "en",
  state: IssueGithubPrReadState,
  readOnly = false,
) {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <IssueGithubPrPanel
        initialState={state}
        linkPr={async () => null}
        readOnly={readOnly}
        reload={async () => state}
        unlinkPr={async () => null}
      />
    </I18nProvider>,
  )
}

// ─────────────────────────────────────────────────────────────────────
// First paint (SSR markup): structure, states and both locales.
// ─────────────────────────────────────────────────────────────────────

test("sem configuração e sem vínculo, ou leitura sem vínculo, o bloco não existe", () => {
  // Mutation captured: rendering the form without an enabled configuration
  // (or in a read-only view) leaks the write affordance into the aside.
  expect(renderPanel("pt-BR", { enabled: false, link: null }).trim()).toBe("")
  expect(renderPanel("en", { enabled: false, link: null }, true).trim()).toBe(
    "",
  )
  expect(renderPanel("pt-BR", { enabled: true, link: null }, true).trim()).toBe(
    "",
  )
})

test("pt-BR: vínculo lido mostra URL canônica, estados e ações de escrita", () => {
  // Mutation captured: dropping `readOnly`'s effect on the actions row, or
  // the hydration gate on the instant, breaks these assertions.
  const markup = renderPanel("pt-BR", {
    enabled: true,
    link: linkFixture({ quality: "fresh" }),
  })
  expect(markup).toContain("Pull request do GitHub")
  expect(markup).toContain("Pull request #42")
  const anchor = /<a[^>]*>/.exec(markup)
  expect(anchor?.[0]).toContain(
    'href="https://github.com/zommehq/cinzel/pull/42"',
  )
  expect(anchor?.[0]).toContain('target="_blank"')
  expect(anchor?.[0]).toContain('rel="noopener noreferrer"')
  expect(markup).toContain("Abrir pull request no GitHub")
  expect(markup).toContain(">Aberto</span>")
  expect(markup).toContain(">Verificações aprovadas</span>")
  expect(markup).toContain(">Leitura recente</span>")
  // The instant is gated on hydration: the server markup keeps the slot but
  // carries no date text.
  expect(markup).toContain('data-testid="github-pr-last-read"></span>')
  expect(markup).toContain("Trocar pull request")
  expect(markup).toContain("Desvincular")
})

test("qualidade: o valor do servidor vence; sem ele, só a ausência de leitura", () => {
  // Focal coverage for the scheduler contract: the link's `quality` carries
  // the presentation on every path; a baseline link without the field falls
  // back to the `lastReadAt` absence rule, never to a timestamp estimate.
  const waiting = renderPanel("pt-BR", {
    enabled: true,
    link: linkFixture({ lastReadAt: null }),
  })
  expect(waiting).toContain(">Aguardando a primeira leitura</span>")
  expect(waiting).not.toContain('data-testid="github-pr-last-read"')
  const stale = renderPanel("pt-BR", {
    enabled: true,
    link: linkFixture({ quality: "stale" }),
  })
  expect(stale).toContain(">Leitura desatualizada</span>")
  expect(stale).not.toContain(">Leitura recente</span>")
  // `awaiting` with a cached read still waits: the server's word, not the
  // presence of a date, decides.
  const awaiting = renderPanel("pt-BR", {
    enabled: true,
    link: linkFixture({ quality: "awaiting" }),
  })
  expect(awaiting).toContain(">Aguardando a primeira leitura</span>")
  // Baseline compatibility: no quality, a cached read reads as fresh.
  const baseline = renderPanel("pt-BR", {
    enabled: true,
    link: linkFixture(),
  })
  expect(baseline).toContain(">Leitura recente</span>")
})

test("read-only não oferece escrita", () => {
  // Mutation captured: rendering the actions row regardless of `readOnly`
  // puts "Desvincular" in the markup of a read-only card.
  const markup = renderPanel(
    "en",
    { enabled: true, link: linkFixture({ quality: "fresh" }) },
    true,
  )
  expect(markup).toContain("https://github.com/zommehq/cinzel/pull/42")
  expect(markup).not.toContain("Unlink")
  expect(markup).not.toContain("Change pull request")
})

test("vínculo indisponível oculta a URL, recolha com integração ligada e só remove sem ela", () => {
  // Mutation captured: revealing the projection's url/name/sha on an
  // unavailable link, hiding remove, gating the re-confirm affordance on
  // `available` only (F5), or ignoring `enabled` for it, breaks one of
  // these renders.
  const state: IssueGithubPrReadState = {
    enabled: true,
    link: { availability: "unavailable", linkId: "link-9" },
  }
  const editable = renderPanel("pt-BR", state)
  expect(editable).toContain(">Vínculo indisponível<")
  expect(editable).not.toContain("github.com")
  expect(editable).not.toContain("#42")
  expect(editable).toContain("Desvincular")
  expect(editable).not.toContain("Trocar pull request")
  // With the integration on, pasting a fresh URL stays an available action.
  expect(editable).toContain("Vincular pull request")
  // Without the integration, removal is the only action.
  const offline = renderPanel("pt-BR", {
    enabled: false,
    link: { availability: "unavailable", linkId: "link-9" },
  })
  expect(offline).toContain(">Vínculo indisponível<")
  expect(offline).toContain("Desvincular")
  expect(offline).not.toContain("Vincular pull request")
  // Read mode never shows a write.
  const reader = renderPanel("pt-BR", state, true)
  expect(reader).toContain(">Vínculo indisponível<")
  expect(reader).not.toContain("Desvincular")
  expect(reader).not.toContain("Vincular pull request")
})

test("en: os seis estados de CI e os estados do PR têm rótulos distintos", () => {
  // Mutation captured: collapsing two CI states into one label fails exactly
  // one of these six renders.
  const ciLabels: Record<string, string> = {
    none: "No checks",
    pending: "Checks pending",
    failed: "Checks failed",
    succeeded: "Checks passed",
    neutral: "Checks neutral",
    unknown: "Checks state unknown",
  }
  for (const [state, label] of Object.entries(ciLabels)) {
    const markup = renderPanel("en", {
      enabled: true,
      link: linkFixture({
        checkState: state as GithubPrLinkView["checkState"],
        quality: "fresh",
      }),
    })
    expect(markup).toContain(`>${label}</span>`)
  }
  const closed = renderPanel("en", {
    enabled: true,
    link: linkFixture({ prState: "closed", quality: "fresh" }),
  })
  expect(closed).toContain(">Closed</span>")
  const merged = renderPanel("en", {
    enabled: true,
    link: linkFixture({ prState: "merged", quality: "fresh" }),
  })
  expect(merged).toContain(">Merged</span>")
  const unread = renderPanel("en", {
    enabled: true,
    link: linkFixture({ checkState: null, lastReadAt: null, prState: null }),
  })
  expect(unread).toContain(">Waiting for the first read</span>")
})

// ─────────────────────────────────────────────────────────────────────
// Behavior in a real browser. Setup copied from
// `team-workspace-move-dialog.test.tsx` (esbuild IIFE bundle + chromium via
// Playwright, page errors collected). The three route functions are
// stand-ins that answer through deferreds the test resolves, so the
// component's own sequencing (read/mutation interleaving, double-submit
// lock, unmount drop) runs for real.
// ─────────────────────────────────────────────────────────────────────

interface MountOptions {
  /** When set, the page gets this column width and a CSS mirror of the utilities the panel uses (F9 layout proof). */
  columnWidthPx?: number
  enabled?: boolean
  intervalMs?: number
  key?: string
  projection?: Record<string, unknown> | null
  readOnly?: boolean
  viewport?: { height: number; width: number }
}

declare global {
  interface Window {
    __linkArgs: string[]
    __linkDefs: Array<{
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }>
    __linkFixture: (
      overrides?: Record<string, unknown>,
    ) => Record<string, unknown>
    __readDefs: Array<{
      issue: string
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }>
    __readsFor: (issue: string) => Array<{
      issue: string
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }>
    __staleRead: {
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }
    __unlinkArgs: string[]
    __unlinkDefs: Array<{
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }>
    __mountPanel: (options: MountOptions) => void
  }
}

let panelScript = ""

beforeAll(async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    stdin: {
      contents: `
        import * as React from "react"
        import { createRoot } from "react-dom/client"
        import { I18nProvider } from "@/lib/i18n/context"
        import { IssueGithubPrPanel } from "@/components/app/issue-github-pr-panel"

        window.__linkArgs = []
        window.__unlinkArgs = []
        window.__readDefs = []
        window.__linkDefs = []
        window.__unlinkDefs = []

        // The live-link projection in the page's own form: dates are real
        // Date objects, because the component hands them to Intl.
        window.__linkFixture = function (overrides) {
          const read = new Date("2026-12-03T00:00:00Z")
          return Object.assign(
            {
              availability: "available",
              canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
              checkState: "succeeded",
              headSha: "abc1234",
              id: "link-1",
              lastReadAt: read,
              nextReadAt: read,
              prNumber: 42,
              prState: "open",
            },
            overrides,
          )
        }

        function deferred() {
          let resolve
          let reject
          const promise = new Promise((res, rej) => { resolve = res; reject = rej })
          return { promise, resolve, reject }
        }

        async function fakeReload(issue) {
          const d = deferred()
          d.issue = issue
          window.__readDefs.push(d)
          return d.promise
        }
        window.__readsFor = function (issue) {
          return window.__readDefs.filter(function (d) { return d.issue === issue })
        }
        async function fakeLink(url) {
          window.__linkArgs.push(url)
          const d = deferred()
          window.__linkDefs.push(d)
          return d.promise
        }
        async function fakeUnlink(id) {
          window.__unlinkArgs.push(id)
          const d = deferred()
          window.__unlinkDefs.push(d)
          return d.promise
        }

        let root = null
        // The cadence belongs to the mounted instance: a loader
        // revalidation push that says nothing about it must not silently
        // retime the component (a recreated 100 ms interval would tick
        // reads that the test wants to attribute to arbitration only).
        let liveIntervalMs = 100
        window.__mountPanel = function (options) {
          // The route's own state form: { enabled, link } and nothing else.
          // Each call passes a fresh object, like a loader revalidation does.
          const state = {
            enabled: options.enabled !== false,
            link: options.projection === undefined ? null : options.projection,
          }
          // The label is bound per mount call so each mounted instance's
          // reads carry its own issue key, even after a remount.
          const issueKey = options.key ?? "panel"
          if (options.intervalMs !== undefined) {
            liveIntervalMs = options.intervalMs
          }
          if (root === null) {
            root = createRoot(document.getElementById("root"))
          }
          root.render(
            React.createElement(
              I18nProvider,
              { locale: "pt-BR" },
              React.createElement(IssueGithubPrPanel, {
                initialState: state,
                key: issueKey,
                linkPr: fakeLink,
                readOnly: options.readOnly === true,
                reload: function () {
                  return fakeReload(issueKey)
                },
                reloadIntervalMs: liveIntervalMs,
                unlinkPr: fakeUnlink,
              }),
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
  panelScript = bundle.outputFiles[0]?.text ?? ""
})

/**
 * A CSS mirror of the utilities the panel's rows use, so the layout proof
 * measures the geometry the real Tailwind build produces (the standalone
 * harness page ships no stylesheet). Only the layout utilities that take
 * part in the F9 measurement.
 */
function layoutProofCss(columnWidthPx: number): string {
  return `
    * { box-sizing: border-box; }
    body { margin: 0; }
    #root { width: ${columnWidthPx}px; }
    .mt-4 { margin-top: 16px; }
    .pt-3 { padding-top: 12px; }
    .mb-2 { margin-bottom: 8px; }
    .flex { display: flex; }
    .flex-col { flex-direction: column; }
    .flex-wrap { flex-wrap: wrap; }
    .gap-1 { gap: 4px; }
    .gap-2 { gap: 8px; }
    .gap-x-2 { column-gap: 8px; }
    .gap-y-0\\.5 { row-gap: 2px; }
    .grid { display: grid; }
    .grid-cols-\\[104px_minmax\\(0\\,1fr\\)\\] { grid-template-columns: 104px minmax(0, 1fr); }
    .items-center { align-items: center; }
    .items-baseline { align-items: baseline; }
    .min-w-0 { min-width: 0px; }
    .block { display: block; }
    .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .text-xs\\/relaxed { font-size: 12px; line-height: 1.625; }
    .underline { text-decoration-line: underline; }
  `
}

async function withPanel(
  options: MountOptions,
  run: (page: Page) => Promise<void>,
) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("http://panel.test/**", (route) =>
      route.fulfill({
        body: '<html><body><div id="root"></div></body></html>',
        contentType: "text/html",
        status: 200,
      }),
    )
    await page.goto("http://panel.test/")
    if (options.viewport !== undefined) {
      await page.setViewportSize(options.viewport)
    }
    await page.addScriptTag({ content: panelScript })
    if (options.columnWidthPx !== undefined) {
      await page.addStyleTag({ content: layoutProofCss(options.columnWidthPx) })
    }
    await page.evaluate((opts) => window.__mountPanel(opts), options)
    await run(page)
    if (errors.length > 0) throw new Error(errors.join(" | "))
  } finally {
    await browser.close()
  }
}

/** Reads this test page recorded for one issue key. */
async function readCount(page: Page, issue: string): Promise<number> {
  return page.evaluate(
    (label) => window.__readDefs.filter((d) => d.issue === label).length,
    issue,
  )
}

async function testidText(page: Page, testId: string): Promise<string> {
  return page.evaluate(
    (id) =>
      document.querySelector(`[data-testid="${id}"]`)?.textContent?.trim() ??
      "",
    testId,
  )
}

async function expectVisibleText(page: Page, text: string) {
  await expect
    .poll(async () => page.getByText(text).first().isVisible())
    .toBe(true)
}

test("vincular: valida antes de chamar, canonicaliza a URL e um duplo clique chama uma vez", async () => {
  // Mutation captured: passing the raw pasted text (not the parsed ref)
  // records the un-canonical string in `__linkArgs`; removing the
  // synchronous `mutating` lock makes the same-turn double click push two
  // entries.
  await withPanel({ projection: null }, async (page) => {
    await page.getByTestId("github-pr-form").waitFor()
    // The browser's `type=url` gate stops junk before submit; anything that
    // passes it still faces the parser: a well-formed URL of another host
    // must show the boundary's message, not a call.
    await page.getByTestId("github-pr-confirm").click()
    await page
      .getByTestId("github-pr-url")
      .fill("https://gitlab.com/a/b/pull/1")
    await page.getByTestId("github-pr-confirm").click()
    await expectVisibleText(page, "Informe a URL de um pull request do GitHub")
    await expect
      .poll(async () => page.evaluate(() => window.__linkArgs.length))
      .toBe(0)
    // The refused write keeps the draft.
    await expect(page.getByTestId("github-pr-url").inputValue()).resolves.toBe(
      "https://gitlab.com/a/b/pull/1",
    )

    await page
      .getByTestId("github-pr-url")
      .fill("https://GitHub.com/ZommeHQ/Cinzel/pull/42?files=1#top")
    // Two native clicks in the same turn: the second arrives before the
    // first one's render, so only the ref (not `disabled`) can stop it.
    await page.getByTestId("github-pr-confirm").evaluate((button) => {
      const el = button as HTMLButtonElement
      el.click()
      el.click()
    })
    await expect
      .poll(async () => page.evaluate(() => window.__linkArgs.length))
      .toBe(1)
    await expect
      .poll(async () => page.evaluate(() => window.__linkArgs[0]))
      .toBe("https://github.com/zommehq/cinzel/pull/42")

    await page.evaluate(() => {
      window.__linkDefs[0].resolve({
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: null,
        headSha: null,
        id: "link-new",
        lastReadAt: null,
        nextReadAt: "2026-12-03T00:00:00.000Z",
        prNumber: 42,
        prState: null,
        // The POST carries the scheduler's quality like the GET does.
        quality: "awaiting",
      })
    })
    await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
    await expectVisibleText(page, "Aguardando a primeira leitura")
    // The freshly linked row carries no read yet: the date slot is absent
    // and the write form closed itself.
    await expect(page.getByTestId("github-pr-last-read").count()).resolves.toBe(
      0,
    )
    await expect(page.getByTestId("github-pr-form").count()).resolves.toBe(0)
  })
}, 30_000)

test("POST idempotente com quality stale apresenta o stale do servidor", async () => {
  // Focal coverage for the amended contract: the idempotent link answer may
  // carry a cached, stale projection; presenting "Leitura recente" instead
  // means the POST path ignored the server's quality.
  await withPanel({ projection: null }, async (page) => {
    await page.getByTestId("github-pr-form").waitFor()
    await page
      .getByTestId("github-pr-url")
      .fill("https://github.com/zommehq/cinzel/pull/42")
    await page.getByTestId("github-pr-confirm").click()
    await expect
      .poll(async () => page.evaluate(() => window.__linkArgs.length))
      .toBe(1)
    await page.evaluate(() => {
      window.__linkDefs[0].resolve(
        window.__linkFixture({
          id: "link-cached",
          quality: "stale",
        }),
      )
    })
    await expectVisibleText(page, "Leitura desatualizada")
  })
}, 30_000)

test("leitura periódica: renova o estado, não sobrepõe leituras e só é obsoleta se o servidor disser", async () => {
  // Mutation captured: dropping the `reading.current` guard lets the next
  // interval tick start a second read while the first is in flight and the
  // length poll sees 2; ignoring the link's `quality` leaves "Leitura
  // recente" where "Leitura desatualizada" must show.
  await withPanel(
    { projection: mountLink({ checkState: "pending" }) },
    async (page) => {
      await expectVisibleText(page, "Verificações pendentes")
      await expect
        .poll(async () => page.evaluate(() => window.__readDefs.length))
        .toBe(1)
      // While the read is in flight, further ticks must not pile up reads.
      await page.waitForTimeout(400)
      await expect(page.evaluate(() => window.__readDefs.length)).resolves.toBe(
        1,
      )

      await page.evaluate(() => {
        window.__readDefs[0].resolve({
          enabled: true,
          link: window.__linkFixture({ quality: "fresh" }),
        })
      })
      await expectVisibleText(page, "Verificações aprovadas")
      await expectVisibleText(page, "Leitura recente")

      await expect
        .poll(async () => page.evaluate(() => window.__readDefs.length))
        .toBe(2)
      await page.evaluate(() => {
        window.__readDefs[1].resolve({
          enabled: true,
          link: window.__linkFixture({ quality: "stale" }),
        })
      })
      await expectVisibleText(page, "Leitura desatualizada")
    },
  )
}, 30_000)

test("leitura em voo antes da remoção não recria o vínculo antigo", async () => {
  // Mutation captured: dropping the `seq.current` bump in `submitRemove`
  // lets the in-flight read land after the unlink and re-render the old
  // link rows (the rows count poll fails).
  await withPanel({ projection: mountLink() }, async (page) => {
    await expect
      .poll(async () => page.evaluate(() => window.__readDefs.length))
      .toBe(1)
    await page.getByTestId("github-pr-remove").click()
    await expect
      .poll(async () => page.evaluate(() => window.__unlinkArgs.join(",")))
      .toBe("link-1")
    await page.evaluate(() => {
      window.__unlinkDefs[0].resolve(null)
    })
    await page.getByTestId("github-pr-form").waitFor()
    // The stale read answers afterwards with the old link and is dropped.
    await page.evaluate(() => {
      window.__readDefs[0].resolve({
        enabled: true,
        link: window.__linkFixture({ quality: "fresh" }),
      })
    })
    await expect
      .poll(async () => page.getByTestId("github-pr-rows").count())
      .toBe(0)
    await expect(page.getByTestId("github-pr-form").count()).resolves.toBe(1)
  })
}, 30_000)

test("conflito na remoção não apaga a apresentação atual", async () => {
  // Mutation captured: applying `setView(null)` before the promise settles
  // (or on rejection) would drop the URL row, and this render would lose
  // the link text; swallowing the rejection would never show the alert.
  await withPanel({ projection: mountLink() }, async (page) => {
    await page.getByTestId("github-pr-remove").click()
    await page.evaluate(() => {
      window.__unlinkDefs[0].reject(new Error("errors.common.conflict"))
    })
    await expectVisibleText(page, "Outra alteração venceu; tente de novo")
    await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
    await expect
      .poll(async () => page.getByTestId("github-pr-remove").isDisabled())
      .toBe(false)
  })
}, 30_000)

test("indisponibilidade oculta a URL anterior e remove pelo linkId", async () => {
  // Mutation captured: keeping the cached `link-1` id after the projection
  // turned unavailable sends the stale id to `unlinkPr` and the args poll
  // sees "link-1" instead of "link-9".
  await withPanel({ projection: mountLink() }, async (page) => {
    await expect
      .poll(async () => page.evaluate(() => window.__readDefs.length))
      .toBe(1)
    await page.evaluate(() => {
      window.__readDefs[0].resolve({
        enabled: true,
        link: { availability: "unavailable", linkId: "link-9" },
      })
    })
    await expectVisibleText(page, "Vínculo indisponível")
    await expect(page.getByTestId("github-pr-url").count()).resolves.toBe(0)
    await page.getByTestId("github-pr-remove").click()
    await expect
      .poll(async () => page.evaluate(() => window.__unlinkArgs.join(",")))
      .toBe("link-9")
    await page.evaluate(() => {
      window.__unlinkDefs[0].resolve(null)
    })
    await page.getByTestId("github-pr-form").waitFor()
  })
}, 30_000)

test("a troca de issue por key encerra as leituras da issue antiga", async () => {
  // Mutations captured: dropping the `mounted.current` drop in `runRead`
  // applies issue A's late answer to issue B's panel, so B would show A's
  // url after the remount; dropping the interval `clearInterval` leaves A's
  // poll cycle alive, and once its in-flight read settles A starts a second
  // read, which the per-issue count poll sees.
  // React 19 makes a post-unmount `setState` a silent no-op, so the proof
  // is the read ledger and the DOM: issue A makes exactly one read, ever.
  await withPanel({ key: "issue-A", projection: mountLink() }, async (page) => {
    await expect.poll(() => readCount(page, "issue-A")).toBe(1)
    // Remount as another issue (the route isolates by key). A's in-flight
    // read stays pending; B's reads carry their own label.
    await page.evaluate(() => {
      window.__staleRead = window.__readDefs[0]
      window.__mountPanel({
        key: "issue-B",
        projection: window.__linkFixture({
          canonicalUrl: "https://github.com/outra-org/outro-repo/pull/7",
          id: "link-b",
        }),
      })
    })
    await expectVisibleText(
      page,
      "https://github.com/outra-org/outro-repo/pull/7",
    )
    await expect.poll(() => readCount(page, "issue-B")).toBe(1)
    // B's first read settles so its cycle can continue afterwards.
    await page.evaluate(() => {
      window.__readsFor("issue-B")[0].resolve({
        enabled: true,
        link: window.__linkFixture({
          canonicalUrl: "https://github.com/outra-org/outro-repo/pull/7",
          id: "link-b",
          quality: "fresh",
        }),
      })
    })
    // A's in-flight read answers late.
    await page.evaluate(() => {
      window.__staleRead.resolve({
        enabled: true,
        link: window.__linkFixture({
          canonicalUrl: "https://github.com/terceira-org/leitura-antiga/pull/3",
          quality: "fresh",
        }),
      })
    })
    // B keeps its own presentation: A's late answer changed nothing, and
    // after several poll windows A never read again while B kept reading.
    await page.waitForTimeout(400)
    await expect(page.getByText("leitura-antiga").count()).resolves.toBe(0)
    await expect
      .poll(() => readCount(page, "issue-A"), { timeout: 200 })
      .toBe(1)
    await expect
      .poll(() => readCount(page, "issue-B"))
      .toBeGreaterThanOrEqual(2)
    await expectVisibleText(
      page,
      "https://github.com/outra-org/outro-repo/pull/7",
    )
  })
}, 30_000)

test("o loader habilita o cartão pela primeira vez e o mantém ligado à issue ao desligar", async () => {
  // Mutation captured: consuming `initialState` only on mount keeps the
  // card absent after the loader enables it, and drops the block when the
  // configuration later turns off with a link still in place.
  await withPanel(
    { enabled: false, projection: null, readOnly: false },
    async (page) => {
      await expect(page.getByTestId("github-pr-panel").count()).resolves.toBe(0)
      await page.waitForTimeout(150)
      // A disabled, unlinked card reads nothing at all.
      await expect(page.evaluate(() => window.__readDefs.length)).resolves.toBe(
        0,
      )
      // First enablement: the form appears and the poll cycle starts for
      // this card (an enabled card watches for a link appearing elsewhere).
      await page.evaluate(() =>
        window.__mountPanel({ enabled: true, projection: null }),
      )
      await page.getByTestId("github-pr-form").waitFor()
      await expect
        .poll(() => readCount(page, "panel"))
        .toBeGreaterThanOrEqual(1)
      // Disablement while linked: the block survives with the rows and the
      // removal, and the write form closes.
      await page.evaluate(() =>
        window.__mountPanel({
          enabled: false,
          projection: window.__linkFixture(),
        }),
      )
      await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
      await expect(page.getByTestId("github-pr-remove").count()).resolves.toBe(
        1,
      )
      await expect(page.getByTestId("github-pr-form").count()).resolves.toBe(0)
    },
  )
}, 30_000)

test("o loader vira a disponibilidade nos dois sentidos", async () => {
  // Mutation captured: applying only the mount snapshot leaves the rows up
  // after the loader turned the link unavailable, and leaves the
  // unavailable notice up after a re-link made it available again.
  await withPanel({ projection: mountLink() }, async (page) => {
    await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
    await page.evaluate(() =>
      window.__mountPanel({
        projection: { availability: "unavailable", linkId: "link-9" },
      }),
    )
    await expectVisibleText(page, "Vínculo indisponível")
    await expect(page.getByTestId("github-pr-url").count()).resolves.toBe(0)
    // Re-confirmation stays offered while enabled, and remove stays put.
    await expect(page.getByTestId("github-pr-relink").count()).resolves.toBe(1)
    await expect(page.getByTestId("github-pr-remove").count()).resolves.toBe(1)
    // Back to available: the rows return with the server's quality.
    await page.evaluate(() =>
      window.__mountPanel({
        projection: window.__linkFixture({ quality: "stale" }),
      }),
    )
    await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
    await expectVisibleText(page, "Leitura desatualizada")
  })
}, 30_000)

test("revalidação do loader durante a escrita não recria o vínculo removido", async () => {
  // Mutations captured: dropping the `mutating.current` guard or the
  // settling window lets the pre-removal snapshot reach the view — either
  // during the write or as a late echo after it — and the removed rows
  // resurrect.
  await withPanel({ projection: mountLink() }, async (page) => {
    await expect.poll(() => readCount(page, "panel")).toBe(1)
    await page.getByTestId("github-pr-remove").click()
    await expect
      .poll(async () => page.evaluate(() => window.__unlinkArgs.join(",")))
      .toBe("link-1")
    // A loader revalidation that read the issue before the removal is
    // handed over while the write is still in flight: its render is
    // dropped without touching the settling window.
    await page.evaluate(() =>
      window.__mountPanel({ projection: window.__linkFixture() }),
    )
    await page.evaluate(() => {
      window.__unlinkDefs[0].resolve(null)
    })
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              document.querySelectorAll('[data-testid="github-pr-form"]')
                .length,
          ),
        { timeout: 5_000 },
      )
      .toBe(1)
    // The late echo proper: after the write settled, a snapshot that still
    // shows the removed link disagrees with the confirmed answer, so the
    // settling window drops it and the form stays.
    await page.evaluate(() =>
      window.__mountPanel({ projection: window.__linkFixture() }),
    )
    await page.waitForTimeout(250)
    await expect(page.getByTestId("github-pr-rows").count()).resolves.toBe(0)
    await expect(page.getByTestId("github-pr-form").count()).resolves.toBe(1)
  })
}, 30_000)

test("estado novo do loader preserva foco e rascunho do formulário", async () => {
  // Mutation captured: resetting the form on a loader update (or keying the
  // form off the projection) drops the typed draft and the caret.
  await withPanel({ projection: mountLink() }, async (page) => {
    await page.getByTestId("github-pr-relink").click()
    // Over an available link the rows carry their own url element: the
    // draft assertions address the form's input inside the form.
    const urlInput = page
      .getByTestId("github-pr-form")
      .getByTestId("github-pr-url")
    await urlInput.fill("https://github.com/zommehq/cinzel/pull/7")
    await urlInput.focus()
    await page.evaluate(() =>
      window.__mountPanel({
        projection: window.__linkFixture({ quality: "stale" }),
      }),
    )
    await expectVisibleText(page, "Leitura desatualizada")
    await expect(urlInput.inputValue()).resolves.toBe(
      "https://github.com/zommehq/cinzel/pull/7",
    )
    await expect(
      page.evaluate(
        () =>
          (document.activeElement as HTMLElement | null)?.getAttribute(
            "data-testid",
          ) ?? "",
      ),
    ).resolves.toBe("github-pr-url")
  })
}, 30_000)

test("eco antigo com o mesmo ID não restaura CI nem qualidade depois do sucesso", async () => {
  // Review F1, interleaving 1: the idempotent POST confirms the same
  // occurrence with failed CI and a stale read; a loader snapshot read
  // before the POST arrives late. The occurrence id is stable across
  // scheduler updates, so identity equality would adopt the pre-POST face
  // (Verificações aprovadas / Leitura recente). The snapshot must be held
  // and arbitrated by a fresh read instead. The mount interval is 60 s, so
  // the read the panel needs can only be an on-demand one.
  await withPanel(
    {
      intervalMs: 60_000,
      projection: { availability: "unavailable", linkId: "link-1" },
    },
    async (page) => {
      await page.getByTestId("github-pr-relink").click()
      await page
        .getByTestId("github-pr-form")
        .getByTestId("github-pr-url")
        .fill("https://github.com/zommehq/cinzel/pull/42")
      await page.getByTestId("github-pr-confirm").click()
      await expect
        .poll(async () => page.evaluate(() => window.__linkArgs.length))
        .toBe(1)
      await page.evaluate(() => {
        window.__linkDefs[0].resolve(
          window.__linkFixture({
            checkState: "failed",
            id: "link-1",
            quality: "stale",
          }),
        )
      })
      await expectVisibleText(page, "Verificações com falha")
      await expectVisibleText(page, "Leitura desatualizada")
      await page.evaluate(() =>
        window.__mountPanel({
          projection: window.__linkFixture({
            checkState: "succeeded",
            id: "link-1",
            quality: "fresh",
          }),
        }),
      )
      await page.waitForTimeout(200)
      expect(await testidText(page, "github-pr-ci")).toBe(
        "Verificações com falha",
      )
      expect(await testidText(page, "github-pr-freshness")).toBe(
        "Leitura desatualizada",
      )
      // Arbitration: the panel asked for a fresh read; its answer (the
      // server, after the POST) closes the window and keeps the face.
      await expect.poll(() => readCount(page, "panel")).toBe(1)
      await page.evaluate(() => {
        window.__readsFor("panel")[0].resolve({
          enabled: true,
          link: window.__linkFixture({
            checkState: "failed",
            id: "link-1",
            quality: "stale",
          }),
        })
      })
      await page.waitForTimeout(150)
      expect(await testidText(page, "github-pr-ci")).toBe(
        "Verificações com falha",
      )
      expect(await testidText(page, "github-pr-freshness")).toBe(
        "Leitura desatualizada",
      )
    },
  )
}, 30_000)

test("indisponível recebido durante um POST falho é aplicado quando a escrita falha", async () => {
  // Review F1, interleaving 2: the row turns unavailable while the POST is
  // in flight and the POST is then rejected. The failed write changed
  // nothing on the server, so the held projection is consistent with the
  // row as it stands and must show when the rejection lands — the old URL
  // must not stay visible until the next periodic read (60 s interval).
  await withPanel(
    { intervalMs: 60_000, projection: mountLink() },
    async (page) => {
      await page.getByTestId("github-pr-relink").click()
      await page
        .getByTestId("github-pr-form")
        .getByTestId("github-pr-url")
        .fill("https://github.com/zommehq/cinzel/pull/42")
      await page.getByTestId("github-pr-confirm").click()
      await expect
        .poll(async () => page.evaluate(() => window.__linkArgs.length))
        .toBe(1)
      await page.evaluate(() =>
        window.__mountPanel({
          projection: { availability: "unavailable", linkId: "link-1" },
        }),
      )
      // Let the loader effect land while the POST is still in flight: the
      // snapshot is held (never adopted mid-write), so the pre-write face
      // stays visible until the write's own outcome.
      await page.waitForTimeout(150)
      await expect(page.getByTestId("github-pr-rows").count()).resolves.toBe(1)
      await page.evaluate(() => {
        window.__linkDefs[0].reject(new Error("errors.common.conflict"))
      })
      await expectVisibleText(page, "Vínculo indisponível")
      // The form stays open with the draft (a refused write keeps it):
      // what must be hidden is the rows block with the old URL.
      await expect
        .poll(() => page.getByTestId("github-pr-rows").count())
        .toBe(0)
      await expectVisibleText(page, "Outra alteração venceu; tente de novo")
      // The isolated failure (no earlier success pending) applies the held
      // snapshot and keeps the draft with it.
      await expect(
        page.getByTestId("github-pr-url").inputValue(),
      ).resolves.toBe("https://github.com/zommehq/cinzel/pull/42")
    },
  )
}, 30_000)

test("projeção nova depois de sucesso e falha é arbitrada por leitura imediata", async () => {
  // Review F1, interleaving 3: a successful POST opens the arbitration
  // window; a second POST is rejected; the authorized update (unavailable)
  // is published after the failure. It must not sit blocked until an echo
  // of the first write or the next interval tick (60 s): the panel
  // requests a fresh read the moment the held update arrives.
  await withPanel(
    { intervalMs: 60_000, projection: mountLink() },
    async (page) => {
      await page.getByTestId("github-pr-relink").click()
      await page
        .getByTestId("github-pr-form")
        .getByTestId("github-pr-url")
        .fill("https://github.com/zommehq/cinzel/pull/42")
      await page.getByTestId("github-pr-confirm").click()
      await expect
        .poll(async () => page.evaluate(() => window.__linkArgs.length))
        .toBe(1)
      await page.evaluate(() => {
        window.__linkDefs[0].resolve(
          window.__linkFixture({ id: "link-2", quality: "fresh" }),
        )
      })
      await expectVisibleText(page, "Leitura recente")
      await page.getByTestId("github-pr-relink").click()
      await page
        .getByTestId("github-pr-form")
        .getByTestId("github-pr-url")
        .fill("https://github.com/zommehq/cinzel/pull/42")
      await page.getByTestId("github-pr-confirm").click()
      await expect
        .poll(async () => page.evaluate(() => window.__linkArgs.length))
        .toBe(2)
      await page.evaluate(() => {
        window.__linkDefs[1].reject(new Error("errors.common.conflict"))
      })
      await expectVisibleText(page, "Outra alteração venceu; tente de novo")
      await page.evaluate(() =>
        window.__mountPanel({
          projection: { availability: "unavailable", linkId: "link-2" },
        }),
      )
      await expect.poll(() => readCount(page, "panel")).toBe(1)
      await page.evaluate(() => {
        window.__readsFor("panel")[0].resolve({
          enabled: true,
          link: { availability: "unavailable", linkId: "link-2" },
        })
      })
      await expectVisibleText(page, "Vínculo indisponível")
      await expect
        .poll(() => page.getByTestId("github-pr-rows").count())
        .toBe(0)
    },
  )
}, 30_000)

// ─────────────────────────────────────────────────────────────────────
// Review CIN-139 (candidate 25f2e2d): the three component-level races.
// F1 keeps a queued re-enablement alive across an arbitration read that
// started before the publish; F2 keeps a pre-write snapshot from being
// applied by a later write's failure while a confirmed write is still in
// arbitration; F3 drops queued reads when the card switches issue.
// ─────────────────────────────────────────────────────────────────────

async function submitReviewPost(
  page: Page,
  url: string,
  options: { expectedPosts: number; relink?: boolean },
): Promise<void> {
  if (options.relink === true) {
    await page.getByTestId("github-pr-relink").click()
  }
  await page
    .getByTestId("github-pr-form")
    .getByTestId("github-pr-url")
    .fill(url)
  await page.getByTestId("github-pr-confirm").click()
  await expect
    .poll(() => page.evaluate(() => window.__linkArgs.length))
    .toBe(options.expectedPosts)
}

test("reativação publicada durante a leitura de arbitragem desligada não fica presa", async () => {
  // Review F1: the removal echo (integration off) starts an arbitration
  // read; the re-enablement lands while that read is in flight. The old
  // disabled answer can neither clear the queued demand nor outrank the
  // publish it started before: a newer read must run and apply.
  await withPanel(
    {
      enabled: false,
      intervalMs: 60_000,
      key: "issue-off",
      projection: { availability: "unavailable", linkId: "link-1" },
    },
    async (page) => {
      await page.getByTestId("github-pr-remove").click()
      await expect
        .poll(() => page.evaluate(() => window.__unlinkArgs))
        .toEqual(["link-1"])
      await page.evaluate(() => window.__unlinkDefs[0].resolve(null))
      await page.getByTestId("github-pr-panel").waitFor({ state: "hidden" })
      // Empty, disabled, nothing waiting: the card stays at rest.
      expect(await readCount(page, "issue-off")).toBe(0)
      await page.evaluate(() =>
        window.__mountPanel({
          enabled: false,
          key: "issue-off",
          projection: null,
        }),
      )
      await expect.poll(() => readCount(page, "issue-off")).toBe(1)
      await page.evaluate(() =>
        window.__mountPanel({ key: "issue-off", projection: null }),
      )
      await page.waitForTimeout(160)
      expect(await readCount(page, "issue-off")).toBe(1)
      await page.evaluate(() => {
        window
          .__readsFor("issue-off")[0]
          .resolve({ enabled: false, link: null })
      })
      await expect.poll(() => readCount(page, "issue-off")).toBe(2)
      expect(await page.getByTestId("github-pr-form").count()).toBe(0)
      await page.evaluate(() => {
        window.__readsFor("issue-off")[1].resolve({ enabled: true, link: null })
      })
      await page.getByTestId("github-pr-form").waitFor()
      expect(await readCount(page, "issue-off")).toBe(2)
    },
  )
}, 30_000)

test("falha na leitura de arbitragem conserva a recuperação da reativação", async () => {
  // Review F1 (transient failure): when the first arbitration read fails
  // instead of answering the stale disabled state, the queued demand still
  // gets its newer read — recovery does not wait for an echo or a tick.
  await withPanel(
    {
      enabled: false,
      intervalMs: 60_000,
      key: "issue-off",
      projection: { availability: "unavailable", linkId: "link-1" },
    },
    async (page) => {
      await page.getByTestId("github-pr-remove").click()
      await expect
        .poll(() => page.evaluate(() => window.__unlinkArgs))
        .toEqual(["link-1"])
      await page.evaluate(() => window.__unlinkDefs[0].resolve(null))
      await page.getByTestId("github-pr-panel").waitFor({ state: "hidden" })
      await page.evaluate(() =>
        window.__mountPanel({
          enabled: false,
          key: "issue-off",
          projection: null,
        }),
      )
      await expect.poll(() => readCount(page, "issue-off")).toBe(1)
      await page.evaluate(() =>
        window.__mountPanel({ key: "issue-off", projection: null }),
      )
      await page.waitForTimeout(160)
      await page.evaluate(() => {
        window.__readsFor("issue-off")[0].reject(new Error("read failed"))
      })
      await expect.poll(() => readCount(page, "issue-off")).toBe(2)
      await page.evaluate(() => {
        window.__readsFor("issue-off")[1].resolve({ enabled: true, link: null })
      })
      await page.getByTestId("github-pr-form").waitFor()
    },
  )
}, 30_000)

test("controle: a leitura desligada que termina antes da reativação é seguida de adoção direta", async () => {
  // Review F1 control (reverse order): the arbitration read settles while
  // the card is still off, so its answer closes the window and the later
  // re-enablement is adopted without a second read.
  await withPanel(
    {
      enabled: false,
      intervalMs: 60_000,
      key: "issue-off",
      projection: { availability: "unavailable", linkId: "link-1" },
    },
    async (page) => {
      await page.getByTestId("github-pr-remove").click()
      await page.evaluate(() => window.__unlinkDefs[0].resolve(null))
      await page.getByTestId("github-pr-panel").waitFor({ state: "hidden" })
      await page.evaluate(() =>
        window.__mountPanel({
          enabled: false,
          key: "issue-off",
          projection: null,
        }),
      )
      await expect.poll(() => readCount(page, "issue-off")).toBe(1)
      await page.evaluate(() => {
        window
          .__readsFor("issue-off")[0]
          .resolve({ enabled: false, link: null })
      })
      await page.waitForTimeout(200)
      expect(await readCount(page, "issue-off")).toBe(1)
      await page.evaluate(() =>
        window.__mountPanel({ key: "issue-off", projection: null }),
      )
      await page.getByTestId("github-pr-form").waitFor()
      expect(await readCount(page, "issue-off")).toBe(1)
    },
  )
}, 30_000)

test("falha na segunda escrita não restaura o snapshot retido durante a primeira", async () => {
  // Review F2, snapshot delivered during the first POST: the first write
  // confirms the replacement; the second POST fails before the ordering
  // read settles. The face held from before the first write must not
  // return to the screen while a re-read is pending; the authoritative
  // read then keeps the confirmed projection.
  const original = "https://github.com/zommehq/cinzel/pull/42"
  const replacement = "https://github.com/zommehq/cinzel/pull/7"
  await withPanel(
    { intervalMs: 60_000, projection: mountLink() },
    async (page) => {
      await submitReviewPost(page, replacement, {
        expectedPosts: 1,
        relink: true,
      })
      await page.evaluate(() =>
        window.__mountPanel({
          projection: window.__linkFixture({ quality: "stale" }),
        }),
      )
      expect(await readCount(page, "panel")).toBe(0)
      await page.evaluate((canonicalUrl) => {
        window.__linkDefs[0].resolve(
          window.__linkFixture({
            canonicalUrl,
            id: "replacement",
            prNumber: 7,
            quality: "fresh",
          }),
        )
      }, replacement)
      await expectVisibleText(page, replacement)
      await expect.poll(() => readCount(page, "panel")).toBe(1)
      await submitReviewPost(page, "https://github.com/zommehq/cinzel/pull/9", {
        expectedPosts: 2,
        relink: true,
      })
      await page.evaluate(() => {
        window.__linkDefs[1].reject(new Error("errors.githubPr.notFound"))
      })
      await page.getByTestId("github-pr-error").waitFor()
      // The pre-write face stays out while the ordering read is pending,
      // and the refused second write keeps its draft.
      expect(await page.getByRole("link", { name: original }).count()).toBe(0)
      await expect(
        page
          .getByTestId("github-pr-form")
          .getByTestId("github-pr-url")
          .inputValue(),
      ).resolves.toBe("https://github.com/zommehq/cinzel/pull/9")
      await page.evaluate((canonicalUrl) => {
        window.__readsFor("panel")[0].resolve({
          enabled: true,
          link: window.__linkFixture({
            canonicalUrl,
            id: "replacement",
            prNumber: 7,
            quality: "fresh",
          }),
        })
      }, replacement)
      await expectVisibleText(page, replacement)
      // The failure's queued demand re-reads for order; both answers agree.
      await expect.poll(() => readCount(page, "panel")).toBe(2)
      await page.evaluate((canonicalUrl) => {
        window.__readsFor("panel")[1].resolve({
          enabled: true,
          link: window.__linkFixture({
            canonicalUrl,
            id: "replacement",
            prNumber: 7,
            quality: "fresh",
          }),
        })
      }, replacement)
      await expectVisibleText(page, replacement)
      expect(await page.getByRole("link", { name: original }).count()).toBe(0)
    },
  )
}, 30_000)

test("snapshot publicado durante a segunda escrita recusada não restaura o vínculo anterior", async () => {
  // Review F2, snapshot delivered during the second POST: the same rule
  // with the retained face handed over while the failing write is in
  // flight. The control of a single refused write (no earlier success) is
  // the test "indisponível recebido durante um POST falho é aplicado
  // quando a escrita falha", which still applies the held snapshot.
  const original = "https://github.com/zommehq/cinzel/pull/42"
  const replacement = "https://github.com/zommehq/cinzel/pull/7"
  await withPanel(
    { intervalMs: 60_000, projection: mountLink({ quality: "stale" }) },
    async (page) => {
      await submitReviewPost(page, replacement, {
        expectedPosts: 1,
        relink: true,
      })
      await page.evaluate((canonicalUrl) => {
        window.__linkDefs[0].resolve(
          window.__linkFixture({
            canonicalUrl,
            id: "replacement",
            prNumber: 7,
            quality: "fresh",
          }),
        )
      }, replacement)
      await expectVisibleText(page, replacement)
      await submitReviewPost(page, "https://github.com/zommehq/cinzel/pull/9", {
        expectedPosts: 2,
        relink: true,
      })
      await page.evaluate(() =>
        window.__mountPanel({
          projection: window.__linkFixture({ quality: "stale" }),
        }),
      )
      // Let the held snapshot land while the second POST is still in
      // flight: the failure below must find it retained, not yet applied.
      await page.waitForTimeout(160)
      await page.evaluate(() => {
        window.__linkDefs[1].reject(new Error("errors.githubPr.notFound"))
      })
      await page.getByTestId("github-pr-error").waitFor()
      expect(await page.getByRole("link", { name: original }).count()).toBe(0)
      await expect.poll(() => readCount(page, "panel")).toBe(1)
      await page.evaluate((canonicalUrl) => {
        window.__readsFor("panel")[0].resolve({
          enabled: true,
          link: window.__linkFixture({
            canonicalUrl,
            id: "replacement",
            prNumber: 7,
            quality: "fresh",
          }),
        })
      }, replacement)
      await expectVisibleText(page, replacement)
      expect(await page.getByRole("link", { name: original }).count()).toBe(0)
    },
  )
}, 30_000)

test("a troca de issue descarta a releitura de arbitragem com GET pendente", async () => {
  // Review F3: a snapshot queued an arbitration read on issue A; a second
  // snapshot queued a re-read behind it. Navigating to B drops the queue:
  // the in-flight answer for A must not launch a further GET for A, and
  // the proof is the per-issue call counter, not the visible projection.
  await withPanel(
    { intervalMs: 60_000, key: "issue-A", projection: null },
    async (page) => {
      await submitReviewPost(
        page,
        "https://github.com/zommehq/cinzel/pull/42",
        {
          expectedPosts: 1,
        },
      )
      await page.evaluate(() => {
        window.__linkDefs[0].resolve(window.__linkFixture({ quality: "fresh" }))
      })
      await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
      await page.evaluate(() =>
        window.__mountPanel({
          key: "issue-A",
          projection: window.__linkFixture({ quality: "stale" }),
        }),
      )
      await expect.poll(() => readCount(page, "issue-A")).toBe(1)
      await page.evaluate(() =>
        window.__mountPanel({
          key: "issue-A",
          projection: window.__linkFixture({
            id: "link-a2",
            quality: "stale",
          }),
        }),
      )
      await page.evaluate(() =>
        window.__mountPanel({
          intervalMs: 100,
          key: "issue-B",
          projection: window.__linkFixture({
            canonicalUrl: "https://github.com/zommehq/cinzel/pull/7",
            id: "link-b",
          }),
        }),
      )
      await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/7")
      await expect.poll(() => readCount(page, "issue-B")).toBe(1)
      await page.evaluate(() => {
        window.__readsFor("issue-A")[0].resolve({
          enabled: true,
          link: window.__linkFixture({ id: "link-A", quality: "fresh" }),
        })
        window.__readsFor("issue-B")[0].resolve({
          enabled: true,
          link: window.__linkFixture({
            canonicalUrl: "https://github.com/zommehq/cinzel/pull/7",
            id: "link-b",
            quality: "fresh",
          }),
        })
      })
      await expect
        .poll(() => readCount(page, "issue-B"))
        .toBeGreaterThanOrEqual(2)
      expect(await readCount(page, "issue-A")).toBe(1)
      await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/7")
    },
  )
}, 30_000)

test.each(["sucesso", "recusa"])(
  "a troca de issue descarta a fila enfileirada durante um POST em %s",
  async (answer) => {
    // Review F3: the loader publishes during the POST (held, re-read
    // queued); the user navigates before the POST settles. Neither the
    // success nor the rejection of A's write may start a GET for A after
    // B took over — the counter proves it.
    await withPanel(
      { intervalMs: 60_000, key: "issue-A", projection: null },
      async (page) => {
        await page
          .getByTestId("github-pr-form")
          .getByTestId("github-pr-url")
          .fill("https://github.com/zommehq/cinzel/pull/42")
        await page.getByTestId("github-pr-confirm").click()
        await expect
          .poll(() => page.evaluate(() => window.__linkDefs.length))
          .toBe(1)
        await page.evaluate(() =>
          window.__mountPanel({ key: "issue-A", projection: null }),
        )
        // The snapshot lands as held while the POST is in flight, and the
        // re-read demand is queued behind the write.
        await page.waitForTimeout(160)
        await page.evaluate(() =>
          window.__mountPanel({
            intervalMs: 100,
            key: "issue-B",
            projection: window.__linkFixture({
              canonicalUrl: "https://github.com/zommehq/cinzel/pull/7",
              id: "link-b",
            }),
          }),
        )
        await expectVisibleText(
          page,
          "https://github.com/zommehq/cinzel/pull/7",
        )
        await expect.poll(() => readCount(page, "issue-B")).toBe(1)
        await page.evaluate((outcome) => {
          if (outcome === "sucesso") {
            window.__linkDefs[0].resolve(window.__linkFixture({ id: "link-A" }))
          } else {
            window.__linkDefs[0].reject(new Error("errors.common.conflict"))
          }
          window.__readsFor("issue-B")[0].resolve({
            enabled: true,
            link: window.__linkFixture({
              canonicalUrl: "https://github.com/zommehq/cinzel/pull/7",
              id: "link-b",
              quality: "fresh",
            }),
          })
        }, answer)
        await expect
          .poll(() => readCount(page, "issue-B"))
          .toBeGreaterThanOrEqual(2)
        expect(await readCount(page, "issue-A")).toBe(0)
      },
    )
  },
  30_000,
)

test("integração desligada com o formulário aberto retira a confirmação e o teclado ainda alcança a remoção", async () => {
  // Review F2: opening the form by keyboard and turning the integration
  // off must remove the write affordances while the removal, driven from
  // the keyboard, stays; a stray Enter after that must not reach the POST
  // with the configuration off, and the unavailable URL stays hidden.
  await withPanel(
    { intervalMs: 60_000, projection: mountLink() },
    async (page) => {
      await page.getByTestId("github-pr-relink").focus()
      await page.keyboard.press("Enter")
      await page.getByTestId("github-pr-form").waitFor()
      await page
        .getByTestId("github-pr-form")
        .getByTestId("github-pr-url")
        .fill("https://github.com/zommehq/cinzel/pull/7")
      await page.evaluate(() =>
        window.__mountPanel({
          enabled: false,
          projection: window.__linkFixture(),
        }),
      )
      await expect
        .poll(() => page.getByTestId("github-pr-form").count())
        .toBe(0)
      await page.keyboard.press("Enter")
      await page.waitForTimeout(150)
      await expect(page.evaluate(() => window.__linkArgs.length)).resolves.toBe(
        0,
      )
      await page.evaluate(() =>
        window.__mountPanel({
          enabled: false,
          projection: { availability: "unavailable", linkId: "link-1" },
        }),
      )
      await expectVisibleText(page, "Vínculo indisponível")
      await expect
        .poll(() => page.getByTestId("github-pr-rows").count())
        .toBe(0)
      await expect(page.getByTestId("github-pr-remove").count()).resolves.toBe(
        1,
      )
      await page.getByTestId("github-pr-remove").focus()
      await page.keyboard.press("Enter")
      await expect
        .poll(async () => page.evaluate(() => window.__unlinkArgs.join(",")))
        .toBe("link-1")
      await page.evaluate(() => {
        window.__unlinkDefs[0].resolve(null)
      })
      // Removed with configuration off: no block, no write affordance.
      await expect
        .poll(() => page.getByTestId("github-pr-panel").count())
        .toBe(0)
    },
  )
}, 30_000)

test("o painel religa pelo loader depois de remover um vínculo com a integração desligada", async () => {
  await withPanel(
    {
      enabled: false,
      intervalMs: 60_000,
      projection: { availability: "unavailable", linkId: "link-1" },
    },
    async (page) => {
      await page.getByTestId("github-pr-remove").click()
      await expect
        .poll(() => page.evaluate(() => window.__unlinkArgs.slice()))
        .toEqual(["link-1"])
      await page.evaluate(() => window.__unlinkDefs[0].resolve(null))
      await expect
        .poll(() => page.getByTestId("github-pr-panel").count())
        .toBe(0)
      expect(await readCount(page, "panel")).toBe(0)

      await page.evaluate(() =>
        window.__mountPanel({ enabled: true, projection: null }),
      )
      await expect.poll(() => readCount(page, "panel")).toBe(1)
      await page.evaluate(() =>
        window.__readDefs[0].resolve({ enabled: true, link: null }),
      )
      await page.getByTestId("github-pr-form").waitFor()
      expect(await page.getByTestId("github-pr-rows").count()).toBe(0)
    },
  )
}, 30_000)

test("vínculo indisponível aceita URL colada e confirma sem remoção prévia", async () => {
  // Mutation captured: gating the form on `projection === null` only (F5's
  // defect) leaves no button to open it over an unavailable link; sending
  // the raw paste instead of the parsed ref records the un-canonical url.
  await withPanel(
    { projection: { availability: "unavailable", linkId: "link-9" } },
    async (page) => {
      await expectVisibleText(page, "Vínculo indisponível")
      await expect(page.getByTestId("github-pr-form").count()).resolves.toBe(0)
      await page.getByTestId("github-pr-relink").click()
      await page.getByTestId("github-pr-form").waitFor()
      // The unavailable snapshot can be abandoned: the form cancels.
      await expect(
        page.getByTestId("github-pr-form-cancel").count(),
      ).resolves.toBe(1)
      await page
        .getByTestId("github-pr-url")
        .fill("https://GitHub.com/ZommeHQ/Cinzel/pull/42?files=1")
      await page.getByTestId("github-pr-confirm").click()
      await expect
        .poll(async () => page.evaluate(() => window.__linkArgs.join(",")))
        .toBe("https://github.com/zommehq/cinzel/pull/42")
      await page.evaluate(() => {
        window.__linkDefs[0].resolve(
          window.__linkFixture({ id: "link-new", quality: "awaiting" }),
        )
      })
      await expectVisibleText(page, "https://github.com/zommehq/cinzel/pull/42")
      await expectVisibleText(page, "Aguardando a primeira leitura")
    },
  )
}, 30_000)

test("URL longa fica na coluna com reticências e a data não encosta na qualidade", async () => {
  // Mutation captured: an inline anchor (no `block`) overflows the minmax(0,1fr)
  // column and clips at the viewport without an ellipsis; bare inline
  // siblings for quality and instant collide with zero gap.
  await withPanel(
    {
      columnWidthPx: 304,
      projection: mountLink({
        canonicalUrl:
          "https://github.com/zommehq/cinzel/pull/4212/files?expand=1#diff-a3f9c7e1b2-long-path",
      }),
      viewport: { height: 800, width: 1280 },
    },
    async (page) => {
      const readGeometry = () =>
        page.evaluate(() => {
          const anchor = document.querySelector<HTMLElement>(
            '[data-testid="github-pr-url"]',
          )
          const freshness = document.querySelector<HTMLElement>(
            '[data-testid="github-pr-freshness"]',
          )
          const date = document.querySelector<HTMLElement>(
            '[data-testid="github-pr-last-read"]',
          )
          if (
            anchor === null ||
            freshness === null ||
            date === null ||
            anchor.parentElement === null
          )
            return null
          const ab = anchor.getBoundingClientRect()
          const db = anchor.parentElement.getBoundingClientRect()
          const fb = freshness.getBoundingClientRect()
          const tb = date.getBoundingClientRect()
          const style = getComputedStyle(anchor)
          // The separation is the flex container's real gap, not a margin
          // that vanishes when the date wraps.
          const wrapStyle = getComputedStyle(
            date.parentElement ?? freshness.parentElement ?? freshness,
          )
          return {
            anchorRight: ab.right,
            colGap: Number.parseFloat(wrapStyle.columnGap) || 0,
            dateBelow: tb.top >= fb.bottom,
            dateGap: tb.left - fb.right,
            dateText: (date.textContent ?? "").trim().length,
            ddRight: db.right,
            display: style.display,
            rowGap: Number.parseFloat(wrapStyle.rowGap) || 0,
            textOverflow: style.textOverflow,
            truncated: anchor.scrollWidth > anchor.clientWidth,
            whiteSpace: style.whiteSpace,
          }
        })
      // The instant appears only after hydration; the geometry stabilises
      // with it.
      await expect
        .poll(async () => (await readGeometry())?.dateText ?? 0)
        .toBeGreaterThan(0)
      for (const viewport of [
        { height: 800, width: 1280 },
        { height: 667, width: 390 },
      ]) {
        await page.setViewportSize(viewport)
        const geometry = await readGeometry()
        expect(geometry).not.toBeNull()
        const g = geometry as NonNullable<
          Awaited<ReturnType<typeof readGeometry>>
        >
        // The anchor is a real box in the column, truncated with an
        // ellipsis (overflowing content, ellipsis computed) and inside it.
        expect(g.display).toBe("block")
        expect(g.textOverflow).toBe("ellipsis")
        expect(g.whiteSpace).toBe("nowrap")
        expect(g.truncated).toBe(true)
        expect(g.anchorRight).toBeLessThanOrEqual(g.ddRight + 0.5)
        // No horizontal overflow past the viewport at phone width.
        await expect(
          page.evaluate(() => document.documentElement.scrollWidth),
        ).resolves.toBeLessThanOrEqual(viewport.width)
        // The date is separated from the quality label by the container's
        // gap, and the row keeps a wrap gap for the narrow column.
        expect(g.dateBelow ? g.colGap : g.dateGap).toBeGreaterThanOrEqual(7)
        expect(g.colGap).toBeGreaterThanOrEqual(8)
        expect(g.rowGap).toBeGreaterThanOrEqual(2)
      }
    },
  )
}, 30_000)

/**
 * The mount fixture crossing into the page as plain data: instants are epoch
 * numbers, which `Intl.DateTimeFormat.format` accepts and `page.evaluate`
 * serializes. In-page resolutions use `window.__linkFixture` (real Dates).
 */
function mountLink(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    availability: "available",
    canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
    checkState: "succeeded",
    headSha: "abc1234",
    id: "link-1",
    lastReadAt: NOW.getTime(),
    nextReadAt: NOW.getTime(),
    prNumber: 42,
    prState: "open",
    ...overrides,
  }
}
