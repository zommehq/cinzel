import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, expect, test, vi } from "vitest"
import {
  isMoveConfirmed,
  isStalePreview,
  MovePreview,
  type TeamMoveDestination,
  TeamWorkspaceMoveDialog,
} from "@/components/app/team-workspace-move-dialog"
import { I18nProvider } from "@/lib/i18n/context"
import { createTranslate } from "@/lib/i18n/dictionary"
import type {
  TeamMovePreviewCut,
  TeamWorkspaceMoveCounts,
  TeamWorkspaceMovePreview,
} from "@/server/commands/team-workspace-move"

/** The dialog needs a router only to leave after a successful move. */
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useLocation: () => ({ pathname: "/", searchStr: "" }),
  useNavigate: () => () => undefined,
  useRouter: () => ({
    invalidate: () => Promise.resolve(),
    navigate: () => undefined,
  }),
}))
/** Render the dialog content in place, without the Base UI portal. */
vi.mock("@/components/ui/dialog", () => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  )
  return {
    Dialog: Wrapper,
    DialogContent: Wrapper,
    DialogDescription: ({ children }: { children: ReactNode }) => (
      <p>{children}</p>
    ),
    DialogFooter: Wrapper,
    DialogHeader: Wrapper,
    DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  }
})
/** The picker is a proven component; the test checks the dialog around it. */
vi.mock("@/components/app/pickers/option-picker", () => ({
  OptionPicker: ({
    options,
    placeholder,
    value,
  }: {
    options: { label: string; value: string }[]
    placeholder: string
    value: string | null
  }) => {
    const current = options.find((row) => row.value === value)
    return (
      <span data-testid="team-move-destination-picker">
        {current?.label ?? placeholder}
      </span>
    )
  },
}))

const destinations: TeamMoveDestination[] = [
  { id: "dst-a", name: "Destino A", slug: "destino-a" },
]

function renderDialog(
  locale: "pt-BR" | "en",
  rows: readonly TeamMoveDestination[] = destinations,
) {
  const preview = vi.fn(async () => {
    throw new Error("not called: static markup runs no effects")
  })
  const move = vi.fn(async () => {
    throw new Error("not called")
  })
  const onClose = vi.fn()
  const markup = renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <TeamWorkspaceMoveDialog
        destinations={rows}
        move={move}
        onClose={onClose}
        preview={preview}
        teamId="t1"
        teamKey="MOV"
        teamName="Mover"
      />
    </I18nProvider>,
  )
  return { markup }
}

/** One zero corpus with a single issue: the minimal real preview. */
function previewFixture(
  overrides: Partial<TeamWorkspaceMovePreview> = {},
): TeamWorkspaceMovePreview {
  const counts: TeamWorkspaceMoveCounts = {
    activityEvents: 0,
    attachments: 0,
    comments: 0,
    cycles: 0,
    documents: 0,
    embeddings: 0,
    initiativeUpdates: 0,
    initiatives: 0,
    intakes: 0,
    issues: 1,
    labels: 0,
    milestones: 0,
    notifications: 0,
    projectUpdates: 0,
    projects: 0,
    renumbered: 0,
    skills: 0,
    views: 0,
  }
  return {
    assignees: [],
    assigneesTotal: 0,
    counts,
    cuts: [],
    cutsTotal: 0,
    labels: [],
    labelsTotal: 0,
    previewHash: "hash",
    refusals: [],
    webhooks: [],
    webhooksTotal: 0,
    ...overrides,
  }
}

function renderPreview(
  preview: TeamWorkspaceMovePreview,
  locale: "pt-BR" | "en" = "pt-BR",
) {
  return renderToStaticMarkup(
    <MovePreview preview={preview} t={createTranslate(() => locale)} />,
  )
}

