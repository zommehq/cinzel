/**
 * Copy and paste of a mention between two real editors (DJA-441 review):
 * the chip's HTML goes through ProseMirror's own clipboard serializer and
 * `pasteHTML`, in Chromium, over the extensions the editor mounts.
 */
import { build } from "esbuild"
import { chromium } from "playwright"
import { describe, expect, test } from "vitest"

interface ClipboardProbe {
  after: string
  before: string
  html: string
}

/** Copies `source` (editor JSON) out of one editor and pastes it into another. */
async function copyPaste(input: {
  html?: string
  source?: unknown
}): Promise<ClipboardProbe> {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    plugins: [
      {
        // The slash menu's icons are not part of what is tested.
        name: "inert-icons",
        setup(build) {
          build.onResolve({ filter: /^~icons\// }, (args) => ({
            namespace: "inert-icons",
            path: args.path,
          }))
          build.onLoad({ filter: /.*/, namespace: "inert-icons" }, () => ({
            contents: 'export default "<svg></svg>"',
            loader: "js",
          }))
        },
      },
    ],
    stdin: {
      contents: `
        import { Editor } from "@tiptap/core"
        import { richEditorContentExtensions } from "@/components/ui/rich-editor/tiptap"
        window.copyPaste = (input) => {
          const source = new Editor({
            content: input.source ?? "",
            element: document.getElementById("source"),
            extensions: richEditorContentExtensions(),
          })
          source.commands.selectAll()
          const html =
            input.html ??
            source.view.serializeForClipboard(source.state.selection.content())
              .dom.innerHTML
          const target = new Editor({
            content: "",
            element: document.getElementById("target"),
            extensions: richEditorContentExtensions(),
          })
          target.view.pasteHTML(html)
          const result = { after: target.getMarkdown(), before: source.getMarkdown(), html }
          source.destroy()
          target.destroy()
          return result
        }
      `,
      loader: "ts",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    write: false,
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="source"></div><div id="target"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0]?.text ?? "" })
    return await page.evaluate(
      (value) =>
        (
          window as never as {
            copyPaste(input: unknown): ClipboardProbe
          }
        ).copyPaste(value),
      input,
    )
  } finally {
    await browser.close()
  }
}

describe("mention clipboard", () => {
  test("copying a mention into another editor keeps its id and name", async () => {
    const probe = await copyPaste({
      source: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "For " },
              { type: "mention", attrs: { id: "a1234567", label: "Ana" } },
            ],
          },
        ],
      },
    })
    expect(probe.before).toBe("For [@Ana](mention:a1234567)")
    expect(probe.after).toBe(probe.before)
  })

  test("a pasted chip with an invalid id becomes its @Name text", async () => {
    const probe = await copyPaste({
      html: '<p>For <span data-slot="mention" data-user-id="bad id">@Ana</span></p>',
    })
    expect(probe.after).toBe("For @Ana")
  })
})
