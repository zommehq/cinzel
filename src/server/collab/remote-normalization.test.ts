import { Editor, type JSONContent } from "@tiptap/core"
import { EditorState } from "@tiptap/pm/state"
import { ySyncPluginKey } from "@tiptap/y-tiptap"
import { expect, test } from "vitest"
import { richEditorContentExtensions } from "@/components/ui/rich-editor/content-extensions"
import { collabChangeOrigin } from "@/components/ui/rich-editor/tiptap-collab"

const paragraph = (text: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text }],
})

function applyContent(content: JSONContent[], remote: boolean) {
  const editor = new Editor({
    content: { type: "doc", content: [{ type: "paragraph" }] },
    element: null,
    enablePasteRules: false,
    extensions: richEditorContentExtensions({
      isChangeOrigin: collabChangeOrigin,
    }),
  })
  try {
    const state = EditorState.create({
      doc: editor.state.doc,
      plugins: editor.extensionManager.plugins,
      schema: editor.schema,
    })
    const nodes = content.map((node) => editor.schema.nodeFromJSON(node))
    const tr = state.tr.replaceWith(0, state.doc.content.size, nodes)
    if (remote) tr.setMeta(ySyncPluginKey, { isChangeOrigin: true })
    const expected = tr.doc.toJSON()
    const result = state.applyTransaction(tr)
    return {
      actual: result.state.doc.toJSON(),
      expected,
      transactions: result.transactions.length,
    }
  } finally {
    editor.destroy()
  }
}

test.each([
  {
    name: "sanitizer",
    content: [
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [paragraph("one"), paragraph("two")],
              },
            ],
          },
        ],
      },
      paragraph("tail"),
    ],
  },
  { name: "trailingNode", content: [{ type: "horizontalRule" }] },
  { name: "autolink", content: [paragraph("https://example.test ")] },
  {
    name: "listFilter",
    content: [
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [paragraph("one"), paragraph("two")] },
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [paragraph("three")],
          },
        ],
      },
      paragraph("tail"),
    ],
  },
])(
  "$name normaliza entradas locais e preserva integralmente entradas remotas",
  ({ content }) => {
    const remote = applyContent(content, true)
    expect(remote.actual).toEqual(remote.expected)
    expect(remote.transactions).toBe(1)
    const local = applyContent(content, false)
    expect(local.actual).not.toEqual(local.expected)
  },
)
