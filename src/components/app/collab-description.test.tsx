import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { beforeAll, expect, test } from "vitest"
import type { Awareness } from "y-protocols/awareness"
import type { Doc } from "yjs"

declare global {
  interface Window {
    __collabControl: {
      mode: string
      generations: string[]
      stateless: boolean
    }
    __collabInstances: Array<{
      awareness: Awareness
      clientMapWrites: number
      close: (reason: string) => void
      destroyed: boolean
      disconnected: boolean
      document: Doc
      drop: () => void
      emitStateless: (payload: string) => void
      options: { name: string }
      resync: () => void
    }>
    __lastChange?: string
    mountCollab: (
      mode: string,
      entity?: { entity?: string; entityId?: string; issueId?: string },
      generations?: string[],
    ) => void
    patchCollab: (next: Record<string, unknown>) => void
  }
}

let script = ""

beforeAll(async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    plugins: [
      {
        name: "collab-description-browser-stubs",
        setup(plugin) {
          plugin.onResolve(
            { filter: /^@\/components\/app\/mention-editor$/ },
            () => ({ path: "mention-editor", namespace: "collab-test" }),
          )
          plugin.onLoad(
            { filter: /^mention-editor$/, namespace: "collab-test" },
            () => ({
              contents: `
                import * as React from "react"
                export function MentionEditor(props) {
                  React.useEffect(() => {
                    // The real editor signals readiness only after its bundle
                    // mounts; the held-editor mode simulates a late/rejected
                    // collab editor import (DJA-515 S2b, P3-1).
                    if (props.collaboration && window.__collabControl.editorReady !== false)
                      props.onEditorReady?.()
                  }, [props.collaboration])
                  return React.createElement(
                    "div",
                    {
                      "aria-label": props["aria-label"],
                      "data-mode": props.collaboration ? "live" : "normal",
                      "data-placeholder": props.placeholder,
                      "data-testid": props.testId,
                      id: props.id,
                    },
                    React.createElement("div", {
                      contentEditable: !props.disabled,
                      "data-testid": "description-editor",
                      suppressContentEditableWarning: true,
                    }, props.value),
                  )
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
          plugin.onResolve({ filter: /^@\/lib\/i18n\/context$/ }, () => ({
            path: "i18n-context",
            namespace: "collab-test",
          }))
          plugin.onLoad(
            { filter: /^i18n-context$/, namespace: "collab-test" },
            () => ({
              contents: `
                export function useI18n() {
                  return { t: key => ({
                    "errors.initiative.descriptionTooLong": "too long initiative",
                    "errors.issue.descriptionTooLong": "too long",
                    "errors.project.descriptionTooLong": "too long project",
                    "initiatives.description": "initiative description",
                    "initiatives.descriptionPlaceholder": "initiative placeholder",
                    "issue.collabChangesNotSaved": "latest changes not saved",
                    "issue.collabDenied": "denied",
                    "issue.collabSaveFailed": "save failed",
                    "issue.collabSynchronizing": "syncing",
                    "issue.collabSynchronized": "synced",
                    "issue.collabUnavailable": "unavailable",
                    "issue.description": "issue description",
                    "issue.descriptionPlaceholder": "issue placeholder",
                    "issues.dismissError": "dismiss",
                    "project.description": "project description",
                    "project.descriptionPlaceholder": "project placeholder",
                  }[key] || key) }
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
          plugin.onResolve({ filter: /^@hocuspocus\/provider$/ }, () => ({
            path: "hocuspocus-provider",
            namespace: "collab-test",
          }))
          plugin.onLoad(
            { filter: /^hocuspocus-provider$/, namespace: "collab-test" },
            () => ({
              contents: `
                const instances = []
                const control = window.__collabControl = window.__collabControl || {
                  mode: "synced", generations: ["generation-1"], stateless: false,
                }
                // Stateless payloads the hub can send: malformed ones the
                // client must ignore, and the error keys the client maps per
                // entity (S2 issue, S3 project and initiative).
                const STATELESS_PAYLOADS = {
                  "stateless": JSON.stringify({ type: "error", key: "errors.issue.descriptionTooLong" }),
                  "store-error": JSON.stringify({ type: "error", key: "errors.common.unknown" }),
                  "stateless-project-too-long": JSON.stringify({ type: "error", key: "errors.project.descriptionTooLong" }),
                  "stateless-initiative-too-long": JSON.stringify({ type: "error", key: "errors.initiative.descriptionTooLong" }),
                  "stateless-malformed-json": "{invalid json",
                  "stateless-malformed-type": JSON.stringify({ type: "notice", key: "errors.common.unknown" }),
                  "stateless-malformed-key": JSON.stringify({ type: "error", key: 42 }),
                }
                class HocuspocusProvider {
                  constructor(options) {
                    this.options = options
                    this.document = options.document
                    this.awareness = options.awareness
                    this.clientMapWrites = 0
                    this.document.on("afterTransaction", transaction => {
                      if (transaction.origin !== "server" && transaction.changedParentTypes.has(this.document.getMap("cinzel"))) this.clientMapWrites++
                    })
                    this.hasUnsyncedChanges = false
                    this.destroyed = false
                    this.disconnected = false
                    this.index = instances.push(this) - 1
                    window.__collabInstances = instances
                    queueMicrotask(() => {
                      if (this.destroyed) return
                      if (control.mode === "auth-fail") {
                        options.onAuthenticationFailed?.({ reason: "collab.forbidden" })
                        return
                      }
                      if (control.mode === "unauthenticated") {
                        options.onAuthenticationFailed?.({ reason: "collab.unauthenticated" })
                        return
                      }
                      if (control.mode === "connection-error") {
                        options.onDisconnect?.({ event: { code: 1006 } })
                        return
                      }
                      if (control.mode === "timeout") return
                      const generation = control.generations[this.index] || control.generations.at(-1)
                      if (generation) this.document.transact(() => this.document.getMap("cinzel").set("generation", generation), "server")
                      if (control.stateless)
                        options.onStateless?.({
                          payload: STATELESS_PAYLOADS[control.mode],
                        })
                      options.onAuthenticated?.({ scope: control.mode === "readonly" ? "readonly" : "read-write" })
                      options.onSynced?.({ state: true })
                    })
                  }
                  disconnect() { this.disconnected = true }
                  // Emits a hub stateless message the same way the real
                  // provider delivers server broadcasts over the socket.
                  emitStateless(payload) { this.options.onStateless?.({ payload }) }
                  destroy() { this.destroyed = true; this.disconnected = true }
                  close(reason) { this.options.onClose?.({ event: { code: 1000, reason } }) }
                  // A drop without a reason, as the real provider reports a
                  // lost socket: close (1006, no reason), then disconnect.
                  drop() {
                    this.options.onClose?.({ event: { code: 1006, reason: "" } })
                    this.options.onDisconnect?.({ event: { code: 1006 } })
                  }
                  resync() { this.options.onSynced?.({ state: true }) }
                }
                export { HocuspocusProvider }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
          // The unplugin-icons virtual module: the real X glyph is a DOM
          // detail, the stub keeps the component graph intact.
          plugin.onResolve({ filter: /^~icons\/tabler\/x$/ }, () => ({
            path: "x-icon",
            namespace: "collab-test",
          }))
          plugin.onLoad(
            { filter: /^x-icon$/, namespace: "collab-test" },
            () => ({
              contents: `
                import * as React from "react"
                export default function XIcon(props) {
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
        import { CollabDescription } from "@/components/app/collab-description"

        const root = document.getElementById("root")
        const BASE = {
          fallback: React.createElement("div", { "data-testid": "normal-fallback" },
            React.createElement("button", null, "Salvar descrição")),
          readonly: false,
          user: { id: "user-1", name: "Ana" },
          value: "texto-base",
          onChange: value => { window.__lastChange = value },
        }
        const STATELESS_MODES = [
          "stateless", "store-error",
          "stateless-project-too-long", "stateless-initiative-too-long",
          "stateless-malformed-json", "stateless-malformed-type", "stateless-malformed-key",
        ]
        let appRoot = null
        let currentProps = null
        window.mountCollab = (mode, entity, generations) => {
          window.__collabControl = {
            mode,
            generations: generations ?? (mode === "generation" ? ["generation-1", "generation-2", "generation-2"] : ["generation-1"]),
            stateless: STATELESS_MODES.includes(mode),
            editorReady: mode !== "editor-held",
          }
          window.__collabInstances = []
          currentProps = { ...BASE, issueId: "issue-1", ...(entity || {}) }
          if (!appRoot) appRoot = createRoot(root)
          appRoot.render(React.createElement(CollabDescription, currentProps))
        }
        // Re-renders the same root with merged props: the way a loader
        // refresh or an entity switch reaches the component in the routes.
        window.patchCollab = next => {
          currentProps = { ...currentProps, ...next }
          appRoot.render(React.createElement(CollabDescription, currentProps))
        }
      `,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    write: false,
  })
  script = bundle.outputFiles[0]?.text ?? ""
})

async function withCollab(
  mode: string,
  run: (page: Page) => Promise<void>,
  onPageError?: (message: string) => void,
  mount?: {
    entity?: { entity?: string; entityId?: string; issueId?: string }
    generations?: string[]
  },
) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.on("pageerror", (error) => onPageError?.(error.message))
    await page.route("http://collab.test/**", (route) =>
      route.fulfill({
        body: '<html><body><div id="root"></div></body></html>',
        contentType: "text/html",
        status: 200,
      }),
    )
    await page.goto("http://collab.test/")
    await page.addScriptTag({ content: script })
    await page.evaluate(
      (value) => {
        window.mountCollab(value.mode, value.entity, value.generations)
      },
      { entity: mount?.entity, generations: mount?.generations, mode },
    )
    await run(page)
  } finally {
    await browser.close()
  }
}

async function expectText(page: Page, testId: string, expected: string) {
  await expect
    .poll(async () => page.getByTestId(testId).textContent())
    .toBe(expected)
}

interface AttributeExpectation {
  attribute: string
  expected: string
}

async function expectAttribute(
  page: Page,
  testId: string,
  { attribute, expected }: AttributeExpectation,
) {
  await expect
    .poll(() => page.getByTestId(testId).getAttribute(attribute))
    .toBe(expected)
}

test("recusa fica somente leitura e não reconecta", async () => {
  await withCollab("auth-fail", async (page) => {
    await expectText(page, "collab-status", "denied")
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "false",
    })
    await page.waitForTimeout(250)
    expect(await page.evaluate(() => window.__collabInstances.length)).toBe(1)
  })
})

test("queda sem motivo depois de sincronizar reconecta com o mesmo documento", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => window.__collabInstances[0].drop())
    await expectText(page, "collab-status", "syncing")
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "false",
    })
    await page.evaluate(() => window.__collabInstances[0].resync())
    await expectText(page, "collab-status", "synced")
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "true",
    })
    expect(await page.getByTestId("normal-fallback").count()).toBe(0)
    expect(
      await page.evaluate(() => ({
        count: window.__collabInstances.length,
        destroyed: window.__collabInstances[0].destroyed,
      })),
    ).toEqual({ count: 1, destroyed: false })
  })
})

test("queda sem reconexão em 10 s cai para o modo normal", {
  timeout: 20_000,
}, async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => window.__collabInstances[0].drop())
    await expect
      .poll(() => page.getByTestId("normal-fallback").count(), {
        timeout: 13_000,
      })
      .toBe(1)
  })
})

test("três quedas num minuto caem para o modo normal", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    for (let drop = 0; drop < 2; drop += 1) {
      await page.evaluate(() => window.__collabInstances[0].drop())
      await expectText(page, "collab-status", "syncing")
      await page.evaluate(() => window.__collabInstances[0].resync())
      await expectText(page, "collab-status", "synced")
    }
    await page.evaluate(() => window.__collabInstances[0].drop())
    await expect.poll(() => page.getByTestId("normal-fallback").count()).toBe(1)
  })
})

test("timeout cai para o modo normal com o botão de salvar", {
  timeout: 15_000,
}, async () => {
  await withCollab("timeout", async (page) => {
    await expect
      .poll(() => page.getByTestId("normal-fallback").count(), {
        timeout: 7_000,
      })
      .toBe(1)
    expect(
      await page.getByRole("button", { name: "Salvar descrição" }).count(),
    ).toBe(1)
  })
})

test("provider sincronizado sem o editor montado ainda cai no modo normal", {
  timeout: 15_000,
}, async () => {
  await withCollab("editor-held", async (page) => {
    // The provider syncs (the status moves to synced) but the collaborative
    // editor never mounts: the 5-second fallback still reaches normal mode.
    await expectText(page, "collab-status", "synced")
    await expect
      .poll(() => page.getByTestId("normal-fallback").count(), {
        timeout: 8_000,
      })
      .toBe(1)
    expect(
      await page.getByRole("button", { name: "Salvar descrição" }).count(),
    ).toBe(1)
  })
})

test("erro stateless mantém a edição ao vivo editável", async () => {
  await withCollab("stateless", async (page) => {
    await expectText(page, "collab-status", "synced")
    await expect
      .poll(() => page.getByRole("alert").textContent())
      .toBe("too long")
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "true",
    })
    await expectAttribute(page, "issue-description", {
      attribute: "data-mode",
      expected: "live",
    })
  })
})

test("falha de gravação do hub mostra aviso genérico, editável e dispensável", async () => {
  await withCollab("store-error", async (page) => {
    await expectText(page, "collab-status", "synced")
    const alert = page.getByRole("alert")
    await expect.poll(() => alert.count()).toBe(1)
    // The network key (errors.common.unknown) is never shown as text.
    expect(await alert.textContent()).toBe("save failed")
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "true",
    })
    await expectAttribute(page, "issue-description", {
      attribute: "data-mode",
      expected: "live",
    })
    // Dismissal keeps the draft and leaves the editor editable; the page
    // itself is the only other way the notice goes away.
    await page.getByRole("button", { name: "dismiss" }).click()
    await expect.poll(() => alert.count()).toBe(0)
    expect(await page.getByTestId("description-editor").textContent()).toBe(
      "texto-base",
    )
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "true",
    })
  })
})

test("hub's stored message clears the failure notice on its own and dismissal still works", async () => {
  const pageErrors: string[] = []
  await withCollab(
    "store-error",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      const alert = page.getByRole("alert")
      // The reported store failure shows the generic notice.
      await expect.poll(() => alert.count()).toBe(1)
      expect(await alert.textContent()).toBe("save failed")
      // The next successful store (stateless "stored") clears the notice
      // on its own; the draft and the live editing continue unchanged.
      await page.evaluate(() =>
        window.__collabInstances[0].emitStateless(
          JSON.stringify({ type: "stored" }),
        ),
      )
      await expect.poll(() => alert.count()).toBe(0)
      expect(await page.getByTestId("description-editor").textContent()).toBe(
        "texto-base",
      )
      await expectAttribute(page, "description-editor", {
        attribute: "contenteditable",
        expected: "true",
      })
      await expectAttribute(page, "issue-description", {
        attribute: "data-mode",
        expected: "live",
      })
      // The manual dismissal still works after the automatic clear.
      await page.evaluate(() =>
        window.__collabInstances[0].emitStateless(
          JSON.stringify({ type: "error", key: "errors.common.unknown" }),
        ),
      )
      await expect.poll(() => alert.count()).toBe(1)
      await page.getByRole("button", { name: "dismiss" }).click()
      await expect.poll(() => alert.count()).toBe(0)
    },
    (message) => pageErrors.push(message),
  )
  expect(pageErrors).toEqual([])
  // A "stored" with no visible notice does nothing: no notice and no
  // console error, the editor keeps working.
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() =>
      window.__collabInstances[0].emitStateless(
        JSON.stringify({ type: "stored" }),
      ),
    )
    await page.waitForTimeout(250)
    expect(await page.getByRole("alert").count()).toBe(0)
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "true",
    })
  })
})

test.each([
  "stateless-malformed-json",
  "stateless-malformed-type",
  "stateless-malformed-key",
])(
  "mensagem stateless malformada (%s) é ignorada sem erro no console",
  async (mode) => {
    const pageErrors: string[] = []
    await withCollab(
      mode,
      async (page) => {
        await expectText(page, "collab-status", "synced")
        await page.waitForTimeout(250)
        expect(await page.getByRole("alert").count()).toBe(0)
        await expectAttribute(page, "description-editor", {
          attribute: "contenteditable",
          expected: "true",
        })
      },
      (message) => pageErrors.push(message),
    )
    expect(pageErrors).toEqual([])
  },
)

test("fechamento com generation novo destrói os dois recursos antigos e remonta sem duplicar", async () => {
  await withCollab("generation", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() =>
      window.__collabInstances[0].close("collab.closed"),
    )
    await expect
      .poll(() => page.evaluate(() => window.__collabInstances.length))
      .toBe(3)
    await expectText(page, "collab-status", "synced")
    const resources = await page.evaluate(() =>
      window.__collabInstances.map((provider) => ({
        destroyed: provider.destroyed,
        disconnected: provider.disconnected,
        documentDestroyed: provider.document.isDestroyed,
      })),
    )
    expect(resources).toEqual([
      { destroyed: true, disconnected: true, documentDestroyed: true },
      { destroyed: true, disconnected: true, documentDestroyed: true },
      { destroyed: false, disconnected: false, documentDestroyed: false },
    ])
    await expect
      .poll(() => page.getByTestId("description-editor").textContent())
      .toBe("texto-base")
    expect(await page.getByTestId("description-editor").count()).toBe(1)
  })
})

test.each(["unauthenticated", "connection-error"])(
  "%s cai no modo normal sem recusa permanente",
  async (mode) => {
    await withCollab(mode, async (page) => {
      await expect
        .poll(() => page.getByTestId("normal-fallback").count())
        .toBe(1)
      expect(
        await page.getByRole("button", { name: "Salvar descrição" }).count(),
      ).toBe(1)
      expect(await page.getByText("denied", { exact: true }).count()).toBe(0)
    })
  },
)

test("readonly não publica awareness; cliente só lê o Map cinzel", async () => {
  await withCollab("readonly", async (page) => {
    await expectText(page, "collab-status", "synced")
    await expectAttribute(page, "description-editor", {
      attribute: "contenteditable",
      expected: "false",
    })
    const result = await page.evaluate(() => ({
      awareness: window.__collabInstances[0].awareness.getLocalState(),
      clientMapWrites: window.__collabInstances[0].clientMapWrites,
    }))
    expect(result).toEqual({ awareness: null, clientMapWrites: 0 })
  })
})

test("awareness de escritor publica somente o id da sessão", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    const result = await page.evaluate(() => ({
      awareness: window.__collabInstances[0].awareness.getLocalState(),
      clientMapWrites: window.__collabInstances[0].clientMapWrites,
    }))
    expect(result).toEqual({
      awareness: { user: { id: "user-1" } },
      clientMapWrites: 0,
    })
  })
})

test("tooLarge remonta com Doc novo uma vez e avisa que mudanças não foram salvas", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => {
      window.__collabControl.generations = ["generation-1", "generation-2"]
      window.__collabInstances[0].close("collab.tooLarge")
    })
    await expect
      .poll(() => page.evaluate(() => window.__collabInstances.length))
      .toBe(2)
    await expectText(page, "collab-status", "synced")
    expect(await page.getByRole("alert").textContent()).toBe(
      "latest changes not saved",
    )
    expect(
      await page.evaluate(() => ({
        oldDestroyed: window.__collabInstances[0].destroyed,
        oldDocDestroyed: window.__collabInstances[0].document.isDestroyed,
        newDoc:
          window.__collabInstances[0].document.clientID !==
          window.__collabInstances[1].document.clientID,
      })),
    ).toEqual({ oldDestroyed: true, oldDocDestroyed: true, newDoc: true })
    await page.evaluate(() =>
      window.__collabInstances[1].close("collab.tooLarge"),
    )
    await expect.poll(() => page.getByTestId("normal-fallback").count()).toBe(1)
    expect(await page.getByRole("alert").textContent()).toBe(
      "latest changes not saved",
    )
    expect(await page.evaluate(() => window.__collabInstances.length)).toBe(2)
  })
})

// CIN-89 S3: room selection and teardown per entity, and the collaborative
// limit surfaced with the entity's own key.
test.each([
  {
    editorId: "issue-detail-description",
    entity: { issueId: "ent-1" },
    label: "issue description",
    placeholder: "issue placeholder",
    room: "issue:ent-1",
    testId: "issue-description",
  },
  {
    editorId: undefined,
    entity: { entity: "project", entityId: "ent-1" },
    label: "project description",
    placeholder: "project placeholder",
    room: "project:ent-1",
    testId: "project-description",
  },
  {
    editorId: undefined,
    entity: { entity: "initiative", entityId: "ent-1" },
    label: "initiative description",
    placeholder: "initiative placeholder",
    room: "initiative:ent-1",
    testId: "initiative-description",
  },
])(
  "sala e chrome da descrição por entidade ($room)",
  async ({ editorId, entity, label, placeholder, room, testId }) => {
    await withCollab(
      "synced",
      async (page) => {
        await expectText(page, "collab-status", "synced")
        // The room is `<kind>:<id>`: the issue's room root is never reused
        // for another entity, even when the id is identical.
        expect(
          await page.evaluate(() => window.__collabInstances[0].options.name),
        ).toBe(room)
        expect(await page.getByTestId("collab-description").count()).toBe(1)
        await expectAttribute(page, testId, {
          attribute: "aria-label",
          expected: label,
        })
        await expectAttribute(page, testId, {
          attribute: "data-placeholder",
          expected: placeholder,
        })
        if (editorId !== undefined)
          await expectAttribute(page, testId, {
            attribute: "id",
            expected: editorId,
          })
        // Autosave rules while the room is live: the fallback's normal
        // save button is never rendered next to the collaborative editor.
        expect(await page.getByTestId("normal-fallback").count()).toBe(0)
        expect(
          await page.getByRole("button", { name: "Salvar descrição" }).count(),
        ).toBe(0)
      },
      undefined,
      { entity },
    )
  },
)

test("loader refresh não ressemeia a sala, o provedor nem o documento", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // A loader refresh re-renders the route with a new value: the room,
      // the provider and the document must survive untouched.
      await page.evaluate(() => window.patchCollab({ value: "texto-novo" }))
      await page.waitForTimeout(250)
      expect(
        await page.evaluate(() => ({
          count: window.__collabInstances.length,
          destroyed: window.__collabInstances[0].destroyed,
          name: window.__collabInstances[0].options.name,
        })),
      ).toEqual({ count: 1, destroyed: false, name: "project:ent-1" })
    },
    undefined,
    { entity: { entity: "project", entityId: "ent-1" } },
  )
})

test("mesmo id noutra entidade troca de sala, destrói o provedor antigo e remonta uma vez", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.evaluate(() =>
        window.patchCollab({
          entity: null,
          entityId: null,
          issueId: "ent-1",
        }),
      )
      await expectText(page, "collab-status", "synced")
      // The accepted generation belongs to one room: the issue with the
      // same id and another generation opens clean on its own room, with
      // exactly one remount — and the old provider and document are gone.
      // (Nulls: page.evaluate drops undefined through the JSON boundary.)
      expect(
        await page.evaluate(() => ({
          count: window.__collabInstances.length,
          name: window.__collabInstances[1].options.name,
          oldDestroyed: window.__collabInstances[0].destroyed,
          oldDocDestroyed: window.__collabInstances[0].document.isDestroyed,
        })),
      ).toEqual({
        count: 2,
        name: "issue:ent-1",
        oldDestroyed: true,
        oldDocDestroyed: true,
      })
    },
    undefined,
    {
      entity: { entity: "project", entityId: "ent-1" },
      generations: ["generation-1", "generation-2"],
    },
  )
})

test.each([
  {
    entity: { entity: "initiative", entityId: "ent-1" },
    mode: "stateless-initiative-too-long",
    text: "too long initiative",
  },
  {
    entity: { entity: "project", entityId: "ent-1" },
    mode: "stateless-project-too-long",
    text: "too long project",
  },
  {
    // Another entity's key over the project room is a generic store
    // failure, never the limit notice: the mapping is per entity.
    entity: { entity: "project", entityId: "ent-1" },
    mode: "stateless",
    text: "save failed",
  },
])(
  "o limite do modo colaborativo usa a chave da entidade ($mode)",
  async ({ entity, mode, text }) => {
    await withCollab(
      mode,
      async (page) => {
        await expectText(page, "collab-status", "synced")
        await expect
          .poll(() => page.getByRole("alert").textContent())
          .toBe(text)
        // The 20,000-character limit is a notice, not a teardown: the
        // draft stays editable in the room.
        await expectAttribute(page, "description-editor", {
          attribute: "contenteditable",
          expected: "true",
        })
        expect(await page.getByTestId("normal-fallback").count()).toBe(0)
      },
      undefined,
      { entity },
    )
  },
)
