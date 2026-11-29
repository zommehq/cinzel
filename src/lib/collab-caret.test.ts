import { build } from "esbuild"
import { type Browser, chromium, type Page } from "playwright"
import { afterAll, beforeAll, expect, test } from "vitest"
import * as Y from "yjs"
import { inspectClientUpdate } from "@/server/collab/budget"

let browser: Browser
let page: Page

beforeAll(async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    write: false,
    tsconfig: "tsconfig.json",
    plugins: [
      {
        name: "inert-icons",
        setup(builder) {
          builder.onResolve({ filter: /^~icons\// }, (args) => ({
            namespace: "icons",
            path: args.path,
          }))
          builder.onLoad({ filter: /.*/, namespace: "icons" }, () => ({
            contents: 'export default "<svg></svg>"',
            loader: "js",
          }))
        },
      },
    ],
    stdin: {
      loader: "ts",
      resolveDir: process.cwd(),
      contents: `
        import { avatarColor } from "@/lib/avatar"
        import { renderCollaborationCaret, renderCollaborationSelection } from "@/lib/collab-caret"
        import { createRichEditor } from "@/components/ui/rich-editor/tiptap"
        import { collabChangeOrigin, createCollabExtensions } from "@/components/ui/rich-editor/tiptap-collab"
        import { Awareness } from "y-protocols/awareness"
        import * as Y from "yjs"
        window.probe = () => {
          const user = {
            color: "url(javascript:alert(1))",
            id: "remote-user",
            name: "<img src=x onerror=alert(1)>",
          }
          const members = { "remote-user": "Known User" }
          const nameFor = id => members[id]
          const caret = renderCollaborationCaret(user, nameFor)
          const unknown = renderCollaborationCaret(
            { ...user, id: "unknown-user" },
            nameFor,
          )
          const selection = renderCollaborationSelection(user)
          const label = caret.querySelector('[data-slot="collab-caret-label"]')
          return {
            caretClass: caret.className,
            caretColor: avatarColor(user.id),
            caretStyle: caret.getAttribute("style"),
            caretTestId: caret.dataset.testid,
            imageCount: caret.querySelectorAll("img").length,
            labelClass: label?.className,
            labelStyle: label?.getAttribute("style"),
            labelText: label?.textContent,
            unknownLabelCount: unknown.querySelectorAll(
              '[data-slot="collab-caret-label"]',
            ).length,
            selectionClass: selection.class,
            selectionNodeName: selection.nodeName,
          }
        }
        window.collabProbe = () => {
          const readDoc = new Y.Doc()
          const readAwareness = new Awareness(readDoc)
          const readEditor = createRichEditor({
            collaboration: {
              document: readDoc,
              provider: { awareness: readAwareness },
              readonly: true,
              user: { id: "readonly-user" },
            },
            collabExtensions: createCollabExtensions({
              document: readDoc,
              field: "default",
              provider: { awareness: readAwareness },
              readonly: true,
              userId: "readonly-user",
            }),
            element: document.createElement("div"),
            isChangeOrigin: collabChangeOrigin,
            onChange: () => {},
            placeholder: "",
            slashLabel: "",
            slashLabels: {},
            value: "ignored",
          })
          const readonlyState = readAwareness.getLocalState()
          readEditor.destroy()
          readDoc.destroy()

          const writeDoc = new Y.Doc()
          const writeAwareness = new Awareness(writeDoc)
          const writeEditor = createRichEditor({
            collaboration: {
              document: writeDoc,
              provider: { awareness: writeAwareness },
              readonly: false,
              user: { id: "writer-user" },
            },
            collabExtensions: createCollabExtensions({
              document: writeDoc,
              field: "default",
              provider: { awareness: writeAwareness },
              readonly: false,
              userId: "writer-user",
            }),
            element: document.createElement("div"),
            isChangeOrigin: collabChangeOrigin,
            onChange: () => {},
            placeholder: "",
            slashLabel: "",
            slashLabels: {},
            value: "ignored",
          })
          const writeState = writeAwareness.getLocalState()
          writeEditor.destroy()
          writeDoc.destroy()
          return { readonlyState, writeState }
        }
        window.rootProbe = () => {
          const doc = new Y.Doc()
          doc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")])
          doc.getMap("cinzel").set("generation", "seed")
          const base = Array.from(Y.encodeStateAsUpdate(doc))
          const vector = Y.encodeStateVector(doc)
          const awareness = new Awareness(doc)
          const editor = createRichEditor({
            collaboration: { document: doc, provider: { awareness }, readonly: false, user: { id: "writer" } },
            collabExtensions: createCollabExtensions({ document: doc, field: "default", provider: { awareness }, readonly: false, userId: "writer" }),
            element: document.createElement("div"), isChangeOrigin: collabChangeOrigin, onChange: () => {},
            placeholder: "", slashLabel: "", slashLabels: {}, value: "ignored",
          })
          editor.commands.insertContentAt(0, { type: "paragraph", content: [{ type: "text", text: "x".repeat(20000) }] })
          const state = Array.from(Y.encodeStateAsUpdate(doc))
          const update = Array.from(Y.encodeStateAsUpdate(doc, vector))
          editor.destroy()
          awareness.destroy()
          doc.destroy()
          return { base, state, update }
        }

      `,
    },
  })
  browser = await chromium.launch()
  page = await browser.newPage()
  await page.setContent("<main></main>")
  await page.addScriptTag({ content: bundle.outputFiles[0]?.text ?? "" })
})

afterAll(async () => {
  await browser?.close()
})

test("renders safe tokenized collaboration carets in a real DOM", async () => {
  const result = await page.evaluate(() => Reflect.get(window, "probe")())

  expect(result.caretTestId).toBe("collab-caret")
  expect(result.caretClass).toContain(`border-avatar-${result.caretColor}`)
  expect(result.labelClass).toContain(`bg-avatar-${result.caretColor}`)
  expect(result.selectionClass).toContain(`bg-avatar-${result.caretColor}/20`)
  expect(result.selectionNodeName).toBe("span")
  expect(result.labelText).toBe("Known User")
  expect(result.imageCount).toBe(0)
  expect(result.unknownLabelCount).toBe(0)
  expect(result.caretStyle).toBeNull()
  expect(result.labelStyle).toBeNull()
})

test("publishes awareness only for a read-write collaboration editor", async () => {
  const result = await page.evaluate(() => Reflect.get(window, "collabProbe")())

  expect(result.readonlyState).toBeNull()
  expect(result.writeState).toEqual({ user: { id: "writer-user" } })
})

test("structural collaborative edits publish only the two admitted roots", async () => {
  const result = await page.evaluate(() => Reflect.get(window, "rootProbe")())
  const base = new Y.Doc()
  const candidate = new Y.Doc()
  try {
    Y.applyUpdate(base, Uint8Array.from(result.base))
    Y.applyUpdate(candidate, Uint8Array.from(result.state))
    expect([...candidate.share.keys()].sort()).toEqual(["cinzel", "default"])
    expect(candidate.getXmlFragment("default").toString()).toContain(
      "x".repeat(20000),
    )
    expect(
      inspectClientUpdate(base, Uint8Array.from(result.update)).allowed,
    ).toBe(true)
    expect(candidate.getMap("cinzel").get("generation")).toBe("seed")
  } finally {
    base.destroy()
    candidate.destroy()
  }
})
