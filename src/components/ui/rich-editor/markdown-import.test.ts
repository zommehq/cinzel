import { Editor } from "@tiptap/core"
import { describe, expect, test } from "vitest"
import { MARKDOWN_EXPANDED_MAX_LENGTH, parseMarkdown } from "@/lib/markdown"
import { richEditorContentExtensions } from "./tiptap"

const ROOT_IMAGE = "![alpha](https://example.test/x)\n\nnext"
const CASES = [
  {
    cause: "empty list marker terminates on load and paste",
    input: "notas\n\n- ",
  },
  {
    cause: "table serializer collapses inline code whitespace",
    input: "| a | b |\n| --- | --- |\n| `x  y` | z |",
  },
  { cause: "unclosed code loses final body newline", input: "```ts\nalpha\n" },
  { cause: "standalone image fallback", input: ROOT_IMAGE },
  {
    cause: "inline image fallback",
    input: "before ![alpha](https://example.test/x) after",
  },
  { cause: "HTML tags consumed", input: "<span>alpha</span>" },
  { cause: "HTML comment discarded", input: "<!-- alpha -->" },
  {
    cause: "HTML image discarded",
    input: '<img src="https://example.test/x" alt="alpha">',
  },
  { cause: "HTML script content discarded", input: "<script>alpha</script>" },
  { cause: "HTML break discarded", input: "alpha<br>beta" },
  {
    cause: "HTML table converted and flattened",
    input: "<table><tr><td><h1>alpha</h1><p>beta</p></td></tr></table>",
  },
  { cause: "nonbreaking placeholder consumed", input: "&nbsp;" },
  { cause: "plain URL gains href", input: "https://example.test" },
  {
    cause: "angle autolink changes literal text",
    input: "<https://example.test>",
  },
  {
    cause: "reference link resolves",
    input: "[alpha][ref]\n\n[ref]: https://example.test",
  },
  {
    cause: "URL punctuation escape consumed",
    input: "[alpha](https://example.test/a\\_b)",
  },
  {
    cause: "escaped label gains nested autolink",
    input: "\\[alpha](https://example.test)",
  },
  { cause: "disabled strike token unwraps", input: "~~alpha~~" },
  { cause: "hard break without extension joins words", input: "alpha  \nbeta" },
  {
    cause: "backslash break without extension joins words",
    input: "alpha\\\nbeta",
  },
  { cause: "closing ATX marker removed", input: "# alpha #" },
  { cause: "setext equals heading recognized", input: "alpha\n===" },
  { cause: "setext dash consumes thematic break", input: "alpha\n---" },
  { cause: "tilde fence recognized", input: "~~~ts\nalpha\n~~~" },
  { cause: "indented code recognized", input: "    alpha\n    beta" },
  {
    cause: "code fence collision on serialization",
    input: "````ts\nalpha\n```\nbeta\n````",
  },
  {
    cause: "table extra cell truncated",
    input: "| a | b |\n| --- | --- |\n| c | d | e |",
  },
  {
    cause: "table missing cell inserted",
    input: "| a | b |\n| --- | --- |\n| c |",
  },
  {
    cause: "short table delimiter recognized",
    input: "| a | b |\n| - | - |\n| c | d |",
  },
  { cause: "parenthesized list marker recognized", input: "1) alpha" },
  { cause: "mixed task list split", input: "- [ ] alpha\n- beta" },
  { cause: "intraword strong grammar differs", input: "__alpha__beta" },
]
function makeEditor(value: string) {
  return new Editor({
    content: value,
    contentType: "markdown",
    element: null,
    extensions: richEditorContentExtensions(),
  })
}
function ast(value: string) {
  return parseMarkdown(value, MARKDOWN_EXPANDED_MAX_LENGTH)
}
describe("DJA-584: importação sem perda", () => {
  test.each([
    { cell: "`a\\|b`", cells: ["A", "a|b"], code: true },
    { cell: "`a|b`", cells: ["A", "`a", "b`"], code: false },
  ])("tabela segue as células do renderer: $cell", ({ cell, cells, code }) => {
    const input = `Antes da tabela.\n\n| Chave | Valor |\n| --- | --- |\n| A | ${cell} |\n\nDepois da tabela.`
    const editor = makeEditor(input)
    try {
      const table = editor.state.doc.child(1)
      expect(table.type.name).toBe("table")
      const row = table.child(1)
      expect(
        Array.from(
          { length: row.childCount },
          (_, index) => row.child(index).textContent,
        ),
      ).toEqual(cells)
      expect(
        row
          .child(1)
          .firstChild?.firstChild?.marks.some(
            (mark) => mark.type.name === "code",
          ),
      ).toBe(code)
      editor.view.dispatch(
        editor.state.tr.insertText("!", editor.state.doc.content.size - 1),
      )
      expect(ast(editor.getMarkdown())).toEqual(ast(input + "!"))
      expect(JSON.stringify(editor.getJSON())).not.toContain(
        "markdownCodeSpelling",
      )
      expect(editor.schema.nodes.literalMarkdown.spec.attrs).toBeUndefined()
      editor.state.doc.check()
    } finally {
      editor.destroy()
    }
  })
  test.each([
    { name: "code slash-pipe", inline: "`a\\\\|b`", text: "a\\|b", code: true },
    {
      name: "code two slashes-pipe",
      inline: "`a\\\\\\|b`",
      text: "a\\\\|b",
      code: true,
    },
    {
      name: "code leading slash-pipe",
      inline: "`\\\\|a`",
      text: "\\|a",
      code: true,
    },
    {
      name: "code trailing pipe-slash",
      inline: "`a\\|\\`",
      text: "a|\\",
      code: true,
    },
    {
      name: "code multiple pipes",
      inline: "`a\\\\|b\\|c\\\\\\|d`",
      text: "a\\|b|c\\\\|d",
      code: true,
    },
    {
      name: "code backtick and pipe",
      inline: "`` a`\\\\|b ``",
      text: "a`\\|b",
      code: true,
    },
    { name: "plain escaped pipe", inline: "a\\|b", text: "a|b", code: false },
    {
      name: "plain slash and pipe",
      inline: "a\\\\\\|b",
      text: "a\\|b",
      code: false,
    },
    {
      name: "plain two slashes and pipe",
      inline: "a\\\\\\\\\\|b",
      text: "a\\\\|b",
      code: false,
    },
    {
      name: "plain literal slash",
      inline: "a\\\\b",
      text: "a\\b",
      code: false,
    },
    {
      name: "code ending slash then plain pipe",
      inline: "`a\\` tail\\|text",
      text: "a\\",
      code: true,
    },
  ])(
    "escape da célula usa conteúdo efetivo: $name",
    ({ inline, text, code }) => {
      const source = `| h | v |\n| --- | --- |\n| ${inline} | z |`
      const editor = makeEditor(source)
      try {
        const table = editor.state.doc.firstChild
        expect(table?.type.name).toBe("table")
        const first = table?.child(1).child(0).firstChild?.firstChild
        expect(first?.text).toBe(text)
        expect(first?.marks.some((mark) => mark.type.name === "code")).toBe(
          code,
        )
        expect(ast(editor.getMarkdown())).toEqual(ast(source))
        const position = (table?.child(0).nodeSize ?? 0) + 5
        editor.view.dispatch(editor.state.tr.insertText("!", position))
        const expected = ast(source)
        const block = expected[0]
        if (block.type !== "table") throw new Error("Fixture must be a table")
        const edited = block.rows[0][0][0]
        if (edited.type !== "text" && edited.type !== "code")
          throw new Error("Fixture must start with text or code")
        edited.text = text[0] + "!" + text.slice(1)
        expect(ast(editor.getMarkdown())).toEqual(expected)
        editor.state.doc.check()
      } finally {
        editor.destroy()
      }
    },
  )
  test("remover um código não altera o pipe escapado de outro código", () => {
    const input = "| a | b |\n| --- | --- |\n| `a\\|b` q `c\\|d` | z |"
    const editor = makeEditor(input)
    try {
      expect(editor.state.doc.firstChild?.type.name).toBe("table")
      let from = -1,
        size = 0
      editor.state.doc.descendants((node, position) => {
        if (
          from === -1 &&
          node.isText &&
          node.marks.some((mark) => mark.type.name === "code")
        ) {
          from = position
          size = node.nodeSize
        }
      })
      expect(from).toBeGreaterThan(0)
      editor.view.dispatch(editor.state.tr.delete(from, from + size))
      expect(ast(editor.getMarkdown())).toEqual(
        ast("| a | b |\n| --- | --- |\n|  q `c\\|d` | z |"),
      )
    } finally {
      editor.destroy()
    }
  })
  test("menção inválida nunca serializa identidade nem destino", () => {
    const editor = new Editor({
      element: null,
      extensions: richEditorContentExtensions(),
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "mention", attrs: { id: "bad id", label: "Alpha" } },
            ],
          },
        ],
      },
    })
    try {
      expect(editor.getMarkdown()).toBe("@Alpha")
    } finally {
      editor.destroy()
    }
  })
  test("tabela regular continua rica e fences ultrapassam as crases do corpo", () => {
    const table = makeEditor("| a | b |\n| --- | --- |\n| `x  y` | z |")
    const code = makeEditor("```ts\nalpha ```` beta\n```")
    try {
      expect(table.state.doc.firstChild?.type.name).toBe("table")
      expect(ast(table.getMarkdown())).toEqual(
        ast("| a | b |\n| --- | --- |\n| `x  y` | z |"),
      )
      expect(code.getMarkdown().startsWith("`````ts\n")).toBe(true)
      expect(ast(code.getMarkdown())).toEqual(
        ast("```ts\nalpha ```` beta\n```"),
      )
    } finally {
      table.destroy()
      code.destroy()
    }
  })
  test.each([
    "**alpha *beta* gamma**",
    "*alpha **beta** gamma*",
    "[**alpha** beta](https://example.test)",
  ])("marcas normalizadas pelo schema preservam a AST: %s", (input) => {
    const editor = makeEditor(input)
    try {
      expect(() => editor.state.doc.check()).not.toThrow()
      expect(ast(editor.getMarkdown())).toEqual(ast(input))
    } finally {
      editor.destroy()
    }
  })
  test.each(CASES)("$cause", ({ input }) => {
    const editor = makeEditor(input)
    try {
      editor.view.dispatch(editor.state.tr)
      expect(() => editor.state.doc.check()).not.toThrow()
      expect(ast(editor.getMarkdown())).toEqual(ast(input))
    } finally {
      editor.destroy()
    }
  })
  test("imagem exclusiva mantém destino e raiz válida", () => {
    const editor = makeEditor(ROOT_IMAGE)
    try {
      expect(() => editor.state.doc.check()).not.toThrow()
      expect(editor.getMarkdown()).toContain("![alpha](https://example.test/x)")
    } finally {
      editor.destroy()
    }
  })
  test.each(CASES)("setContent e colagem Markdown: $cause", ({ input }) => {
    const editor = makeEditor("old")
    try {
      editor.commands.setContent(input, { contentType: "markdown" })
      expect(ast(editor.getMarkdown())).toEqual(ast(input))
      editor.commands.setContent("", { contentType: "markdown" })
      editor.commands.insertContent(input, { contentType: "markdown" })
      expect(ast(editor.getMarkdown())).toEqual(ast(input))
      expect(() => editor.state.doc.check()).not.toThrow()
    } finally {
      editor.destroy()
    }
  })
})

