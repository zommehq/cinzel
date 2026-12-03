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

test("vínculo indisponível oculta a URL e mantém a remoção do editor", () => {
  // Mutation captured: revealing the projection's url/name/sha on an
  // unavailable link, or hiding remove, breaks these two renders.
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
  const reader = renderPanel("pt-BR", state, true)
  expect(reader).toContain(">Vínculo indisponível<")
  expect(reader).not.toContain("Desvincular")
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
  enabled?: boolean
  intervalMs?: number
  key?: string
  projection?: Record<string, unknown> | null
  readOnly?: boolean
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

        async function fakeReload() {
          const d = deferred()
          window.__readDefs.push(d)
          return d.promise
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
        window.__mountPanel = function (options) {
          // The route's own state form: { enabled, link } and nothing else.
          const state = {
            enabled: options.enabled !== false,
            link: options.projection === undefined ? null : options.projection,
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
                key: options.key ?? "panel",
                linkPr: fakeLink,
                readOnly: options.readOnly === true,
                reload: fakeReload,
                reloadIntervalMs: options.intervalMs ?? 100,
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
    await page.addScriptTag({ content: panelScript })
    await page.evaluate((opts) => window.__mountPanel(opts), options)
    await run(page)
    if (errors.length > 0) throw new Error(errors.join(" | "))
  } finally {
    await browser.close()
  }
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

test("a troca de issue por key descarta a leitura pendente da issue antiga", async () => {
  // Mutation captured: dropping the `mounted.current` drop in `runRead`
  // applies issue A's late answer to issue B's panel, so B would show
  // A's url after the remount.
  // React 19 makes a post-unmount `setState` a silent no-op, so the proof
  // here is the DOM and the collected page errors: issue A's late answer
  // must not touch the panel of the remounted issue B.
  await withPanel({ key: "issue-A", projection: mountLink() }, async (page) => {
    await expect
      .poll(async () => page.evaluate(() => window.__readDefs.length))
      .toBe(1)
    // Remount as another issue (the route isolates by key). A's in-flight
    // read stays pending at index 0; B's reads append behind it.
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
    await page.evaluate(() => {
      window.__staleRead.resolve({
        enabled: true,
        link: window.__linkFixture({
          canonicalUrl: "https://github.com/terceira-org/leitura-antiga/pull/3",
          quality: "fresh",
        }),
      })
    })
    // B keeps its own presentation: A's late answer changed nothing.
    await page.waitForTimeout(150)
    await expect(page.getByText("leitura-antiga").count()).resolves.toBe(0)
    await expectVisibleText(
      page,
      "https://github.com/outra-org/outro-repo/pull/7",
    )
  })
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
