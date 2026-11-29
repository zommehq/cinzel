import { MarkdownManager } from "@tiptap/markdown"
import { getSchema } from "@tiptap/core"
import { Node } from "@tiptap/pm/model"
import { EditorState } from "@tiptap/pm/state"
import { describe, expect, test } from "vitest"
import { normalizeLinkHref, markdownToPlainText, parseMarkdown, type Inline, type MarkdownBlock } from "@/lib/markdown"
import {
  filterMentionMembers,
  filterSlashItems,
  findContractViolations,
  headingsRestricted,
  isAllowedEditorHref,
  isInsideTableCell,
  richEditorContentExtensions,
  sanitizeRichEditorDoc,
  SLASH_ITEMS,
  type SlashItem,
  type SlashItemKey,
} from "./tiptap"

/**
 * The editor and the read view must agree on the same Markdown subset.
 * `@tiptap/markdown` exposes a DOM-free `MarkdownManager` (parse/serialize)
 * over the exact content extensions the editor mounts, so the round trip the
 * editor performs is verified here in the node environment; the full editor
 * DOM behavior (menus, key bindings) is covered by
 * `tests/e2e/rich-editor.e2e.test.ts`.
 */
const manager = new MarkdownManager({
  extensions: richEditorContentExtensions(),
})

const roundTrip = (markdown: string) => manager.serialize(manager.parse(markdown))

/** The renderer's view of the editor's output must match its view of the input. */
function rendererStable(markdown: string) {
  const before: MarkdownBlock[] = parseMarkdown(markdown)
  const after: MarkdownBlock[] = parseMarkdown(roundTrip(markdown))
  expect(after).toEqual(before)
}

/** Joins the plain text of a renderer table cell's inlines. */
function inlineText(inline: Inline): string {
  if (inline.type === "text" || inline.type === "code") return inline.text
  if (inline.type === "mention") return `@${inline.label}`
  return inline.children.map(inlineText).join("")
}

function cellText(cell: readonly Inline[]): string {
  return cell.map(inlineText).join("")
}