test("pt-BR: o diálogo abre com o único destino pré-selecionado e o confirmar bloqueado", () => {
  // Mutation captured: dropping the `disabled` wiring on the confirm button
  // would leave it enabled with no preview, and this render catches it.
  const { markup } = renderDialog("pt-BR")
  expect(markup).toContain("Mover time para outro workspace")
  expect(markup).toContain(
    "MOV · Mover vai, com as issues e o que pertence a ele.",
  )
  expect(markup).toContain("Workspace de destino")
  // The single destination is preselected, so the picker shows its name.
  expect(markup).toContain("Destino A")
  // No preview yet: the key input and the preview sections stay out, and
  // the confirm is disabled.
  expect(markup).not.toContain('id="team-move-key"')
  expect(markup).not.toContain("Vai junto")
  const button = /<button[^>]*disabled[^>]*>[^<]*Mover time<\/button>/.exec(
    markup,
  )
  expect(button).not.toBeNull()
})

test("en: the dialog opens with the single destination preselected and the confirm locked", () => {
  // Mutation captured: an untranslated `settings.teamMove.title` would leak
  // the key into the en markup instead of the title text.
  const { markup } = renderDialog("en")
  expect(markup).toContain("Move team to another workspace")
  expect(markup).toContain(
    "MOV · Mover moves with its issues and everything that belongs to it.",
  )
  expect(markup).toContain("Destination workspace")
  expect(markup).toContain("Destino A")
  expect(markup).not.toContain('id="team-move-key"')
  expect(markup).not.toContain("Moves along")
  const button = /<button[^>]*disabled[^>]*>[^<]*Move team<\/button>/.exec(
    markup,
  )
  expect(button).not.toBeNull()
})

test("pt-BR: com mais de um destino, o picker fica no placeholder", () => {
  // Mutation captured: preselecting the first destination instead of none
  // would make the picker show "Destino A" and this assertion fails.
  const { markup } = renderDialog("pt-BR", [
    { id: "dst-a", name: "Destino A", slug: "destino-a" },
    { id: "dst-b", name: "Destino B", slug: "destino-b" },
  ])
  // No preselection: the picker shows the placeholder, not a destination.
  expect(markup).not.toContain("Destino B")
  const picker =
    /<span data-testid="team-move-destination-picker">([^<]*)<\/span>/.exec(
      markup,
    )
  expect(picker?.[1]).toBe("Workspace de destino")
})

test("o confirmar só habilita com a chave do time e hash não vazio, sem diferenciar maiúsculas", () => {
  // Mutation captured: replacing the case-insensitive comparison with an
  // exact one (`typedKey === teamKey`) breaks the lowercase "mov" case, and
  // dropping the `previewHash.length > 0` check enables the empty-hash row.
  const base = {
    previewAvailable: true,
    previewHash: "h1",
    refused: false,
    submitting: false,
    teamKey: "MOV",
  }
  expect(isMoveConfirmed({ ...base, typedKey: "mov" })).toBe(true)
  expect(isMoveConfirmed({ ...base, typedKey: "MOV" })).toBe(true)
  expect(isMoveConfirmed({ ...base, typedKey: "MVo" })).toBe(false)
  expect(isMoveConfirmed({ ...base, typedKey: "mov " })).toBe(false)
  expect(
    isMoveConfirmed({ ...base, previewAvailable: false, typedKey: "MOV" }),
  ).toBe(false)
  expect(isMoveConfirmed({ ...base, refused: true, typedKey: "MOV" })).toBe(
    false,
  )
  expect(isMoveConfirmed({ ...base, submitting: true, typedKey: "MOV" })).toBe(
    false,
  )
  // An empty hash never confirms, even with the right key and no refusal.
  expect(isMoveConfirmed({ ...base, previewHash: "", typedKey: "MOV" })).toBe(
    false,
  )
})

