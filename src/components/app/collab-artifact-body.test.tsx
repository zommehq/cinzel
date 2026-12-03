import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { beforeAll, expect, test } from "vitest"

/**
 * The live document body, DJA-515 S4. The hub of this tree does not know
 * artifact rooms yet, so the binding is proven here against a fake hub: one
 * room Y.Doc per room name bridged to each client Y.Doc through the same
 * `applyUpdate` path the provider uses, two replicas in one page, and fixtures
 * for the text the hub seeds.
 */

declare global {
  interface Window {
    __artifactControl: {
      hubText: string
      mode: string
    }
    __artifactDraft: string | null
    __artifactHubInsert: (
      name: string,
      offset: number,
      text: string,
    ) => string | null
    __artifactFinished: number
    __artifactInstances: Array<{
      awareness: { getLocalState: () => unknown }
      close: (reason: string) => void
      destroyed: boolean
      disconnected: boolean
      document: { clientID: number; isDestroyed: boolean }
      drop: () => void
      emitStateless: (payload: string) => void
      name: string
      options: { flushDelay?: number; name: string; url: string }
      deltas: Array<{
        insert: number
        oldValue: string
        ops: Array<{ d?: number; i?: number; r?: number }>
        origin: string
        remove: number
      }>
      resync: () => void
      setGeneration: (value: string) => void
      setPending: (number: number) => void
      textOps: Array<{ insert: number; origin: string; remove: number }>
    }>
    __artifactRoomText: (name: string) => string | null
    mountArtifactCollab: (
      mode: string,
      options?: { artifactId?: string; clients?: number; hubText?: string },
    ) => void
    setArtifactIdProp: (artifactId: string) => void
    setLoaderValueProp: (value: string) => void
    unmountArtifactCollab: () => void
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
        name: "collab-artifact-browser-stubs",
        setup(plugin) {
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
                    "artifacts.collabChangesNotSaved": "latest changes not saved",
                    "artifacts.collabDenied": "denied",
                    "artifacts.collabFinish": "done",
                    "artifacts.collabSaveFailed": "save failed",
                    "artifacts.collabSending": "sending",
                    "artifacts.collabSynchronized": "synced",
                    "artifacts.collabSynchronizing": "syncing",
                    "artifacts.collabUnavailable": "unavailable",
                    "artifacts.editorPlaceholder": "body",
                    "errors.artifact.bodyTooLong": "too long",
                    "issues.dismissError": "dismiss",
                  }[key] || key) }
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }),
          )
          // The fake hub: one room document per room name, bridged to every
          // client document through the update events a socket would carry.
          plugin.onResolve({ filter: /^@hocuspocus\/provider$/ }, () => ({
            path: "hocuspocus-provider",
            namespace: "collab-test",
          }))
          plugin.onLoad(
            { filter: /^hocuspocus-provider$/, namespace: "collab-test" },
            () => ({
              contents: `
                import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs"

                const control = window.__artifactControl = window.__artifactControl || {}
                const instances = window.__artifactInstances = []
                const rooms = new Map()
                const MALFORMED_STATELESS = {
                  "stateless-malformed-json": "{invalid json",
                  "stateless-malformed-type": JSON.stringify({ type: "notice", key: "errors.common.unknown" }),
                  "stateless-malformed-key": JSON.stringify({ type: "error", key: 42 }),
                }
                window.__artifactHubInsert = (name, offset, text) => {
                  const room = rooms.get(name)
                  if (!room) return null
                  room.doc.getText("markdown").insert(offset, text)
                  return room.doc.getText("markdown").toString()
                }
                window.__artifactRoomText = name => {
                  const room = rooms.get(name)
                  return room ? room.doc.getText("markdown").toString() : null
                }
                function createRoom(name) {
                  const doc = new Doc()
                  if (control.hubText) doc.getText("markdown").insert(0, control.hubText)
                  doc.getMap("cinzel").set("generation", "generation-1")
                  const room = { doc, providers: [] }
                  rooms.set(name, room)
                  return room
                }
                class HocuspocusProvider {
                  constructor(options) {
                    this.options = options
                    this.document = options.document
                    this.awareness = options.awareness
                    this.name = options.name
                    this.hasUnsyncedChanges = false
                    this.destroyed = false
                    this.disconnected = false
                    // Every text change this document saw, with its origin and
                    // what that one transaction inserted and deleted in total.
                    this.textOps = []
                    // The same transactions with the exact delta and the text
                    // that preceded them, for surrogate-boundary checks.
                    this.deltas = []
                    instances.push(this)
                    const room = rooms.get(options.name) || createRoom(options.name)
                    this.room = room
                    room.providers.push(this)
                    let before = options.document.getText("markdown").toString()
                    options.document.on("beforeAllTransactions", () => {
                      before = options.document.getText("markdown").toString()
                    })
                    options.document.getText("markdown").observe((event, transaction) => {
                      const origin = typeof transaction.origin === "string" ? transaction.origin : "other"
                      this.textOps.push({
                        insert: event.delta.reduce(
                          (n, d) => n + (typeof d.insert === "string" ? d.insert.length : 0), 0),
                        origin,
                        remove: event.delta.reduce((n, d) => n + (d.delete ?? 0), 0),
                      })
                      this.deltas.push({
                        insert: event.delta.reduce(
                          (n, d) => n + (typeof d.insert === "string" ? d.insert.length : 0), 0),
                        oldValue: before,
                        ops: event.delta.map((d) =>
                          typeof d.retain === "number" || typeof d.retain === "object"
                            ? { r: typeof d.retain === "number" ? d.retain : 1 }
                            : typeof d.insert === "string"
                              ? { i: d.insert.length }
                              : { d: d.delete ?? 0 },
                        ),
                        origin,
                        remove: event.delta.reduce((n, d) => n + (d.delete ?? 0), 0),
                      })
                    })
                    // client -> room and room -> client, each exactly once.
                    this.fromClient = (update, origin) => {
                      if (origin === "server") return
                      applyUpdate(room.doc, update, this)
                    }
                    this.fromRoom = (update, origin) => {
                      if (origin === this) return
                      applyUpdate(this.document, update, "server")
                    }
                    options.document.on("update", this.fromClient)
                    room.doc.on("update", this.fromRoom)
                    queueMicrotask(() => this.settle())
                  }
                  settle() {
                    if (this.destroyed) return
                    const mode = window.__artifactControl.mode
                    if (mode === "auth-fail") {
                      this.options.onAuthenticationFailed?.({ reason: "collab.forbidden" })
                      return
                    }
                    if (mode === "unauthenticated") {
                      this.options.onAuthenticationFailed?.({ reason: "collab.unauthenticated" })
                      return
                    }
                    if (mode === "connection-error") {
                      this.options.onDisconnect?.({ event: { code: 1006 } })
                      return
                    }
                    if (mode === "timeout") return
                    applyUpdate(this.room.doc, encodeStateAsUpdate(this.document), this)
                    applyUpdate(this.document, encodeStateAsUpdate(this.room.doc), "server")
                    const malformed = MALFORMED_STATELESS[mode]
                    if (malformed) {
                      this.options.onStateless?.({ payload: malformed })
                    } else if (mode === "store-error" || mode === "too-long") {
                      this.options.onStateless?.({
                        payload: JSON.stringify({
                          type: "error",
                          key: mode === "too-long" ? "errors.artifact.bodyTooLong" : "errors.common.unknown",
                        }),
                      })
                    }
                    this.options.onAuthenticated?.({
                      scope: mode === "readonly" ? "readonly" : "read-write",
                    })
                    if (mode === "pending") this.hasUnsyncedChanges = true
                    this.options.onSynced?.({ state: true })
                    if (mode === "pending")
                      this.options.onUnsyncedChanges?.({ number: 1 })
                  }
                  setGeneration(value) { this.room.doc.getMap("cinzel").set("generation", value) }
                  setPending(number) {
                    this.hasUnsyncedChanges = number > 0
                    this.options.onUnsyncedChanges?.({ number })
                  }
                  emitStateless(payload) { this.options.onStateless?.({ payload }) }
                  disconnect() { this.disconnected = true }
                  destroy() {
                    this.destroyed = true
                    this.disconnected = true
                    this.document.off("update", this.fromClient)
                    this.room.doc.off("update", this.fromRoom)
                  }
                  close(reason) { this.options.onClose?.({ event: { code: 1000, reason } }) }
                  // A drop without a reason, as the real provider reports a lost
                  // socket: close (1006, no reason), then disconnect.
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
        import { CollabArtifactBody } from "@/components/app/collab-artifact-body"

        // A parent faithful to the document screen: it holds the draft the live
        // surface reports, keeps the server copy separate from it, and renders
        // the normal textarea as the fallback.
        function Session(props) {
          const [draft, setDraft] = React.useState(props.loaderValue)
          const [artifactId, setArtifactId] = React.useState(props.artifactId)
          const [loaderValue, setLoaderValue] = React.useState(props.loaderValue)
          window.setArtifactIdProp = setArtifactId
          window.setLoaderValueProp = setLoaderValue
          window.__artifactDraft = draft
          return React.createElement(CollabArtifactBody, {
            artifactId,
            fallback: React.createElement("textarea", {
              "data-testid": "normal-body",
              onChange: event => setDraft(event.currentTarget.value),
              value: draft,
            }),
            onChange: setDraft,
            onFinish: () => {
              window.__artifactFinished = (window.__artifactFinished || 0) + 1
            },
            readonly: false,
            user: { id: "user-1", name: "Ana" },
            value: loaderValue,
          })
        }

        let root = null
        window.__artifactFinished = 0
        window.mountArtifactCollab = (mode, options = {}) => {
          // The fake hub module keeps this object; update it in place so the
          // hub fixture and the provider share one control.
          window.__artifactControl = Object.assign(window.__artifactControl || {}, {
            hubText: options.hubText ?? "alpha\\nbeta",
            mode,
          })
          const clients = options.clients ?? 1
          const host = document.getElementById("root")
          root = root || createRoot(host)
          root.render(React.createElement(React.Fragment, null,
            ...Array.from({ length: clients }, (_, index) =>
              React.createElement(Session, {
                artifactId: options.artifactId ?? "artifact-1",
                key: index,
                loaderValue: options.hubText ?? "alpha\\nbeta",
              })),
          ))
        }
        window.unmountArtifactCollab = () => { root?.render(null) }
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
  options: {
    artifactId?: string
    clients?: number
    hubText?: string
    onPageError?: (message: string) => void
  } = {},
) {
  const { onPageError, ...mount } = options
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    page.on("pageerror", (error) => onPageError?.(error.message))
    // https: crypto.subtle (the receipt digest) only exists in a secure
    // context, and the route below answers without any certificate.
    await page.route("https://collab.test/**", (route) =>
      route.fulfill({
        body: '<html><body><div id="root"></div></body></html>',
        contentType: "text/html",
        status: 200,
      }),
    )
    await page.goto("https://collab.test/")
    await page.addScriptTag({ content: script })
    await page.evaluate(
      ([value, opts]) => window.mountArtifactCollab(value, opts),
      [mode, mount] as const,
    )
    await run(page)
  } finally {
    await browser.close()
  }
}

/**
 * The hub's persistence receipt for one exact body: the stateless "stored"
 * carrying the SHA-256 of those UTF-8 bytes, as the domain's contentHash
 * computes it. Computed here, in the test process, so a match proves the
 * component digests the same bytes the same way, not merely its own digest.
 */
async function storedPayload(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  )
  const bodyHash = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
  return JSON.stringify({ bodyHash, type: "stored" })
}

/** Sends one already-built payload through one client's provider. */
function emitPayload(client: number, payload: string) {
  return `window.__artifactInstances[${String(client)}].emitStateless(${JSON.stringify(payload)})`
}

async function expectText(page: Page, testId: string, expected: string) {
  await expect
    .poll(async () => page.getByTestId(testId).first().textContent())
    .toBe(expected)
}

/** A textarea holds its text in the value property, not in the DOM children. */
async function expectBodyValue(page: Page, expected: string) {
  await expect
    .poll(() => page.getByTestId("artifact-body").first().inputValue())
    .toBe(expected)
}

/** What the user sees: the live textareas, the fallback, carets and focus. */
function surfaceState() {
  return `(() => {
    const bodies = [...document.querySelectorAll('[data-testid="artifact-body"]')]
    const normal = document.querySelector('[data-testid="normal-body"]')
    return {
      active: document.activeElement?.getAttribute('data-testid') ?? null,
      body: bodies.map(el => el.value),
      caret: bodies.map(el => el.selectionStart),
      caretEnd: bodies.map(el => el.selectionEnd),
      normal: normal ? normal.value : null,
      scroll: bodies.map(el => el.scrollTop),
    }
  })()`
}

interface Surface {
  active: string | null
  body: string[]
  caret: number[]
  caretEnd: number[]
  normal: string | null
  scroll: number[]
}

async function surface(page: Page): Promise<Surface> {
  return (await page.evaluate(surfaceState())) as Surface
}

async function roomText(page: Page, name = "artifact:artifact-1") {
  return await page.evaluate((room) => window.__artifactRoomText(room), name)
}

/** Types into a live textarea the way the browser does: value + input event. */
function typeAt(client: number, start: number, end: number, text: string) {
  return `(() => {
    const el = document.querySelectorAll('[data-testid="artifact-body"]')[${String(client)}]
    el.focus()
    el.setSelectionRange(${String(start)}, ${String(end)})
    el.setRangeText(${JSON.stringify(text)}, ${String(start)}, ${String(end)}, "end")
    el.dispatchEvent(new InputEvent("input", { bubbles: true }))
  })()`
}

/** Focuses a live textarea and places a selection, without typing. */
function selectAt(client: number, start: number, end: number, scroll?: number) {
  return `(() => {
    const el = document.querySelectorAll('[data-testid="artifact-body"]')[${String(client)}]
    el.focus()
    el.setSelectionRange(${String(start)}, ${String(end)})
    ${scroll === undefined ? "" : `el.scrollTop = ${String(scroll)}`}
  })()`
}

/** The start of an IME draft: the DOM holds uncommitted text. */
function compositionStart(
  client: number,
  start: number,
  end: number,
  text: string,
) {
  return `(() => {
    const el = document.querySelectorAll('[data-testid="artifact-body"]')[${String(client)}]
    el.focus()
    el.setSelectionRange(${String(start)}, ${String(end)})
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    el.setRangeText(${JSON.stringify(text)}, ${String(start)}, ${String(end)}, "end")
    el.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertCompositionText", isComposing: true,
    }))
  })()`
}

function compositionUpdate(
  client: number,
  start: number,
  end: number,
  text: string,
) {
  return `(() => {
    const el = document.querySelectorAll('[data-testid="artifact-body"]')[${String(client)}]
    el.setRangeText(${JSON.stringify(text)}, ${String(start)}, ${String(end)}, "end")
    el.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertCompositionText", isComposing: true,
    }))
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
  })()`
}

function localOps(): string {
  return `window.__artifactInstances.flatMap(p =>
    p.textOps.filter(entry => entry.origin === "cinzel-textarea"))`
}

const LOCAL_X = { insert: 1, origin: "cinzel-textarea", remove: 0 }

const localDeltas = `window.__artifactInstances.flatMap(p =>
  p.deltas.filter(entry => entry.origin === "cinzel-textarea"))`

/** True when the boundary at `index` cuts a surrogate pair in two. */
function cutsPair(text: string, index: number): boolean {
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  return (
    index > 0 &&
    index < text.length &&
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  )
}

/**
 * No boundary of the transaction's delta (each delete start/end, each insert
 * point, in the coordinates of the text that preceded the transaction) may
 * split an emoji shared by both sides.
 */
function assertPairAligned(entry: {
  oldValue: string
  ops: Array<{ d?: number; i?: number; r?: number }>
}) {
  let position = 0
  const splits: number[] = []
  for (const op of entry.ops) {
    if (op.r !== undefined) position += op.r
    else if (op.i !== undefined) {
      if (cutsPair(entry.oldValue, position)) splits.push(position)
    } else if (op.d !== undefined) {
      if (cutsPair(entry.oldValue, position)) splits.push(position)
      if (cutsPair(entry.oldValue, position + op.d))
        splits.push(position + op.d)
      position += op.d
    }
  }
  expect(splits).toEqual([])
}

test("o texto vem da sala, não do loader, e o cliente não resseia a sala", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    const state = await surface(page)
    expect(state.body).toEqual(["alpha\nbeta"])
    // Nothing the client wrote reached the shared text: the loader copy is
    // never a seed (ADR 0006, decision 6).
    expect(await page.evaluate(localOps())).toEqual([])
    expect(await roomText(page)).toBe("alpha\nbeta")
  })
})

test("as props do provedor: sala artifact:<id>, rota /collab e lote de 125 ms", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    const config = await page.evaluate(() => {
      const provider = window.__artifactInstances[0]
      return {
        flushDelay: provider.options.flushDelay,
        name: provider.name,
        pathname: new URL(provider.options.url).pathname,
        protocol: new URL(provider.options.url).protocol,
      }
    })
    expect(config).toEqual({
      flushDelay: 125,
      name: "artifact:artifact-1",
      pathname: "/collab",
      protocol: "wss:",
    })
  })
})

test("digitar produz delta, não substituição do texto inteiro", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "X"))
    await expect.poll(async () => roomText(page)).toBe("Xalpha\nbeta")
    // One operation that inserted the one character and deleted nothing. A
    // whole-value rewrite reports the length of the whole document instead.
    expect(await page.evaluate(localOps())).toEqual([LOCAL_X])
  })
})

test("o texto do outro lado entra sem mover o caret de quem digita", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    // The person is typing here, with the caret inside "alp|ha".
    await page.evaluate(typeAt(0, 3, 3, ""))
    // The other side inserts at the very beginning, before the caret.
    await page.evaluate(() =>
      window.__artifactHubInsert("artifact:artifact-1", 0, "X"),
    )
    await expect
      .poll(async () => {
        const state = await surface(page)
        return [state.body[0], state.caret[0], state.active]
      })
      .toEqual(["Xalpha\nbeta", 4, "artifact-body"])
  })
})

test("teclado da réplica A propaga para o documento da réplica B", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.locator('[data-testid="artifact-body"]').first().click()
      await page.keyboard.press("End")
      await page.keyboard.type(" ô")
      await expect
        .poll(async () => {
          const state = await surface(page)
          return state.body
        })
        .toEqual(["alpha\nbeta ô", "alpha\nbeta ô"])
      expect(await roomText(page)).toBe("alpha\nbeta ô")
    },
    { clients: 2 },
  )
})

test("multiline e whitespace sobrevivem ao round-trip dos dois lados", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.evaluate(typeAt(0, 10, 10, "a\n  b\t c  "))
      await expect
        .poll(async () => {
          const state = await surface(page)
          return state.body[1]
        })
        .toBe("alpha\nbetaa\n  b\t c  ")
      expect(await roomText(page)).toBe("alpha\nbetaa\n  b\t c  ")
    },
    { clients: 2 },
  )
})

test("edição concorrente das duas réplicas preserva as duas pontas", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // A writes at the beginning; B writes at the end of the text it already
      // holds, so neither side's keystroke is lost in the merge.
      await page.evaluate(typeAt(0, 0, 0, "A"))
      await page.evaluate(`(() => {
        const el = document.querySelectorAll('[data-testid="artifact-body"]')[1]
        const end = el.value.length
        el.focus()
        el.setRangeText("Z", end, end, "end")
        el.dispatchEvent(new InputEvent("input", { bubbles: true }))
      })()`)
      await expect
        .poll(async () => {
          const state = await surface(page)
          return state.body
        })
        .toEqual(["Aalpha\nbetaZ", "Aalpha\nbetaZ"])
    },
    { clients: 2 },
  )
})

test("corpo CRLF/CR preexistente entra ao vivo pela projeção LF", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // A textarea's API value cannot hold CR, so the room's mixed newlines
      // show as LF while both replicas stay in the live surface.
      expect(await page.getByTestId("normal-body").count()).toBe(0)
      const state = await surface(page)
      expect(state.body).toEqual(["a\nb\nc", "a\nb\nc"])
      // The room keeps its exact bytes, and this session wrote nothing: the
      // newline style alone no longer leaves the room.
      expect(await roomText(page)).toBe("a\r\nb\rc")
      expect(await page.evaluate(localOps())).toEqual([])
      // The draft the parent holds is the raw room text, newlines intact.
      expect(await page.evaluate(() => window.__artifactDraft)).toBe(
        "a\r\nb\rc",
      )
    },
    { clients: 2, hubText: "a\r\nb\rc" },
  )
})

test("digitar junto a quebras CRLF e CR escreve na posição raw", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // Before the CRLF: the view caret 1 is raw caret 1 (nothing before it).
      await page.evaluate(typeAt(0, 1, 1, "X"))
      await expect.poll(async () => roomText(page)).toBe("aX\r\nb\rc")
      // Before the lone CR: the view offset 5 sits past the CRLF's extra
      // unit, so the raw offset is 6; a view-offset write would land inside
      // the CRLF pair or one unit early.
      await page.evaluate(typeAt(0, 5, 5, "Y"))
      await expect
        .poll(async () => {
          const state = await surface(page)
          return [await roomText(page), state.body]
        })
        .toEqual(["aX\r\nb\rYc", ["aX\nb\nYc", "aX\nb\nYc"]])
      // Two one-character deltas: the untouched newlines were never rewritten.
      expect(await page.evaluate(localOps())).toEqual([LOCAL_X, LOCAL_X])
    },
    { clients: 2, hubText: "a\r\nb\rc" },
  )
})

test("remover uma quebra inteira remove o par CRLF do texto cru", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // The view shows the CRLF as one LF; deleting that one character must
      // delete the whole raw pair, not leave an orphan CR behind.
      await page.evaluate(typeAt(0, 1, 2, ""))
      await expect.poll(async () => roomText(page)).toBe("ab")
      const state = await surface(page)
      expect(state.body).toEqual(["ab", "ab"])
      // The delta counts raw UTF-16 units: the one view newline is two raw
      // units, which is the pair leaving the room.
      expect(await page.evaluate(localOps())).toEqual([
        { insert: 0, origin: "cinzel-textarea", remove: 2 },
      ])
    },
    { clients: 2, hubText: "a\r\nb" },
  )
})

test("CRLF que chega do outro lado entra como view LF sem sair da sala", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // A CRLF arrives from the other side of the room; the textarea cannot
      // produce that byte, but the room is not left for it.
      await page.evaluate(() =>
        window.__artifactHubInsert("artifact:artifact-1", 0, "x\r\ny"),
      )
      await expect
        .poll(async () => {
          const state = await surface(page)
          return [state.body, await roomText(page)]
        })
        .toEqual([["x\nyalpha\nbeta", "x\nyalpha\nbeta"], "x\r\nyalpha\nbeta"])
      expect(await page.getByTestId("normal-body").count()).toBe(0)
      expect(await page.evaluate(localOps())).toEqual([])
      expect(await page.evaluate(() => window.__artifactDraft)).toBe(
        "x\r\nyalpha\nbeta",
      )
    },
    { clients: 2 },
  )
})

test("composição IME entra como um único delta no fim da composição", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(compositionStart(0, 0, 0, "ni"))
    // Mid-draft nothing reached the room, not even as a partial word.
    expect(await roomText(page)).toBe("alpha\nbeta")
    expect(await page.evaluate(localOps())).toEqual([])
    await page.evaluate(compositionUpdate(0, 0, 2, "não"))
    await expect.poll(async () => roomText(page)).toBe("nãoalpha\nbeta")
    // The whole composition is one insert of the final text, not a piece per
    // keystroke and not a rewrite of the document.
    expect(await page.evaluate(localOps())).toEqual([
      { insert: 3, origin: "cinzel-textarea", remove: 0 },
    ])
    const state = await surface(page)
    expect(state.body[0]).toBe("nãoalpha\nbeta")
    expect(state.caret).toEqual([3])
  })
})

test("mudança remota durante a composição desloca o rascunho com o caret", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // A begins an IME draft that replaces "c" with "X" at offset 2.
      await page.evaluate(compositionStart(0, 2, 3, "x"))
      expect(await roomText(page)).toBe("abcd")
      // The other replica inserts at the beginning, moving every offset.
      await page.evaluate(typeAt(1, 0, 0, "Z"))
      await expect.poll(async () => roomText(page)).toBe("Zabcd")
      await page.evaluate(compositionUpdate(0, 2, 3, "X"))
      // The draft lands where its caret now is: "ZabXd", not "ZXabd".
      await expect.poll(async () => roomText(page)).toBe("ZabXd")
      const state = await surface(page)
      expect(state.body).toEqual(["ZabXd", "ZabXd"])
      // The caret sits right after the committed draft in the rebased text.
      expect(state.caret[0]).toBe(5)
      // Replica A's own transaction: one replace, not a rewrite of the text.
      // (Replica B's "Z" is a second local transaction of its own session.)
      expect(
        await page.evaluate(`window.__artifactInstances[0].textOps.filter(
          entry => entry.origin === "cinzel-textarea",
        )`),
      ).toEqual([{ insert: 1, origin: "cinzel-textarea", remove: 1 }])
    },
    { clients: 2, hubText: "abcd" },
  )
})

test("emoji com prefixo UTF-16 compartilhado entra como par inteiro", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // 😀 and 😁 share their high surrogate: a raw-UTF-16 diff would trim
      // the prefix to the high surrogate and cut the pair in the delta.
      await page.evaluate(typeAt(0, 0, 2, "\u{1F601}"))
      await expect.poll(async () => roomText(page)).toBe("\u{1F601}x")
      expect(await page.evaluate(localOps())).toEqual([
        { insert: 2, origin: "cinzel-textarea", remove: 2 },
      ])
      const deltas = (await page.evaluate(localDeltas)) as Array<
        Parameters<typeof assertPairAligned>[0]
      >
      expect(deltas).toHaveLength(1)
      assertPairAligned(deltas[0] as Parameters<typeof assertPairAligned>[0])
    },
    { hubText: "\u{1F600}x" },
  )
})

test("emoji remoto desloca o caret para fora do par de surrogates", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // Replica B holds a caret the host placed between the halves of its
      // emoji (a hostile programmatic selection); the shared emoji that
      // arrives before it must not leave the caret inside a pair.
      await page.evaluate(selectAt(1, 2, 2))
      await page.evaluate(() =>
        window.__artifactHubInsert("artifact:artifact-1", 0, "\u{1F600}"),
      )
      await expect
        .poll(async () => {
          const state = await surface(page)
          return [state.body[1], state.caret[1], state.caretEnd[1]]
        })
        .toEqual(["\u{1F600}x\u{1F600}", 5, 5])
    },
    { clients: 2, hubText: "x\u{1F600}" },
  )
})

test("mudança remota preserva seleção dos dois lados e o scroll", async () => {
  const lines = Array.from(
    { length: 26 },
    (_, index) => `linha-${String(index + 1).padStart(2, "0")}`,
  ).join("\n")
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // B is scrolled and holds a range selection; the remote insert sits
      // before both ends.
      await page.evaluate(selectAt(1, 3, 7, 40))
      const before = await surface(page)
      const scrollBefore = before.scroll[1]
      expect(scrollBefore).toBeGreaterThan(0)
      await page.evaluate(() =>
        window.__artifactHubInsert("artifact:artifact-1", 0, "Z"),
      )
      await expect
        .poll(async () => {
          const state = await surface(page)
          return [state.caret[1], state.caretEnd[1], state.scroll[1]]
        })
        .toEqual([4, 8, scrollBefore])
    },
    { clients: 2, hubText: lines },
  )
})

test("composição IME perto de quebra CRLF ancora na posição raw", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      // The draft replaces "c" at view offset 3, which is raw offset 4: past
      // the CRLF's second unit. A view-offset draft anchor would cut into the
      // newline pair instead of the letter.
      await page.evaluate(compositionStart(0, 3, 4, "x"))
      expect(await roomText(page)).toBe("ab\r\ncd")
      await page.evaluate(compositionUpdate(0, 3, 4, "X"))
      await expect.poll(async () => roomText(page)).toBe("ab\r\nXd")
      expect(await page.evaluate(localOps())).toEqual([
        { insert: 1, origin: "cinzel-textarea", remove: 1 },
      ])
    },
    { hubText: "ab\r\ncd" },
  )
})

test("recusa mantém o texto na tela, fica somente leitura e dá saída clara", async () => {
  await withCollab("auth-fail", async (page) => {
    await expectText(page, "collab-status", "denied")
    const state = await surface(page)
    // A refusal never empties the body: the server copy stays visible.
    expect(state.body).toEqual(["alpha\nbeta"])
    expect(
      await page.evaluate(
        () =>
          (
            document.querySelector(
              '[data-testid="artifact-body"]',
            ) as HTMLTextAreaElement
          ).readOnly,
      ),
    ).toBe(true)
    await page.getByRole("button", { name: "done" }).click()
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("timeout cai para o modo normal com a superfície normal", {
  timeout: 15_000,
}, async () => {
  await withCollab("timeout", async (page) => {
    await expect
      .poll(() => page.getByTestId("normal-body").count(), { timeout: 8_000 })
      .toBe(1)
    const state = await surface(page)
    expect(state.normal).toBe("alpha\nbeta")
    expect(state.body).toEqual([])
  })
})

test("queda sem motivo fica somente leitura até ressincronizar", {
  timeout: 15_000,
}, async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => window.__artifactInstances[0].drop())
    await expectText(page, "collab-status", "syncing")
    expect(
      await page.evaluate(
        () =>
          (
            document.querySelector(
              '[data-testid="artifact-body"]',
            ) as HTMLTextAreaElement
          ).readOnly,
      ),
    ).toBe(true)
    await page.evaluate(() => window.__artifactInstances[0].resync())
    await expectText(page, "collab-status", "synced")
    expect(
      await page.evaluate(
        () =>
          (
            document.querySelector(
              '[data-testid="artifact-body"]',
            ) as HTMLTextAreaElement
          ).readOnly,
      ),
    ).toBe(false)
    expect(await page.getByTestId("normal-body").count()).toBe(0)
    expect(
      await page.evaluate(() => ({
        count: window.__artifactInstances.length,
        destroyed: window.__artifactInstances[0].destroyed,
      })),
    ).toEqual({ count: 1, destroyed: false })
  })
})

test("queda sem reconexão em 10 s cai para o normal mantendo o rascunho", {
  timeout: 25_000,
}, async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "M"))
    await page.evaluate(() => window.__artifactInstances[0].drop())
    await expect
      .poll(() => page.getByTestId("normal-body").count(), { timeout: 14_000 })
      .toBe(1)
    // The draft the live session had produced is what the normal surface edits.
    const state = await surface(page)
    expect(state.normal).toBe("Malpha\nbeta")
  })
})

test("queda com CRLF devolve ao normal o rascunho cru com as quebras", {
  timeout: 25_000,
}, async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.evaluate(typeAt(0, 0, 0, "M"))
      await expect.poll(async () => roomText(page)).toBe("Ma\r\nb")
      await page.evaluate(() => window.__artifactInstances[0].drop())
      await expect
        .poll(() => page.getByTestId("normal-body").count(), {
          timeout: 14_000,
        })
        .toBe(1)
      // The draft handed to the normal surface is the room's raw text: the
      // CRLF bytes survive the live session, the fallback and the notice.
      expect(await page.evaluate(() => window.__artifactDraft)).toBe("Ma\r\nb")
      await expectText(page, "collab-fallback", "unavailable")
      expect(await roomText(page)).toBe("Ma\r\nb")
    },
    { hubText: "a\r\nb" },
  )
})

test("geração nova remonta com sala nova e destrói os recursos antigos", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => {
      window.__artifactInstances[0].setGeneration("generation-2")
      window.__artifactInstances[0].close("collab.closed")
    })
    await expect
      .poll(() => page.evaluate(() => window.__artifactInstances.length))
      .toBe(2)
    await expectText(page, "collab-status", "synced")
    const resources =
      await page.evaluate(`window.__artifactInstances.map(p => ({
      disconnected: p.disconnected,
      documentDestroyed: p.document.isDestroyed,
      destroyed: p.destroyed,
      localOps: p.textOps.filter(entry => entry.origin === "cinzel-textarea").length,
    }))`)
    expect(resources).toEqual([
      {
        disconnected: true,
        documentDestroyed: true,
        destroyed: true,
        localOps: 0,
      },
      {
        disconnected: false,
        documentDestroyed: false,
        destroyed: false,
        localOps: 0,
      },
    ])
    expect(await page.getByTestId("artifact-body").count()).toBe(1)
    await expectBodyValue(page, "alpha\nbeta")
  })
})

test("tooLarge avisa, remonta uma vez e depois cai para o normal", {
  timeout: 15_000,
}, async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() =>
      window.__artifactInstances[0].close("collab.tooLarge"),
    )
    await expect
      .poll(() => page.evaluate(() => window.__artifactInstances.length))
      .toBe(2)
    await expectText(page, "collab-status", "synced")
    await expect
      .poll(async () =>
        (await page.getByRole("alert").allTextContents()).includes(
          "latest changes not saved",
        ),
      )
      .toBe(true)
    expect(
      await page.evaluate(() => ({
        newDoc:
          window.__artifactInstances[0].document.clientID !==
          window.__artifactInstances[1].document.clientID,
        oldDestroyed: window.__artifactInstances[0].destroyed,
        oldDocDestroyed: window.__artifactInstances[0].document.isDestroyed,
      })),
    ).toEqual({ newDoc: true, oldDestroyed: true, oldDocDestroyed: true })
    await page.evaluate(() =>
      window.__artifactInstances[1].close("collab.tooLarge"),
    )
    await expect.poll(() => page.getByTestId("normal-body").count()).toBe(1)
    await expect
      .poll(async () =>
        (await page.getByRole("alert").allTextContents()).includes(
          "latest changes not saved",
        ),
      )
      .toBe(true)
    expect(await page.evaluate(() => window.__artifactInstances.length)).toBe(2)
  })
})

test("Concluir sem pendências sai da edição ao vivo direto", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.getByRole("button", { name: "done" }).click()
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("Concluir aguarda o envio quando há mudanças sem recibo", async () => {
  await withCollab("pending", async (page) => {
    await expectText(page, "collab-status", "sending")
    await page.getByRole("button", { name: "done" }).click()
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    await page.evaluate(() => window.__artifactInstances[0].setPending(0))
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("Concluir não abandona um rascunho com falha de checkpoint reportada", async () => {
  await withCollab("store-error", async (page) => {
    await expectText(page, "collab-status", "sending")
    const alert = page.getByRole("alert")
    await expect.poll(() => alert.count()).toBe(1)
    // The provider ack confirms the socket, not the write. With a checkpoint
    // failure reported, leaving would drop the only copy of the draft, so the
    // way out stays shut and the text stays editable.
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    expect(await page.getByRole("button", { name: "done" }).isDisabled()).toBe(
      true,
    )
    expect(
      await page.evaluate(
        () =>
          (
            document.querySelector(
              '[data-testid="artifact-body"]',
            ) as HTMLTextAreaElement
          ).readOnly,
      ),
    ).toBe(false)
    // The hub's receipt of the body on screen clears the failure and the
    // way out with it.
    await page.evaluate(emitPayload(0, await storedPayload("alpha\nbeta")))
    await expect.poll(() => alert.count()).toBe(0)
    await expectText(page, "collab-status", "synced")
    await page.getByRole("button", { name: "done" }).click()
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("erro de tamanho usa a mensagem do domínio e também segura o Concluir", async () => {
  await withCollab("too-long", async (page) => {
    await expectText(page, "collab-status", "sending")
    await expect
      .poll(() => page.getByRole("alert").textContent())
      .toBe("too long")
    expect(await page.getByRole("button", { name: "done" }).isDisabled()).toBe(
      true,
    )
  })
})

test("Concluir espera o recibo do hub, não só o zero do transporte", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "X"))
    await page.evaluate(() => window.__artifactInstances[0].setPending(1))
    await expectText(page, "collab-status", "sending")
    await page.getByRole("button", { name: "done" }).click()
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    // The transport reports zero: the bytes left this side, but no receipt
    // says the hub stored them, so the wait holds and the draft stays.
    await page.evaluate(() => window.__artifactInstances[0].setPending(0))
    await page.waitForTimeout(250)
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    await page.evaluate(emitPayload(0, await storedPayload("Xalpha\nbeta")))
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("recibo antigo ou sem hash não libera a saída nem limpa o erro", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "X"))
    await page.getByRole("button", { name: "done" }).click()
    await page.evaluate(() =>
      window.__artifactInstances[0].emitStateless(
        JSON.stringify({ type: "error", key: "errors.common.unknown" }),
      ),
    )
    const alert = page.getByRole("alert")
    await expect.poll(() => alert.count()).toBe(1)
    // A receipt of the body as it was before the edit confirms nothing: the
    // session holds, and the reported failure stays reported.
    await page.evaluate(emitPayload(0, await storedPayload("alpha\nbeta")))
    await page.waitForTimeout(250)
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    expect(await alert.count()).toBe(1)
    // A notice without a hash confirms nothing either.
    await page.evaluate(() =>
      window.__artifactInstances[0].emitStateless(
        JSON.stringify({ type: "stored" }),
      ),
    )
    await page.waitForTimeout(250)
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    expect(await alert.count()).toBe(1)
    // The receipt of the body now on screen settles the write and the wait.
    await page.evaluate(emitPayload(0, await storedPayload("Xalpha\nbeta")))
    await expect.poll(() => alert.count()).toBe(0)
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("o recibo confirma o corpo cru com CRLF, não a projeção LF", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.evaluate(typeAt(0, 0, 0, "X"))
      await expect.poll(async () => roomText(page)).toBe("Xa\r\nb")
      await page.getByRole("button", { name: "done" }).click()
      // The hub stores the raw bytes, so the digest of the LF view — the
      // textarea's projection, one unit shorter — matches nothing.
      await page.evaluate(emitPayload(0, await storedPayload("Xa\nb")))
      await page.waitForTimeout(250)
      expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
      await page.evaluate(emitPayload(0, await storedPayload("Xa\r\nb")))
      await expect
        .poll(() => page.evaluate(() => window.__artifactFinished))
        .toBe(1)
    },
    { hubText: "a\r\nb" },
  )
})

test("recibo cujo hash resolve com o corpo já mudado não valida o rascunho atual", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "X"))
    await page.getByRole("button", { name: "done" }).click()
    // The ack arrives while the digest still runs and a keystroke lands
    // before it resolves: the receipt belongs to a superseded draft.
    await page.evaluate(
      (payload) => {
        window.__artifactInstances[0].emitStateless(payload)
        const el = document.querySelectorAll<HTMLTextAreaElement>(
          '[data-testid="artifact-body"]',
        )[0]
        el.focus()
        el.setRangeText("Y", 0, 0, "end")
        el.dispatchEvent(new InputEvent("input", { bubbles: true }))
      },
      await storedPayload("Xalpha\nbeta"),
    )
    await page.waitForTimeout(250)
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    // The hub stores again and the receipt of the new body releases the wait.
    await page.evaluate(emitPayload(0, await storedPayload("YXalpha\nbeta")))
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("o callback do recibo não valida uma sessão substituída", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "X"))
    await page.getByRole("button", { name: "done" }).click()
    await page.evaluate(() =>
      window.__artifactInstances[0].emitStateless(
        JSON.stringify({ type: "error", key: "errors.common.unknown" }),
      ),
    )
    const alert = page.getByRole("alert")
    await expect.poll(() => alert.count()).toBe(1)
    // The receipt of the current body arrives and the generation replaces
    // the session in the same block: the digest resolves against a session
    // that is gone, so it neither releases the wait nor clears the notice.
    await page.evaluate(
      (payload) => {
        window.__artifactInstances[0].emitStateless(payload)
        window.__artifactInstances[0].setGeneration("generation-2")
        window.__artifactInstances[0].close("collab.closed")
      },
      await storedPayload("Xalpha\nbeta"),
    )
    await expect
      .poll(() => page.evaluate(() => window.__artifactInstances.length))
      .toBe(2)
    await page.waitForTimeout(250)
    expect(await page.evaluate(() => window.__artifactFinished)).toBe(0)
    expect(await alert.count()).toBe(1)
    // The replacement session's own receipt of the body settles the write.
    await page.evaluate(emitPayload(1, await storedPayload("Xalpha\nbeta")))
    await expect.poll(() => alert.count()).toBe(0)
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("documento lido sem edição local sai sem esperar gravação", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.getByRole("button", { name: "done" }).click()
      await expect
        .poll(() => page.evaluate(() => window.__artifactFinished))
        .toBe(1)
      // Nothing was written by this session, so no receipt was needed.
      expect(await roomText(page)).toBe("a\r\nb\rc")
    },
    { hubText: "a\r\nb\rc" },
  )
})

test("edição que voltou ao último corpo confirmado sai sem esperar gravação", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(typeAt(0, 0, 0, "X"))
    await expectText(page, "collab-status", "sending")
    await page.evaluate(typeAt(0, 0, 1, ""))
    await expect.poll(async () => roomText(page)).toBe("alpha\nbeta")
    await expectText(page, "collab-status", "synced")
    await page.getByRole("button", { name: "done" }).click()
    await expect
      .poll(() => page.evaluate(() => window.__artifactFinished))
      .toBe(1)
  })
})

test("a outra sessão pode devolver o corpo confirmado e liberar o Concluir", async () => {
  await withCollab(
    "synced",
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.evaluate(typeAt(0, 0, 0, "X"))
      await expectText(page, "collab-status", "sending")
      await expect
        .poll(() => page.getByTestId("artifact-body").nth(1).inputValue())
        .toBe("Xalpha\nbeta")

      await page.evaluate(typeAt(1, 0, 1, ""))
      await expectBodyValue(page, "alpha\nbeta")
      await expectText(page, "collab-status", "synced")
      await page.getByRole("button", { name: "done" }).first().click()
      await expect
        .poll(() => page.evaluate(() => window.__artifactFinished))
        .toBe(1)
    },
    { clients: 2 },
  )
})

test("falha de gravação do hub mostra aviso genérico, editável e dispensável", async () => {
  const pageErrors: string[] = []
  await withCollab(
    "store-error",
    async (page) => {
      await expectText(page, "collab-status", "sending")
      const alert = page.getByRole("alert")
      await expect.poll(() => alert.count()).toBe(1)
      // The network key (errors.common.unknown) is never shown as text.
      expect(await alert.textContent()).toBe("save failed")
      await page.getByRole("button", { name: "dismiss" }).click()
      await expect.poll(() => alert.count()).toBe(0)
      await page.evaluate(() =>
        window.__artifactInstances[0].emitStateless(
          JSON.stringify({ type: "error", key: "errors.common.unknown" }),
        ),
      )
      await expect.poll(() => alert.count()).toBe(1)
      // The hub acknowledging the next store of this body clears the notice
      // on its own.
      await page.evaluate(emitPayload(0, await storedPayload("alpha\nbeta")))
      await expect.poll(() => alert.count()).toBe(0)
    },
    { onPageError: (message) => pageErrors.push(message) },
  )
  expect(pageErrors).toEqual([])
})

test.each([
  "stateless-malformed-json",
  "stateless-malformed-type",
  "stateless-malformed-key",
])("mensagem stateless malformada (%s) é ignorada", async (mode) => {
  const pageErrors: string[] = []
  await withCollab(
    mode,
    async (page) => {
      await expectText(page, "collab-status", "synced")
      await page.waitForTimeout(250)
      expect(await page.getByRole("alert").count()).toBe(0)
    },
    { onPageError: (message) => pageErrors.push(message) },
  )
  expect(pageErrors).toEqual([])
})

test("readonly da sala não publica awareness e mantém o texto legível", async () => {
  await withCollab("readonly", async (page) => {
    await expectText(page, "collab-status", "synced")
    const state = await surface(page)
    expect(state.body).toEqual(["alpha\nbeta"])
    expect(
      await page.evaluate(
        () =>
          (
            document.querySelector(
              '[data-testid="artifact-body"]',
            ) as HTMLTextAreaElement
          ).readOnly,
      ),
    ).toBe(true)
    expect(
      await page.evaluate(() =>
        window.__artifactInstances[0].awareness.getLocalState(),
      ),
    ).toBe(null)
  })
})

test("escritor publica somente o id da sessão no awareness", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    expect(
      await page.evaluate(() =>
        window.__artifactInstances[0].awareness.getLocalState(),
      ),
    ).toEqual({ user: { id: "user-1" } })
  })
})

test("refresh do loader não resseia o texto da sala", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => window.setLoaderValueProp("cópia nova do loader"))
    await page.waitForTimeout(250)
    const state = await surface(page)
    expect(state.body[0]).toBe("alpha\nbeta")
    expect(await page.evaluate(localOps())).toEqual([])
    expect(await roomText(page)).toBe("alpha\nbeta")
  })
})

test("troca de documento recria a sala e destrói a sessão anterior", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => {
      window.__artifactControl.hubText = "segundo documento"
      window.setArtifactIdProp("artifact-2")
    })
    await expect
      .poll(() => page.evaluate(() => window.__artifactInstances.length))
      .toBe(2)
    await expectText(page, "collab-status", "synced")
    expect(
      await page.evaluate(`window.__artifactInstances.map(p => ({
        destroyed: p.destroyed,
        name: p.name,
      }))`),
    ).toEqual([
      { destroyed: true, name: "artifact:artifact-1" },
      { destroyed: false, name: "artifact:artifact-2" },
    ])
    // The new room's own text, and the new room was seeded by the hub fixture.
    await expectBodyValue(page, "segundo documento")
  })
})

test("desmontar destrói provedor e documento", async () => {
  await withCollab("synced", async (page) => {
    await expectText(page, "collab-status", "synced")
    await page.evaluate(() => window.unmountArtifactCollab())
    await expect
      .poll(() =>
        page.evaluate(`({
          destroyed: window.__artifactInstances[0].destroyed,
          disconnected: window.__artifactInstances[0].disconnected,
          documentDestroyed: window.__artifactInstances[0].document.isDestroyed,
        })`),
      )
      .toEqual({ destroyed: true, disconnected: true, documentDestroyed: true })
  })
})