describe("@tiptap/markdown subset round trip", () => {
  test("headings 1–3 keep their level", () => {
    expect(roundTrip("# Um\n\n## Dois\n\n### Três")).toBe(
      "# Um\n\n## Dois\n\n### Três",
    )
  })

  test("the heading restriction to levels 1–3 is a schema rule (E2E covers it)", () => {
    // The schema-less manager keeps the level it parsed, so this only proves
    // what the editor's schema enforces: `heading.levels` is `[1, 2, 3]`
    // (see `richEditorContentExtensions`), and a level-4 heading is a
    // paragraph in the editor DOM — asserted in
    // `tests/e2e/rich-editor.e2e.test.ts`.
    expect(manager.serialize(manager.parse("### Três"))).toBe("### Três")
  })

  test("inlines: bold, italic, inline code and http(s) links", () => {
    rendererStable("Texto com **negrito**, *itálico*, `código` e [link](https://exemplo.com).")
  })

  test("bullets, ordered lists and GFM task items (checked and not)", () => {
    rendererStable(
      [
        "- item um",
        "- item dois",
        "",
        "1. primeiro",
        "2. segundo",
        "",
        "- [ ] pendente",
        "- [x] feito",
      ].join("\n"),
    )
  })

  test("quotes: consecutive lines fold into one paragraph, bare > splits", () => {
    rendererStable(
      [
        "> primeira linha",
        "> segunda linha",
        ">",
        "> outra citação",
      ].join("\n"),
    )
  })

  test("fenced code blocks keep their content verbatim", () => {
    const source = "```ts\nconst a = 1\nconsole.log(a)\n```"
    expect(roundTrip(source)).toBe(source)
  })

  test("horizontal rule", () => {
    expect(roundTrip("antes\n\n---\n\ndepois")).toBe("antes\n\n---\n\ndepois")
  })

  test("relative and non-http links stay plain text (renderer rule)", () => {
    rendererStable("[local](/caminho) e [script](javascript:alert(1))")
  })

  test("tables round-trip through the editor (the P1 survival case)", () => {
    const source = ["| Chave | Valor |", "| --- | --- |", "| A | B |"].join("\n")
    const serialized = roundTrip(source)
    // The view is identical before and after the editor's parse/serialize.
    rendererStable(source)
    // The serialized shape is a pipe table the renderer parses back.
    const [table] = parseMarkdown(serialized)
    expect(table?.type).toBe("table")
    if (table?.type !== "table") return
    expect(table.header.map((cell) => cellText(cell))).toEqual(["Chave", "Valor"])
    expect(table.rows[0]?.map((cell) => cellText(cell))).toEqual(["A", "B"])
  })

  test("table cells keep inline marks and unescaped-pipe text", () => {
    // The serializer escapes `|` in cell text; the editor import and the
    // renderer must both read the cell back with the literal pipe.
    const source = ["| a\\|b | `c` |", "| --- | --- |", "| **x** |  |"].join("\n")
    rendererStable(source)
    const [table] = parseMarkdown(roundTrip(source))
    expect(table?.type).toBe("table")
    if (table?.type !== "table") return
    expect(table.header.map((cell) => cellText(cell))).toEqual(["a|b", "c"])
    expect(table.rows[0]?.map((cell) => cellText(cell))).toEqual(["x", ""])
    const [row] = table.rows
    const [strong] = row?.[0] ?? []
    expect(strong?.type).toBe("strong")
  })

  test("the Markdown import refuses non-http links (P2, all entry points)", () => {
    // `manager.parse` returns the doc's JSONContent.
    const ftpDoc = manager.parse("[ftp](ftp://exemplo.com)")
    expect(ftpDoc.type).toBe("doc")
    const ftpParagraph = ftpDoc.content?.[0]
    expect(ftpParagraph?.type).toBe("paragraph")
    const [ftpText] = ftpParagraph?.content ?? []
    // The raw [label](href) characters stay as text — no link mark.
    expect(ftpText?.marks ?? []).toEqual([])
    expect(ftpText?.text).toBe("[ftp](ftp://exemplo.com)")
    const safeDoc = manager.parse("[ok](https://exemplo.com)")
    const safeParagraph = safeDoc.content?.[0]
    expect(safeParagraph?.type).toBe("paragraph")
    const [safeText] = safeParagraph?.content ?? []
    expect(safeText?.marks?.some((mark) => mark.type === "link")).toBe(true)
    expect(safeText?.marks?.[0]?.attrs?.href).toBe("https://exemplo.com")
    const relativeDoc = manager.parse("[local](/caminho)")
    const relativeParagraph = relativeDoc.content?.[0]
    const [relativeText] = relativeParagraph?.content ?? []
    expect(relativeText?.marks ?? []).toEqual([])
    // And all three survive the round trip with the same renderer view.
    rendererStable(
      "[ftp](ftp://exemplo.com) [ok](https://exemplo.com) [local](/caminho)",
    )
  })

  test("the Markdown import flattens quote blocks to paragraphs (P2)", () => {
    // `> # h` + `> x` reads as the one paragraph `# h x` in the renderer.
    const doc = manager.parse("> # h\n> x")
    const [quote] = doc.content ?? []
    expect(quote?.type).toBe("blockquote")
    expect(quote?.content).toHaveLength(1)
    const [paragraph] = quote?.content ?? []
    expect(paragraph?.type).toBe("paragraph")
    expect(paragraph?.content?.[0]?.text).toBe("# h x")
    // A bare `>` line splits two paragraphs, matching the renderer.
    const two = manager.parse("> p1\n>\n> p2")
    const [quote2] = two.content ?? []
    expect(quote2?.type).toBe("blockquote")
    expect(quote2?.content).toHaveLength(2)
    // Inline marks survive the flattening (marks ride the text nodes).
    const marked = manager.parse("> **b** e [ok](https://exemplo.com)")
    const [quote3] = marked.content ?? []
    const [para3] = quote3?.content ?? []
    expect(
      para3?.content?.some(
        (node) => node.marks?.some((mark) => mark.type === "bold"),
      ),
    ).toBe(true)
    expect(
      para3?.content?.some(
        (node) => node.marks?.some((mark) => mark.type === "link"),
      ),
    ).toBe(true)
    // The schema itself restricts quotes to paragraphs.
    const schema = getSchema(richEditorContentExtensions())
    expect(schema.nodes.blockquote.spec.content).toEqual("paragraph+")
    // And the whole round trip is renderer-stable.
    rendererStable("> # h\n> x\n>\n> segunda")
  })

  test("typed text survives the serializer's escapes (P2, both views agree)", () => {
    // The doc holds the literal characters the user typed; the serializer
    // escapes them; the renderer must read them back exactly.
    const cases: [string, string][] = [
      ["2 \\* 3 = 6", "2 * 3 = 6"],
      ["Use \\*\\* markers", "Use ** markers"],
      ["a\\bb", "a\\bb"],
      ["fim \\", "fim \\"],
    ]
    for (const [source, typed] of cases) {
      expect(markdownToPlainText(roundTrip(source), 200)).toBe(typed)
    }
  })
  test("the full mixed document survives a round trip", () => {
    rendererStable(
      [
        "# Título",
        "",
        "Introdução com **destaque** e [link](https://cinzel.app).",
        "",
        "## Lista",
        "",
        "- [ ] tarefa aberta",
        "- [x] tarefa fechada",
        "",
        "> citação em",
        "> duas linhas",
        "",
        "```",
        "código",
        "```",
        "",
        "---",
      ].join("\n"),
    )
  })
})