test("a prévia só mostra as contagens maiores que zero e os cortes", () => {
  // Mutation captured: rendering every one of the twelve count keys instead
  // of filtering the zero ones would leak "Projetos 0" into the section.
  const renumbered: TeamMovePreviewCut[] = [
    { fromKey: "DJA-12", id: "i1", kind: "issue_renumbered", toKey: "CIN-3" },
  ]
  const parentCut: TeamMovePreviewCut[] = [
    { id: "i1", kind: "parent_cut", parentId: "p1" },
  ]
  const markup = renderPreview(
    previewFixture({
      counts: { ...previewFixture().counts, issues: 2, renumbered: 3 },
      cuts: [...renumbered, ...parentCut],
      // Total of 7: three renumbered (one listed) plus four non-renumbered
      // (one listed), so the cuts section shows "e mais 3".
      cutsTotal: 7,
      labels: [{ created: true, name: "Bug" }],
      labelsTotal: 2,
    }),
  )
  // Only "Issues" survives the zero filter, with its number.
  expect(markup).toContain("Vai junto")
  expect(markup).toContain("Issues")
  expect(markup).not.toContain("Projetos")
  expect(markup).not.toContain("Milestones")
  expect(markup).not.toContain("Ciclos")
  // The renumbered line is `from → to`, and the rest goes to "e mais N".
  expect(markup).toContain("Renumeradas")
  expect(markup).toContain("DJA-12 → CIN-3")
  expect(markup).toContain("e mais 2")
  // The other cuts get their translated label and the truncated rest: the
  // rest counts the non-renumbered cuts outside the list (7 − 3 renumbered
  // total, minus the one listed).
  expect(markup).toContain("Será cortado")
  expect(markup).toContain("Pai que fica")
  expect(markup).toContain("e mais 3")
  // Labels: the name plus the "nova" badge, and the truncated rest.
  expect(markup).toContain("Bug")
  expect(markup).toContain("nova")
  expect(markup).toContain("e mais 1")
})

test("cuts beyond the renumbered page stay visible", () => {
  // Mutation captured: keying the section on `otherCuts.length` (the cuts
  // the list actually carries) makes the whole "Será cortado" section, the
  // "e mais 1" line included, disappear when the page is all renumbers —
  // the user would confirm one extra cut away with no warning.
  const cuts: TeamMovePreviewCut[] = Array.from({ length: 20 }, (_, i) => ({
    fromKey: `SEC-${i + 1}`,
    id: `i${i}`,
    kind: "issue_renumbered",
    toKey: `MOV-${i + 1}`,
  }))
  const markup = renderPreview(
    previewFixture({
      counts: { ...previewFixture().counts, renumbered: 20 },
      cuts,
      cutsTotal: 21,
    }),
  )
  // Twenty renumbers fill the list, so no non-renumbered cut is shown —
  // but the totals carry one more cut, and it must stay visible.
  expect(markup).toContain("Será cortado")
  expect(markup).toContain("e mais 1")
})

test("as recusas aparecem traduzidas e somem quando a prévia limpa", () => {
  // Mutation captured: rendering the raw refusal key instead of
  // `translateErrorKey` would show "errors.team.keyTaken" in the markup.
  const refused = renderPreview(
    previewFixture({ refusals: ["errors.team.keyTaken"] }),
  )
  expect(refused).toContain("Chave do time já está em uso")
  expect(refused).not.toContain("errors.team.keyTaken")
  // The refusal uses the destructive variant of the preset Alert.
  expect(refused).toContain("text-destructive")
  const clean = renderPreview(previewFixture())
  expect(clean).not.toContain("Chave do time já está em uso")
  expect(clean).not.toContain("text-destructive")
})

test("o CONFLICT do envio é reconhecido pela chave de erro, só ela", () => {
  // Mutation captured: accepting any error as a stale preview would re-run
  // the preview on a validation refusal, not only on the conflict.
  expect(isStalePreview(new Error("errors.common.conflict"))).toBe(true)
  expect(isStalePreview(new Error("errors.team.notFound"))).toBe(false)
  expect(isStalePreview("errors.common.conflict")).toBe(false)
})

// ─────────────────────────────────────────────────────────────────────
// Behavior in a real browser. Setup copied from
// `collab-description.test.tsx` (esbuild IIFE bundle + chromium via
// Playwright, `playwright` imported directly, page errors collected).
// The server functions are test stand-ins injected by props (per the
// brief): the preview and the move answer through deferred promises the
// test resolves, so the dialog's own sequencing, CONFLICT path and
// stale-drop logic run for real.
// ─────────────────────────────────────────────────────────────────────