describe("link destinations with parentheses", () => {
  const linked = (href: string) =>
    new Editor({
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "function", marks: [{ type: "link", attrs: { href } }] },
              { type: "text", text: " tail" },
            ],
          },
        ],
      },
      element: null,
      extensions: richEditorContentExtensions(),
    })
  test("a balanced pair keeps the whole link", () => {
    const editor = linked("https://en.wikipedia.org/wiki/Function_(mathematics)")
    try {
      const markdown = editor.getMarkdown()
      expect(markdown).toBe(
        "[function](https://en.wikipedia.org/wiki/Function_(mathematics%29) tail",
      )
      expect(JSON.stringify(ast(markdown))).toContain(
        '"href":"https://en.wikipedia.org/wiki/Function_(mathematics%29"',
      )
      expect(JSON.stringify(ast(markdown))).not.toContain('"text":")')
    } finally {
      editor.destroy()
    }
  })
  test("a closing parenthesis cannot end the link and inject a mention", () => {
    const editor = linked(
      "https://a.example/x)[@V](mention:11111111-1111-4111-8111-111111111111",
    )
    try {
      const markdown = editor.getMarkdown()
      expect(JSON.stringify(ast(markdown))).not.toContain('"type":"mention"')
    } finally {
      editor.destroy()
    }
  })
  // G4 — the serializer writes [label](destination) only when the reader
  // re-reads it as one link: the normalized destination is a safe http(s)
  // URL and the label has no "]". Otherwise the label's text stays and the
  // destination is dropped, so an href can no longer inject a mention or
  // an emphasis the document does not show.
  test("an href the reader cannot re-read as a link stores no injected inline (G4)", () => {
    for (const c of [
      {
        name: "schemeless mention in the path",
        href: "a.example/[@V](mention:12345678-1234-1234-1234-123456789abc",
      },
      {
        name: "schemeless bold in the path",
        href: "a.example/**injected**",
      },
      {
        name: "http mention in the path",
        href: "https://a.example/[@V](mention:12345678-1234-1234-1234-123456789abc",
      },
      {
        name: "javascript destination",
        href: "javascript:alert(1)",
      },
    ]) {
      const editor = linked(c.href)
      try {
        const inlines = JSON.stringify(ast(editor.getMarkdown()))
        expect(inlines, c.name).not.toContain('"type":"mention"')
        expect(inlines, c.name).not.toContain('"type":"strong"')
      } finally {
        editor.destroy()
      }
    }
  })
  test("a label with a ] keeps its text and an inert, visible destination", () => {
    const editor = new Editor({
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "a]b",
                marks: [
                  {
                    type: "link",
                    attrs: {
                      href: "https://a.example/[@V](mention:12345678-1234-1234-1234-123456789abc",
                    },
                  },
                ],
              },
              { type: "text", text: " tail" },
            ],
          },
        ],
      },
      element: null,
      extensions: richEditorContentExtensions(),
    })
    try {
      const markdown = editor.getMarkdown()
      // The reader cannot read the link back (its label ends at the first
      // "]"), so the URL stays visible as text, with every Markdown syntax
      // character percent-encoded: nothing in it forms a mention or a link.
      expect(markdown).toBe(
        "[a\\]b](https://a.example/%5B%40V%5D%28mention:12345678-1234-1234-1234-123456789abc) tail",
      )
      const read = JSON.stringify(ast(markdown))
      expect(read).not.toContain('"type":"mention"')
      expect(read).toContain("https://a.example/%5B%40V%5D%28mention:")
    } finally {
      editor.destroy()
    }
  })
  test("an honest schemeless href is stored with the https scheme (G4)", () => {
    const editor = linked("example.com")
    try {
      expect(editor.getMarkdown()).toBe("[function](https://example.com) tail")
    } finally {
      editor.destroy()
    }
  })
})