/** The editor's cell/quote contract is kept by a transaction append; the
 * function under test is schema-level, so it runs in the node environment
 * over a real ProseMirror state (the DOM wiring is covered by E2E). */
const sanitizeSchema = getSchema(richEditorContentExtensions())

function docFromJson(json: Parameters<typeof Node.fromJSON>[1]) {
  return Node.fromJSON(sanitizeSchema, json)
}

type JsonNode = {
  type: string
  attrs?: Record<string, unknown>
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
  text?: string
  content?: JsonNode[]
}

function sanitizeDoc(json: Parameters<typeof Node.fromJSON>[1]) {
  const state = EditorState.create({ doc: Node.fromJSON(sanitizeSchema, json) })
  const fix = sanitizeRichEditorDoc(state)
  if (fix === null) return null
  // Plugin-free test state: applying the fix transaction directly is safe
  // (the recursion guard matters only inside the plugin pipeline).
  return state.apply(fix)
}

describe("sanitizeRichEditorDoc (cell/quote contract)", () => {
  test("a clean doc needs no fix", () => {
    const state = EditorState.create({
      doc: Node.fromJSON(sanitizeSchema, {
        type: "doc",
        content: [
          {
            type: "table",
            content: [
              {
                type: "tableRow",
                content: [
                  {
                    type: "tableCell",
                    content: [
                      {
                        type: "paragraph",
                        content: [{ type: "text", text: "ok" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    expect(sanitizeRichEditorDoc(state)).toBeNull()
  })

  test("a two-paragraph cell collapses to one paragraph, marks preserved", () => {
    const fixed = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        { type: "text", marks: [{ type: "bold" }], text: "um" },
                      ],
                    },
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "dois" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(fixed).not.toBeNull()
    let cellText: string | null = null
    fixed?.doc.descendants((node) => {
      if (node.type.name === "tableCell") cellText = node.textContent
      return true
    })
    expect(cellText).toBe("um dois")
    const json = fixed?.doc.toJSON() as { content: JsonNode[] }
    const cell = json.content?.[0]?.content?.[0]?.content?.[0]
    expect(cell?.content).toHaveLength(1)
    expect(cell?.content?.[0]?.type).toBe("paragraph")
    expect(cell?.content?.[0]?.content?.[0]?.marks?.[0]?.type).toBe("bold")
  })

  test("a heading pasted into a cell becomes its source-like text", () => {
    const fixed = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "base" }],
                    },
                    {
                      type: "heading",
                      attrs: { level: 2 },
                      content: [{ type: "text", text: "título" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(fixed).not.toBeNull()
    let cellText: string | null = null
    fixed?.doc.descendants((node) => {
      if (node.type.name === "tableHeader") cellText = node.textContent
      return true
    })
    expect(cellText).toBe("base ## título")
    const json = fixed?.doc.toJSON() as { content: JsonNode[] }
    const cell = json.content?.[0]?.content?.[0]?.content?.[0]
    expect(cell?.type).toBe("tableHeader")
    expect(cell?.content).toHaveLength(1)
  })

  test("a block pasted into a quote becomes a paragraph of literal text", () => {
    const fixed = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "texto" }],
            },
            {
              type: "bulletList",
              content: [
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "item" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(fixed).not.toBeNull()
    let quoteText: string | null = null
    let paragraphCount = 0
    fixed?.doc.descendants((node) => {
      if (node.type.name === "blockquote") quoteText = node.textContent
      if (node.type.name === "paragraph") paragraphCount += 1
      return true
    })
    // `textContent` joins children without separators.
    expect(quoteText).toBe("texto- item")
    expect(paragraphCount).toBe(2)
    const json = fixed?.doc.toJSON() as { content: JsonNode[] }
    expect(json.content?.[0]?.content).toHaveLength(2)
  })

  test("empty blocks inside a cell or quote do not throw and keep valid paragraphs", () => {
    // A pasted `<pre><code></code></pre>` is schema-valid cell content but
    // yields no text: normalization must not build an empty text node —
    // `schema.text("")` throws `RangeError`.
    const cellFix = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    { type: "codeBlock" },
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "keep" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(cellFix).not.toBeNull()
    let cellText = ""
    cellFix?.doc.nodesBetween(0, cellFix.doc.content.size, (node) => {
      if (node.type.name === "tableCell") cellText = node.textContent
      return true
    })
    expect(cellText).toBe("keep")
    expect(findContractViolations(cellFix!.doc)).toEqual([])

    const quoteFix = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            { type: "codeBlock" },
            { type: "paragraph", content: [{ type: "text", text: "texto" }] },
          ],
        },
      ],
    })
    expect(quoteFix).not.toBeNull()
    expect(findContractViolations(quoteFix!.doc)).toEqual([])
    let quoteText = ""
    quoteFix!.doc.nodesBetween(0, quoteFix!.doc.content.size, (node) => {
      if (node.type.name === "blockquote") quoteText = node.textContent
      return true
    })
    expect(quoteText).toBe("texto")

    // A cell whose only block is empty still becomes a valid empty
    // paragraph, and the fix is idempotent on the result.
    const emptyFix = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [{ type: "tableCell", content: [{ type: "codeBlock" }] }],
            },
          ],
        },
      ],
    })
    expect(emptyFix).not.toBeNull()
    expect(findContractViolations(emptyFix!.doc)).toEqual([])
    let emptyText = "sentinel"
    emptyFix!.doc.nodesBetween(0, emptyFix!.doc.content.size, (node) => {
      if (node.type.name === "tableCell") emptyText = node.textContent
      return true
    })
    expect(emptyText).toBe("")
    expect(
      sanitizeRichEditorDoc(EditorState.create({ doc: emptyFix!.doc })),
    ).toBeNull()
  })
})