interface MoveFixture {
  counts: Record<string, number>
  cuts: unknown[]
  labels: unknown[]
  previewHash: string
  refusals: string[]
  webhooks: unknown[]
  [key: string]: unknown
}

declare global {
  interface Window {
    __moveState: {
      closeCalled: boolean
      invalidated: boolean
      navigated: string | null
      previewCalls: number
    }
    __moveDefs: Array<{
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }>
    __previewDefs: Array<{
      reject: (error: unknown) => void
      resolve: (value: unknown) => void
    }>
    __previewFixture: (overrides?: Record<string, unknown>) => MoveFixture
    mountMove: () => void
  }
}

let moveScript = ""

beforeAll(async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    plugins: [
      {
        name: "team-move-browser-stubs",
        setup(plugin) {
          // The router only matters after a successful move; these tests
          // keep the dialog open.
          plugin.onResolve({ filter: /^@tanstack\/react-router$/ }, () => ({
            path: "router",
            namespace: "team-move-test",
          }))
          plugin.onLoad(
            { filter: /^router$/, namespace: "team-move-test" },
            () => ({
              contents: `
              export function useRouter() {
                return {
                  invalidate: async () => { window.__moveState.invalidated = true },
                  navigate: async (to) => { window.__moveState.navigated = to.href },
                }
              }
            `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
          // A plain select keeps the picker contract (value, onSelect,
          // options, placeholder) without the Base UI popup.
          plugin.onResolve(
            { filter: /^@\/components\/app\/pickers\/option-picker$/ },
            () => ({
              path: "option-picker",
              namespace: "team-move-test",
            }),
          )
          plugin.onLoad(
            { filter: /^option-picker$/, namespace: "team-move-test" },
            () => ({
              contents: `
                import * as React from "react"
                export function OptionPicker(props) {
                  const empty = props.value === null || props.value === undefined
                  return React.createElement(
                    "select",
                    {
                      "aria-label": props["aria-label"],
                      "data-testid": props["data-testid"],
                      value: empty ? "" : props.value,
                      onChange: (event) => {
                        if (event.target.value !== "") props.onSelect?.(event.target.value)
                      },
                    },
                    empty
                      ? React.createElement("option", { value: "" }, props.placeholder)
                      : null,
                    ...props.options.map((row) =>
                      React.createElement("option", { key: row.value, value: row.value }, row.label),
                    ),
                  )
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
          // The unplugin-icons virtual modules: the glyph is a DOM detail;
          // the stub keeps the component graph intact.
          plugin.onResolve({ filter: /^~icons\/tabler\/.+$/ }, (args) => ({
            path: `icon-${args.path.split("/").pop()}`,
            namespace: "team-move-test",
          }))
          plugin.onLoad(
            { filter: /^icon-./, namespace: "team-move-test" },
            () => ({
              contents: `
              import * as React from "react"
              export default function Icon(props) {
                return React.createElement("svg", { "aria-hidden": true, ...props })
              }
            `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
        },
      },
    ],
    stdin: {
      contents: `
        import * as React from "react"
        import { createRoot } from "react-dom/client"
        import { I18nProvider } from "@/lib/i18n/context"
        import { TeamWorkspaceMoveDialog } from "@/components/app/team-workspace-move-dialog"

        window.__moveState = {
          closeCalled: false, invalidated: false, navigated: null, previewCalls: 0,
        }
        window.__previewDefs = []
        window.__moveDefs = []

        function deferred() {
          let resolve
          let reject
          const promise = new Promise((res, rej) => { resolve = res; reject = rej })
          return { promise, resolve, reject }
        }

        const destinations = [
          { id: "dst-1", name: "Destino Um", slug: "destino-um" },
          { id: "dst-2", name: "Destino Dois", slug: "destino-dois" },
        ]

        async function fakePreview() {
          window.__moveState.previewCalls += 1
          const d = deferred()
          window.__previewDefs.push(d)
          return d.promise
        }

        async function fakeMove() {
          const d = deferred()
          window.__moveDefs.push(d)
          return d.promise
        }

        window.__previewFixture = function (overrides) {
          const counts = {
            activityEvents: 0, attachments: 0, comments: 0, cycles: 0,
            documents: 0, embeddings: 0, initiativeUpdates: 0, initiatives: 0,
            intakes: 0, issues: 0, labels: 0, milestones: 0, notifications: 0,
            projectUpdates: 0, projects: 0, renumbered: 0, skills: 0, views: 0,
          }
          return Object.assign({
            assignees: [], assigneesTotal: 0, counts, cuts: [], cutsTotal: 0,
            labels: [], labelsTotal: 0, previewHash: "hash", refusals: [],
            webhooks: [], webhooksTotal: 0,
          }, overrides)
        }

        window.mountMove = function () {
          createRoot(document.getElementById("root")).render(
            React.createElement(
              I18nProvider,
              { locale: "pt-BR" },
              React.createElement(TeamWorkspaceMoveDialog, {
                destinations,
                move: fakeMove,
                onClose: () => { window.__moveState.closeCalled = true },
                preview: fakePreview,
                teamId: "team-1",
                teamKey: "MOV",
                teamName: "Mover",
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
  moveScript = bundle.outputFiles[0]?.text ?? ""
})

async function withMoveDialog(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("http://move.test/**", (route) =>
      route.fulfill({
        // The page carries no stylesheet: in production the dialog content
        // wins the stacking over the inert overlay by DOM order at the same
        // z-index; without CSS the fixed overlay would swallow clicks, so
        // the harness makes it click-through (the background is empty).
        body: '<html><head><style>[data-base-ui-inert][role="presentation"]{pointer-events:none!important}</style></head><body><div id="root"></div></body></html>',
        contentType: "text/html",
        status: 200,
      }),
    )
    await page.goto("http://move.test/")
    await page.addScriptTag({ content: moveScript })
    await page.evaluate(() => window.mountMove())
    await page.getByTestId("team-move-destination").waitFor()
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

/** The first `dd` of the "moves along" preview. */
async function expectDdFirst(page: Page, value: string) {
  await expect
    .poll(async () => page.locator("dd").first().textContent())
    .toBe(value)
}

test("a prévia antiga que chega depois da troca de destino não substitui a nova", async () => {
  // Mutation captured: dropping the `seq !== sequence.current` guard in
  // `runPreview` lets the stale answer win — "9" would show and the
  // "Projetos 4" line would appear.
  await withMoveDialog(async (page) => {
    // The first pick starts preview #1, which stays in flight.
    await page
      .getByTestId("team-move-destination")
      .selectOption({ value: "dst-1" })
    // Switching the destination starts preview #2.
    await page
      .getByTestId("team-move-destination")
      .selectOption({ value: "dst-2" })
    // #2 answers first, with its own numbers.
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "h2" })
      preview.counts.issues = 2
      window.__previewDefs[1].resolve(preview)
    })
    await expectVisibleText(page, "Vai junto")
    await expectDdFirst(page, "2")
    // The stale #1 answers afterwards and must be dropped.
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "h1" })
      preview.counts.issues = 9
      preview.counts.projects = 4
      window.__previewDefs[0].resolve(preview)
    })
    await expectDdFirst(page, "2")
    await expect.poll(async () => page.getByText("Projetos").count()).toBe(0)
  })
}, 30_000)

test("um CONFLICT no envio refaz a prévia, limpa a chave e mostra o aviso", async () => {
  // Mutation captured: with `isStalePreview` matching every error, a
  // validation refusal would also re-run the preview; with it matching
  // nothing, the conflict would surface as a plain error and the notice
  // would never show.
  await withMoveDialog(async (page) => {
    await page
      .getByTestId("team-move-destination")
      .selectOption({ value: "dst-1" })
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "h1" })
      preview.counts.issues = 1
      window.__previewDefs[0].resolve(preview)
    })
    await expectVisibleText(page, "Vai junto")
    const confirm = page.getByTestId("team-move-confirm")
    await expect.poll(async () => confirm.isDisabled()).toBe(true)
    await page.getByTestId("team-move-key").fill("mov")
    await expect.poll(async () => confirm.isDisabled()).toBe(false)

    await confirm.click()
    await page.evaluate(() => {
      window.__moveDefs[0].reject(new Error("errors.common.conflict"))
    })
    // The notice appears and the same destination's preview re-ran.
    await expectVisibleText(
      page,
      "A prévia mudou desde que foi aberta. Revise e confirme de novo.",
    )
    await expect
      .poll(async () => page.evaluate(() => window.__moveState.previewCalls))
      .toBe(2)
    // The fresh preview lands: the re-run answered, the key field is
    // empty and the notice stays above it.
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "h2" })
      preview.counts.issues = 3
      window.__previewDefs[1].resolve(preview)
    })
    await expectDdFirst(page, "3")
    await expect
      .poll(async () => page.getByTestId("team-move-key").inputValue())
      .toBe("")
    await expectVisibleText(
      page,
      "A prévia mudou desde que foi aberta. Revise e confirme de novo.",
    )
  })
}, 30_000)