describe("findContractViolations (shared cell/quote predicate)", () => {
  test("a clean doc has no violation", () => {
    const doc = docFromJson({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "ok" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "citado" }],
            },
          ],
        },
      ],
    })
    expect(findContractViolations(doc)).toEqual([])
  })

  test("a two-paragraph cell and a block inside a quote are violations", () => {
    const doc = docFromJson({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "um" }],
                    },
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "dois" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "texto" }],
            },
            {
              type: "heading",
              attrs: { level: 1 },
              content: [{ type: "text", text: "h" }],
            },
          ],
        },
      ],
    })
    const violations = findContractViolations(doc)
    expect(violations).toHaveLength(2)
    // Each range covers a whole node: applying a replace over it is valid.
    for (const { from, to } of violations) {
      expect(to).toBeGreaterThan(from)
      expect(doc.nodeAt(from)?.nodeSize).toBe(to - from)
    }
    // A quote split into paragraphs by an Enter is NOT a violation.
    const split = docFromJson({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "um" }],
            },
            {
              type: "paragraph",
              content: [{ type: "text", text: "dois" }],
            },
          ],
        },
      ],
    })
    expect(findContractViolations(split)).toEqual([])
  })
})

describe("isInsideTableCell (Enter no-op predicate)", () => {
  const doc = docFromJson({
    type: "doc",
    content: [
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              {
                type: "tableCell",
                content: [
                  {
                    type: "paragraph",
                    content: [{ type: "text", text: "cel" }],
                  },
                ],
              },
              {
                type: "tableHeader",
                content: [
                  {
                    type: "paragraph",
                    content: [{ type: "text", text: "cab" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "paragraph",
        content: [{ type: "text", text: "fora" }],
      },
    ],
  })
  const cellNode = doc.nodeAt(3)!
  const headerFrom = 3 + cellNode.nodeSize
  const insideCell = doc.resolve(3 + 2)
  const insideHeader = doc.resolve(headerFrom + 2)
  const outside = doc.resolve(doc.content.size - 1)
  test("a caret in a cell or header is inside a table cell", () => {
    expect(isInsideTableCell(insideCell)).toBe(true)
    expect(isInsideTableCell(insideHeader)).toBe(true)
  })
  test("a caret in the surrounding doc is not", () => {
    expect(isInsideTableCell(outside)).toBe(false)
  })
})

describe("headingsRestricted", () => {
  test("flags selections inside cells and quotes, not elsewhere", () => {
    const doc = Node.fromJSON(sanitizeSchema, {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "célula" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "livre" }] },
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "citado" }],
            },
          ],
        },
      ],
    })
    const state = EditorState.create({ doc })
    const positions: number[] = []
    doc.descendants((node, pos) => {
      if (node.isText && (node.text === "célula" || node.text === "citado")) {
        positions.push(pos + 1)
      }
      return true
    })
    expect(positions).toHaveLength(2)
    for (const pos of positions) {
      expect(headingsRestrictedFor(state, pos)).toBe(true)
    }
    let freePos = 0
    doc.descendants((node, pos) => {
      if (node.isText && node.text === "livre") freePos = pos + 1
      return true
    })
    expect(freePos).toBeGreaterThan(0)
    expect(headingsRestrictedFor(state, freePos)).toBe(false)
  })
})