test("recusas aparecem traduzidas e o confirmar fica desabilitado mesmo com a chave", async () => {
  // Mutation captured: if `isMoveConfirmed` stops treating a preview with
  // refusals as refused, the confirm enables right after the key is
  // typed and the disabled poll fails.
  await withMoveDialog(async (page) => {
    await page
      .getByTestId("team-move-destination")
      .selectOption({ value: "dst-1" })
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "h1" })
      preview.counts.issues = 1
      preview.refusals = ["errors.team.keyTaken"]
      window.__previewDefs[0].resolve(preview)
    })
    await expectVisibleText(page, "Chave do time já está em uso")
    await page.getByTestId("team-move-key").fill("mov")
    await expect
      .poll(async () => page.getByTestId("team-move-confirm").isDisabled())
      .toBe(true)
  })
}, 30_000)

test("an empty preview hash never enables confirm", async () => {
  // Mutation captured: dropping the `previewHash.length > 0` check from
  // `isMoveConfirmed` enables the real button for a preview that answers
  // with a blank hash and no refusal, and the disabled poll below fails.
  // Phase A answers `previewHash: ""` for a destination without membership
  // or that does not exist, so such a preview must never confirm.
  await withMoveDialog(async (page) => {
    await page
      .getByTestId("team-move-destination")
      .selectOption({ value: "dst-1" })
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "" })
      preview.counts.issues = 1
      window.__previewDefs[0].resolve(preview)
    })
    await expectVisibleText(page, "Vai junto")
    // The key is right and nothing is refused, but the empty hash keeps the
    // real button locked.
    await page.getByTestId("team-move-key").fill("mov")
    await expect
      .poll(async () => page.getByTestId("team-move-confirm").isDisabled())
      .toBe(true)
  })
}, 30_000)