/** `headingsRestricted` reads `editor.state.selection.$from`; the check
 * itself is schema-level, so a real PM position stands in for the editor. */
function headingsRestrictedFor(state: EditorState, pos: number) {
  const fakeEditor = {
    state: { selection: { $from: state.doc.resolve(pos) } },
  } as unknown as Parameters<typeof headingsRestricted>[0]
  return headingsRestricted(fakeEditor)
}

describe("normalizeLinkHref", () => {
  test("keeps explicit http(s) schemes", () => {
    expect(normalizeLinkHref("https://exemplo.com/x")).toBe(
      "https://exemplo.com/x",
    )
    expect(normalizeLinkHref("http://exemplo.com")).toBe("http://exemplo.com")
  })

  test("prefixes bare domains with https://", () => {
    expect(normalizeLinkHref("exemplo.com")).toBe("https://exemplo.com")
  })

  test("refuses the schemes the renderer rejects", () => {
    expect(normalizeLinkHref("javascript:alert(1)")).toBeNull()
    expect(normalizeLinkHref("mailto:alguem@exemplo.com")).toBeNull()
    expect(normalizeLinkHref("")).toBeNull()
    expect(normalizeLinkHref("   ")).toBeNull()
  })

  test("refuses bare relative paths", () => {
    expect(normalizeLinkHref("/caminho/relativo")).toBeNull()
  })
})