test("two native clicks in the same turn issue one move", async () => {
  // Mutation captured: removing the synchronous `moveLock` ref lets the
  // second native click start a second `move` before the first click's
  // re-render disables the button, so `__moveDefs` would hold two entries
  // and the length poll fails.
  await withMoveDialog(async (page) => {
    await page
      .getByTestId("team-move-destination")
      .selectOption({ value: "dst-1" })
    await page.evaluate(() => {
      const preview = window.__previewFixture({ previewHash: "h1" })
      preview.counts.issues = 1
      window.__previewDefs[0].resolve(preview)
    })
    await expectVisibleText(page, "Vai junto")
    await page.getByTestId("team-move-key").fill("mov")
    await expect
      .poll(async () => page.getByTestId("team-move-confirm").isDisabled())
      .toBe(false)
    // Two native clicks in the same turn: the second arrives before the
    // first click's render, so only the ref (not `disabled`) can stop it.
    await page.getByTestId("team-move-confirm").evaluate((button) => {
      const el = button as HTMLButtonElement
      el.click()
      el.click()
    })
    await expect
      .poll(async () => page.evaluate(() => window.__moveDefs.length))
      .toBe(1)
    // The in-flight write keeps the button locked after the render.
    await expect
      .poll(async () => page.getByTestId("team-move-confirm").isDisabled())
      .toBe(true)
  })
}, 30_000)