describe("isAllowedEditorHref", () => {
  test("accepts the http(s) subset the renderer draws", () => {
    expect(isAllowedEditorHref("https://exemplo.com/x")).toBe(true)
    expect(isAllowedEditorHref("http://exemplo.com")).toBe(true)
    // Bare domains get linkify's `http` default before storage.
    expect(isAllowedEditorHref("exemplo.com")).toBe(true)
    expect(isAllowedEditorHref("EXEMPLO.COM")).toBe(true)
    expect(isAllowedEditorHref("127.0.0.1:8080/a")).toBe(true)
    // An empty value is the "clear the link" case, not a policy failure.
    expect(isAllowedEditorHref("")).toBe(true)
  })

  test("refuses every scheme the renderer rejects, on any entry point", () => {
    expect(isAllowedEditorHref("mailto:alguem@exemplo.com")).toBe(false)
    expect(isAllowedEditorHref("ftp://exemplo.com")).toBe(false)
    expect(isAllowedEditorHref("javascript:alert(1)")).toBe(false)
    expect(isAllowedEditorHref("/caminho/relativo")).toBe(false)
  })
})

describe("filterSlashItems", () => {
  const labels: Record<SlashItemKey, string> = {
    bulletList: "Lista",
    codeBlock: "Bloco de código",
    heading1: "Título 1",
    heading2: "Título 2",
    heading3: "Título 3",
    orderedList: "Lista numerada",
    quote: "Citação",
    taskList: "Lista de tarefas",
  }

  test("an empty query returns every item with its label", () => {
    const items = filterSlashItems("", labels)
    expect(items).toHaveLength(8)
    expect(items.map((item) => item.label)).toContain("Citação")
  })

  test("matches across accents and case", () => {
    const items = filterSlashItems("titulo", labels)
    expect(items.map((item) => item.key)).toEqual([
      "heading1",
      "heading2",
      "heading3",
    ])
  })

  test("a query with no match returns nothing", () => {
    expect(filterSlashItems("zzz", labels)).toEqual([])
  })

  test("the catalog exposes one entry per block", () => {
    const keys = SLASH_ITEMS.map((item) => item.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual([
      "heading1",
      "heading2",
      "heading3",
      "bulletList",
      "orderedList",
      "taskList",
      "codeBlock",
      "quote",
    ])
    for (const item of SLASH_ITEMS) {
      expect(item.icon.length).toBeGreaterThan(0)
    }
    const labeled: SlashItem[] = SLASH_ITEMS.map((item) => ({
      ...item,
      label: labels[item.key],
    }))
    expect(labeled.every((item) => item.label.length > 0)).toBe(true)
  })
})

describe("serializer: literal block markers in paragraphs stay text", () => {
  // The read view's parser turns these lines into other blocks, so a literal
  // paragraph that reads like one is built as doc JSON (the shape a hostile
  // paste can produce) and the contract is: what the read view shows before
  // the save equals what it shows after.
  const paragraphDoc = (text: string) =>
    manager.serialize({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    })

  test.each([
    "---", // thematic break
    "* * *", // spaced thematic break
    "___", // underscore thematic break
    "# Um", // ATX heading
    "## Dois", // ATX heading level 2
    "- item", // bullet
    "* item", // asterisk bullet
    "+ item", // plus bullet
    "1. item", // ordered item
    "12. item", // multi-digit ordered item
    "> citado", // blockquote
    "```js", // code fence
  ])("a paragraph that reads like a block round-trips as literal text %j", (text) => {
    const serialized = paragraphDoc(text)
    expect(parseMarkdown(serialized)).toEqual([
      { type: "paragraph", children: [{ type: "text", text }] },
    ])
  })

  // Mutation captured: a backslash before the indentation escapes a space,
  // which both views keep as a visible backslash. The paragraph's leading
  // spaces are not significant in Markdown, so the read view shows the
  // dashes alone — as text, never as a break.
  test.each([" ---", "   ---"])("an indented literal break stays text without a backslash %j", (text) => {
    expect(parseMarkdown(paragraphDoc(text))).toEqual([
      { type: "paragraph", children: [{ type: "text", text: text.trimStart() }] },
    ])
  })

  // Mutation captured: escaping the serialized line would turn the code
  // span's own triple-backtick delimiter into literal text.
  test("a paragraph that opens with inline code keeps the code mark", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", marks: [{ type: "code" }], text: "a`b``c" }],
        },
      ],
    }
    expect(manager.parse(manager.serialize(doc))).toEqual(doc)
  })

  test("text that does not open a block is serialized untouched", () => {
    // Plain text and near-miss markers get no escape of their own; the
    // stock renderer's leading-emphasis escape (pre-existing) is the only
    // tolerated output change, so `**bold** - x` is checked through the
    // round-trip contract instead of byte equality.
    for (const text of ["--- x", "#x", "Texto comum"]) {
      expect(paragraphDoc(text)).toBe(text)
    }
    const escaped = paragraphDoc("**bold** - x")
    expect(parseMarkdown(escaped)).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "**bold** - x" }] },
    ])
  })
})

describe("mentions in the editor", () => {
  const id = "4f6c2a1e-8b9d-4c3e-a1f2-0123456789ab"

  test("a mention imports as one atomic node and serializes back unchanged", () => {
    const markdown = `Oi [@Ana Lima](mention:${id}), veja.`
    const doc = manager.parse(markdown)
    const paragraph = doc.content?.[0]
    expect(paragraph?.content).toEqual([
      { type: "text", text: "Oi " },
      { type: "mention", attrs: { id, label: "Ana Lima" } },
      { type: "text", text: ", veja." },
    ])
    expect(roundTrip(markdown)).toBe(markdown)
    rendererStable(markdown)
  })

  test("an escaped name survives the round trip", () => {
    const markdown = `[@A\\[b\\] \\\\ c](mention:${id})`
    const doc = manager.parse(markdown)
    expect(doc.content?.[0]?.content?.[0]).toEqual({
      type: "mention",
      attrs: { id, label: "A[b] \\ c" },
    })
    expect(roundTrip(markdown)).toBe(markdown)
    rendererStable(markdown)
  })

  test("a mention: link with an invalid id stays literal text", () => {
    const markdown = "[@Ana](mention:bad id)"
    expect(manager.parse(markdown).content?.[0]?.content).toEqual([
      { type: "text", text: markdown },
    ])
    rendererStable(markdown)
  })

  test("the node built from a member serializes to the decision format", () => {
    const markdown = manager.serialize({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Para " },
            { type: "mention", attrs: { id, label: "Bia\n[x]" } },
          ],
        },
      ],
    })
    expect(markdown).toBe(`Para [@Bia \\[x\\]](mention:${id})`)
  })

  test("the sanitizer keeps a mention when it flattens a heading inside a quote", () => {
    const ana = { type: "mention", attrs: { id, label: "Ana" } }
    const fixed = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "heading",
              attrs: { level: 2 },
              content: [{ type: "text", text: "For " }, ana],
            },
          ],
        },
      ],
    })
    expect(fixed?.doc.toJSON().content?.[0]?.content?.[0]).toEqual({
      type: "paragraph",
      content: [{ type: "text", text: "## For " }, ana],
    })
    expect(manager.serialize(fixed?.doc.toJSON() ?? {})).toContain(
      `[@Ana](mention:${id})`,
    )
  })

  test("the sanitizer keeps a mention when it flattens a list inside a table cell", () => {
    const ana = { type: "mention", attrs: { id, label: "Ana" } }
    const cell = (content: JsonNode[]) => ({ type: "tableCell", content })
    const fixed = sanitizeDoc({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                cell([
                  {
                    type: "bulletList",
                    content: [
                      {
                        type: "listItem",
                        content: [
                          {
                            type: "paragraph",
                            content: [{ type: "text", text: "a " }, ana],
                          },
                        ],
                      },
                    ],
                  },
                ]),
              ],
            },
          ],
        },
      ],
    })
    const row = fixed?.doc.toJSON().content?.[0]?.content?.[0]
    expect(row?.content?.[0]?.content).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "- a " }, ana] },
    ])
  })

  test("filterMentionMembers folds accents and case, by name", () => {
    const members = [
      { id: "a1234567", name: "Ana Lúcia" },
      { id: "b1234567", name: "Bruno" },
      { id: "c1234567", name: "Lucia Prado" },
    ]
    expect(filterMentionMembers("luc", members).map((m) => m.id)).toEqual([
      "a1234567",
      "c1234567",
    ])
    expect(filterMentionMembers("", members)).toHaveLength(3)
    expect(filterMentionMembers("zzz", members)).toEqual([])
  })
})
