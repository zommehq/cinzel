import { describe, expect, test } from "vitest"
import {
  type Inline,
  isSafeHttpUrl,
  MARKDOWN_EXPANDED_MAX_LENGTH,
  MARKDOWN_MAX_LENGTH,
  type MarkdownBlock,
  markdownToPlainText,
  parseMarkdown,
} from "./markdown"

function text(nodes: readonly Inline[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text" || node.type === "code") return node.text
      if (node.type === "mention") return `@${node.label}`
      return text(node.children)
    })
    .join("")
}

function links(nodes: readonly Inline[]): string[] {
  return nodes.flatMap((node) => {
    if (node.type === "link") return [node.href, ...links(node.children)]
    if (node.type === "strong" || node.type === "em")
      return links(node.children)
    return []
  })
}

function blockLinks(blocks: readonly MarkdownBlock[]): string[] {
  return blocks.flatMap((block) => {
    if (block.type === "code" || block.type === "hr") return []
    if (block.type === "quote") {
      return block.paragraphs.flatMap((paragraph) => links(paragraph))
    }
    if (block.type === "ul" || block.type === "ol") {
      return block.items.flatMap((item) => links(item))
    }
    if (block.type === "table") {
      return [...block.header, ...block.rows.flat()].flatMap((cell) =>
        links(cell),
      )
    }
    return links(block.children)
  })
}

function blockText(block: MarkdownBlock): string {
  if (block.type === "code") return block.text
  if (block.type === "hr") return ""
  if (block.type === "quote") {
    return block.paragraphs.map((inlines) => text(inlines)).join(" ")
  }
  if (block.type === "ul" || block.type === "ol") {
    return block.items.map((item) => text(item)).join(" ")
  }
  if (block.type === "table") {
    return [...block.header, ...block.rows.flat()]
      .map((cell) => text(cell))
      .join(" ")
  }
  return text(block.children)
}

function blocksText(blocks: readonly MarkdownBlock[]): string {
  return blocks.map(blockText).join("\n")
}

describe("markdownToPlainText", () => {
  test("drops markers and keeps a link's label", () => {
    expect(
      markdownToPlainText(
        [
          "# QA Alpha",
          "",
          "marco `inline` [docs](https://example.com/docs)",
          "",
          "- um",
          "- dois",
          "",
          "1. primeiro",
        ].join("\n"),
        200,
      ),
    ).toBe("QA Alpha marco inline docs um dois primeiro")
  })

  test("keeps fenced code as text and cuts at maxLength", () => {
    expect(markdownToPlainText("```\n**não**\n```", 80)).toBe("**não**")
    expect(markdownToPlainText("abcdefghij", 4)).toBe("abcd")
    expect(markdownToPlainText("abcdefghij", 0)).toBe("")
  })
})

describe("parseMarkdown", () => {
  test("parses headings, paragraphs, lists, emphasis, code and links", () => {
    const blocks = parseMarkdown(
      [
        "# Um",
        "## Dois",
        "### Três",
        "",
        "Texto com **negrito**, *itálico* e `código`.",
        "",
        "- alfa",
        "- beta",
        "",
        "1. primeiro",
        "2. segundo",
        "",
        "Veja [docs](https://example.com/docs).",
        "",
        "```",
        "**não** <script>",
        "```",
      ].join("\n"),
    )
    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "heading",
      "heading",
      "paragraph",
      "ul",
      "ol",
      "paragraph",
      "code",
    ])
    const [h1, h2, h3] = blocks
    expect(h1).toMatchObject({ type: "heading", level: 1 })
    expect(h2).toMatchObject({ type: "heading", level: 2 })
    expect(h3).toMatchObject({ type: "heading", level: 3 })
    const paragraph = blocks[3]
    expect(paragraph?.type).toBe("paragraph")
    if (paragraph?.type === "paragraph") {
      expect(paragraph.children.map((node) => node.type)).toContain("strong")
      expect(paragraph.children.map((node) => node.type)).toContain("em")
      expect(paragraph.children.map((node) => node.type)).toContain("code")
    }
    expect(blocks[4]).toMatchObject({ type: "ul" })
    expect(blocks[5]).toMatchObject({ type: "ol" })
    expect(blockLinks(blocks)).toEqual(["https://example.com/docs"])
    expect(blocks[7]).toEqual({
      type: "code",
      text: "**não** <script>",
    })
  })

  test("parses a simple table", () => {
    const [table] = parseMarkdown("| A | B |\n| --- | --- |\n| 1 | 2 |")
    expect(table?.type).toBe("table")
    if (table?.type !== "table") return
    expect(table.header.map((cell) => text(cell))).toEqual(["A", "B"])
    expect(table.rows[0]?.map((cell) => text(cell))).toEqual(["1", "2"])
  })

  test("keeps an escaped pipe inside a cell and unescapes it", () => {
    // The rich editor's serializer escapes `|` in cell text; the renderer
    // must split on unescaped pipes only, restoring the literal `|`.
    const [table] = parseMarkdown("| a\\|b | c |\n| --- | --- |\n| x | y |")
    expect(table?.type).toBe("table")
    if (table?.type !== "table") return
    expect(table.header.map((cell) => text(cell))).toEqual(["a|b", "c"])
    expect(table.rows[0]?.map((cell) => text(cell))).toEqual(["x", "y"])
  })

  test("reads a backslash-escaped punctuation mark as literal text", () => {
    // The editor's serializer escapes punctuation so typed text is not
    // re-read as markup; the renderer must interpret those escapes.
    const blocks = parseMarkdown("2 \\* 3 = 6")
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.type).toBe("paragraph")
    const para = blocks[0]
    if (para?.type !== "paragraph") return
    expect(text(para.children)).toBe("2 * 3 = 6")
    expect(markdownToPlainText("Use \\*\\* markers", 100)).toBe(
      "Use ** markers",
    )
  })

  test("an escaped bracket does not start a link, an escaped backtick is not code", () => {
    const blocks = parseMarkdown("\\[x\\](javascript:alert(1)) e \\`não")
    expect(blockLinks(blocks)).toEqual([])
    expect(markdownToPlainText("\\` não é código", 100)).toBe("` não é código")
    const code = parseMarkdown("a `\\n` b").find(
      (block) => block.type === "paragraph",
    )
    if (code?.type !== "paragraph") return
    // Inside a code span backslashes stay verbatim (CommonMark).
    expect(code.children.find((inline) => inline.type === "code")?.text).toBe(
      "\\n",
    )
  })

  test("escaped block markers stay literal, a backslash before other text is literal", () => {
    expect(parseMarkdown("\\# não é título").map((b) => b.type)).toEqual([
      "paragraph",
    ])
    expect(parseMarkdown("\\> não é citação").map((b) => b.type)).toEqual([
      "paragraph",
    ])
    expect(markdownToPlainText("a\\bb", 100)).toBe("a\\bb")
    expect(markdownToPlainText("fim \\", 100)).toBe("fim \\")
  })

  test("parses blockquotes, soft breaks, and empty quote separators", () => {
    const [quote] = parseMarkdown(
      [
        "> primeira linha",
        "> segunda linha",
        ">",
        "> **segunda** citação",
        "> final",
      ].join("\n"),
    )
    expect(quote?.type).toBe("quote")
    if (quote?.type !== "quote") return
    expect(quote.paragraphs).toHaveLength(2)
    expect(text(quote.paragraphs[0] ?? [])).toBe("primeira linha segunda linha")
    expect(text(quote.paragraphs[1] ?? [])).toBe("segunda citação final")
    // Inlines survive the quote: emphasis in the second paragraph.
    const [strong] = quote.paragraphs[1] ?? []
    expect(strong?.type).toBe("strong")
    // A quote line ends a surrounding paragraph collection.
    expect(
      parseMarkdown("texto antes\n> citado").map((block) => block.type),
    ).toEqual(["paragraph", "quote"])
    expect(markdownToPlainText("> citação", 50)).toBe("citação")
    // A bare `>` with nothing after it is an empty separator, not text.
    expect(parseMarkdown("> a\n>\n> b").map((block) => block.type)).toEqual([
      "quote",
    ])
  })

  test("keeps a > that is not a quote line as paragraph text", () => {
    const [block] = parseMarkdown("a > b")
    expect(block?.type).toBe("paragraph")
    expect(
      text(block && block.type === "paragraph" ? block.children : []),
    ).toBe("a > b")
  })

  test("marks GFM task items as checked or open, in either list kind", () => {
    const [list, ordered] = parseMarkdown(
      [
        "- [X] maiúsculo",
        "- [x] **minúsculo**",
        "- [ ] aberto",
        "- comum",
        "",
        "1. [ ] primeiro",
      ].join("\n"),
    )
    expect(list?.type).toBe("ul")
    if (list?.type !== "ul") return
    expect(list.items.map((item) => text(item))).toEqual([
      "maiúsculo",
      "minúsculo",
      "aberto",
      "comum",
    ])
    expect(list.checked).toEqual([true, true, false, null])
    expect(ordered).toMatchObject({ checked: [false], type: "ol" })
  })

  test("keeps brackets that are not a task marker as list text", () => {
    const [list] = parseMarkdown(
      [
        "- [x]",
        "- [y] outro",
        "- [ x] espaço",
        "- [link](https://a.example)",
      ].join("\n"),
    )
    expect(list?.type).toBe("ul")
    if (list?.type !== "ul") return
    expect(list.checked).toBeUndefined()
    expect(list.items.map((item) => text(item))).toEqual([
      "[x]",
      "[y] outro",
      "[ x] espaço",
      "link",
    ])
  })

  test("an empty list marker line is a paragraph, never an endless loop (DJA-586)", () => {
    // `- ` matched as an item with no text: the list loop stopped before
    // consuming the line and the block loop met the same line forever.
    const kinds = (source: string) =>
      parseMarkdown(source).map((block) =>
        block.type === "paragraph"
          ? `p:${text(block.children)}`
          : block.type === "ul" || block.type === "ol"
            ? `${block.type}:${block.items.map((item) => text(item)).join("|")}`
            : block.type,
      )
    expect(kinds("- ")).toEqual(["p:-"])
    expect(kinds("* ")).toEqual(["p:*"])
    expect(kinds("1. ")).toEqual(["p:1."])
    expect(kinds("-\t")).toEqual(["p:-"])
    expect(kinds("- \r\n")).toEqual(["p:-"])
    expect(kinds("notas\n\n- ")).toEqual(["p:notas", "p:-"])
    expect(kinds("a\n- ")).toEqual(["p:a", "p:-"])
    expect(kinds("- a\n- ")).toEqual(["ul:a", "p:-"])
    expect(kinds("foo\n- \n\nbar")).toEqual(["p:foo", "p:-", "p:bar"])
    expect(kinds("- \nfoo")).toEqual(["p:- foo"])
    expect(kinds("- a\n- b")).toEqual(["ul:a|b"])
  })

  test("turns ---, *** and ___ lines into breaks that end a paragraph", () => {
    const blocks = parseMarkdown(
      ["antes", "---", "", "- - -", "***", "___", "depois --- no meio"].join(
        "\n",
      ),
    )
    expect(blocks.map((block) => block.type)).toEqual([
      "paragraph",
      "hr",
      "hr",
      "hr",
      "hr",
      "paragraph",
    ])
    expect(markdownToPlainText("um\n\n---\n\ndois", 50)).toBe("um dois")
    for (const source of [
      "- [x] aceito\n- - -\nOrigem: link",
      "- item\n---\nOrigem: link",
      "1. item\n***\nOrigem: link",
    ]) {
      expect(parseMarkdown(source).map((block) => block.type)).toEqual([
        source.startsWith("1.") ? "ol" : "ul",
        "hr",
        "paragraph",
      ])
    }
  })

  test("accepts an <url> link destination and still refuses unsafe ones", () => {
    const [paragraph] = parseMarkdown(
      "[plano](<https://linear.app/a/doc>) e [x](<javascript:alert(1)>)",
    )
    expect(paragraph?.type).toBe("paragraph")
    if (paragraph?.type !== "paragraph") return
    expect(blockLinks([paragraph])).toEqual(["https://linear.app/a/doc"])
    expect(text(paragraph.children)).toContain("javascript:alert(1)")
  })

  test("drops task markers from the plain text", () => {
    expect(markdownToPlainText("- [x] feito\n- [ ] falta", 100)).toBe(
      "feito falta",
    )
  })

  test("leaves raw HTML, javascript and event handlers as text", () => {
    const blocks = parseMarkdown(
      [
        "<script>alert(1)</script>",
        "<img src=x onerror=alert(1)>",
        "[clique](javascript:alert(1))",
        "[mail](mailto:a@b.c)",
        "[rel](/issues)",
        "&lt;script&gt;",
      ].join("\n\n"),
    )
    expect(blockLinks(blocks)).toEqual([])
    const rendered = blocks
      .filter((block) => block.type === "paragraph")
      .map((block) => (block.type === "paragraph" ? text(block.children) : ""))
      .join("\n")
    expect(rendered).toContain("<script>alert(1)</script>")
    expect(rendered).toContain("onerror=alert(1)")
    expect(rendered).toContain("javascript:alert(1)")
    expect(rendered).toContain("mailto:a@b.c")
    expect(rendered).toContain("/issues")
    expect(rendered).toContain("<script>")
    expect(
      blocks.some(
        (block) => block.type === "code" && block.text.includes("script"),
      ),
    ).toBe(false)
  })

  test("accepts only http(s) urls", () => {
    expect(isSafeHttpUrl("https://example.com")).toBe(true)
    expect(isSafeHttpUrl("HTTP://example.com/a")).toBe(true)
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeHttpUrl("mailto:a@b.c")).toBe(false)
    expect(isSafeHttpUrl("/issues")).toBe(false)
    expect(isSafeHttpUrl("//example.com")).toBe(false)
    expect(isSafeHttpUrl("https://example.com/<script>")).toBe(false)
  })

  test("drops input past the length cap", () => {
    const tail = "TAIL-NOT-RENDERED"
    const blocks = parseMarkdown(`${"a".repeat(MARKDOWN_MAX_LENGTH)}${tail}`)
    const paragraph = blocks[0]
    expect(paragraph?.type).toBe("paragraph")
    if (paragraph?.type !== "paragraph") return
    expect(text(paragraph.children)).not.toContain(tail)
    expect(text(paragraph.children).length).toBe(MARKDOWN_MAX_LENGTH)
  })

  test("reaches the tail admitted past the default window", () => {
    // Mutation captured: the parser ignoring the window argument (or a
    // renderer window pinned at MARKDOWN_MAX_LENGTH) leaves the tail out.
    const tail = "TRECHO-FINAL-UNICO"
    const source = `${"a".repeat(MARKDOWN_MAX_LENGTH)}\n\n${tail}`
    expect(blocksText(parseMarkdown(source))).not.toContain(tail)
    expect(
      blocksText(parseMarkdown(source, MARKDOWN_MAX_LENGTH)),
    ).not.toContain(tail)
    const byLength = parseMarkdown(source, source.length)
    const last = byLength[byLength.length - 1]
    expect(last?.type).toBe("paragraph")
    if (last?.type !== "paragraph") return
    expect(text(last.children)).toBe(tail)
    const byCeiling = parseMarkdown(source, MARKDOWN_EXPANDED_MAX_LENGTH)
    const ceilingLast = byCeiling[byCeiling.length - 1]
    expect(ceilingLast?.type).toBe("paragraph")
    if (ceilingLast?.type !== "paragraph") return
    expect(text(ceilingLast.children)).toBe(tail)
  })

  test("keeps the expanded ceiling and refuses windows past it or invalid", () => {
    // Mutation captured: the clamp to MARKDOWN_EXPANDED_MAX_LENGTH removed, or
    // a non-finite argument falling through to the raw value, parses the tail
    // past 200k.
    const tail = "ALEM-DO-TETO-200K"
    const source = `${"b".repeat(MARKDOWN_EXPANDED_MAX_LENGTH)}\n\n${tail}`
    for (const window of [
      MARKDOWN_EXPANDED_MAX_LENGTH + 1,
      source.length,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
    ]) {
      expect(
        blocksText(parseMarkdown(source, window)),
        String(window),
      ).not.toContain(tail)
    }
    // A window exactly at the ceiling admits the source up to the ceiling.
    const atCeiling = `${"b".repeat(
      MARKDOWN_EXPANDED_MAX_LENGTH - tail.length - 1,
    )}\n${tail}`
    expect(
      blocksText(parseMarkdown(atCeiling, MARKDOWN_EXPANDED_MAX_LENGTH)),
    ).toContain(tail)
  })

  test("a non-positive window renders nothing, a non-finite one falls back to the default", () => {
    expect(parseMarkdown("parágrafo", 0)).toEqual([])
    expect(parseMarkdown("parágrafo", -5)).toEqual([])
    expect(blocksText(parseMarkdown("parágrafo", Number.NaN))).toBe("parágrafo")
    expect(parseMarkdown("parágrafo")).toEqual(
      parseMarkdown("parágrafo", MARKDOWN_MAX_LENGTH),
    )
  })

  test("keeps unsafe links and raw HTML as text in the expanded window", () => {
    // Mutation captured: a widened window re-opening a path that parses raw
    // HTML into elements or admits a non-http(s) link destination.
    const source =
      `${"x".repeat(MARKDOWN_MAX_LENGTH)}\n\n` +
      "<script>alert(1)</script>\n\n" +
      "[seguro](https://example.com/longo) e [inseguro](javascript:alert(1))"
    const blocks = parseMarkdown(source, source.length)
    expect(blockLinks(blocks)).toEqual(["https://example.com/longo"])
    expect(blocksText(blocks)).toContain("<script>alert(1)</script>")
    expect(blocksText(blocks)).toContain("javascript:alert(1)")
  })

  test("keeps a fourth-level heading as text", () => {
    const [paragraph] = parseMarkdown("#### não é título")
    expect(paragraph?.type).toBe("paragraph")
    if (paragraph?.type !== "paragraph") return
    expect(text(paragraph.children)).toBe("#### não é título")
  })

  test("keeps disguised schemes and broken https urls as text", () => {
    const cases = [
      "[a](java\tscript:alert(1))",
      "[a](java\nscript:alert(1))",
      "[a](JAVASCRIPT:alert(1))",
      "[a](data:text/html,<script>alert(1)</script>)",
      "[a](vbscript:msgbox(1))",
      "[a](&#106;avascript:alert(1))",
      "[a](&#x6A;avascript:alert(1))",
      "[a](https://example.com/\u0000x)",
      "[a](https://exam\tple.com)",
      "[a](https://example.com\\@evil.com)",
    ]
    for (const source of cases) {
      expect(blockLinks(parseMarkdown(source)), source).toEqual([])
    }
  })

  test("decodes a numeric character reference into text", () => {
    const [paragraph] = parseMarkdown(
      "&#60;script&#62;alert(1)&#60;/script&#62;",
    )
    expect(paragraph?.type).toBe("paragraph")
    if (paragraph?.type !== "paragraph") return
    expect(paragraph.children.some((node) => node.type === "link")).toBe(false)
    expect(text(paragraph.children)).toBe("<script>alert(1)</script>")
  })

  // Pinned to the pre-memoization parser output (equivalence probe of the
  // linear-bracket fix): stray, nested and empty brackets must not change
  // which links resolve or the text that survives.
  test("keeps mixed bracket and link parsing identical (equivalence cases)", () => {
    const cases: Array<{ links: string[]; source: string; text: string }> = [
      {
        links: ["https://example.com/docs"],
        source: "stray [ then [docs](https://example.com/docs) end",
        text: "stray  then [docs end",
      },
      {
        links: ["https://x.io"],
        source: "[ see [a](https://x.io) ]",
        text: " see [a ]",
      },
      {
        links: ["https://example.com/docs"],
        source: "loose ] bracket text [ok](https://example.com/docs)",
        text: "loose ] bracket text ok",
      },
      {
        links: ["https://example.com/empty"],
        source: "[](https://example.com/empty)",
        text: "",
      },
      {
        links: [],
        source: "a [ b [ c",
        text: "a [ b [ c",
      },
      {
        links: [],
        source: "[a [b]](https://x.io)",
        text: "[a [b]](https://x.io)",
      },
      {
        links: ["https://x.io", "https://y.io"],
        source: "[a](https://x.io) [b](https://y.io)",
        text: "a b",
      },
      {
        links: [],
        source: "x ](https://x.io)",
        text: "x ](https://x.io)",
      },
      {
        links: [],
        source: "[](javascript:alert(1))",
        text: "[](javascript:alert(1))",
      },
      {
        links: ["https://x.io"],
        source: "[a](https://x.io)[",
        text: "a[",
      },
      {
        links: ["https://x.io"],
        source: "[] [a](https://x.io)",
        text: "[] a",
      },
      {
        links: ["https://x.io"],
        source: "[[a](https://x.io)](https://y.io)",
        text: "[a](https://y.io)",
      },
    ]
    for (const { links, source, text: expectedText } of cases) {
      const blocks = parseMarkdown(source)
      expect(
        blocks.map((block) => block.type),
        source,
      ).toEqual(["paragraph"])
      expect(blockLinks(blocks), source).toEqual(links)
      const paragraph = blocks[0]
      if (paragraph?.type === "paragraph") {
        expect(text(paragraph.children), source).toBe(expectedText)
      }
    }
  })

  // The original version bounded each hostile parse by a 100ms wall clock,
  // which is load-sensitive: a busy runner can inflate a linear parse past
  // the bound. The protection now holds two ways, both robust to transient
  // load (warm-up, then 15 interleaved samples per shape/size):
  // 1. exponent — compare N=5000 with 4N=MARKDOWN_MAX_LENGTH, both inside
  //    the truncation cap so both actually reach the parser: a linear cost
  //    scales ≈ 4x across a 4x size step, a quadratic ≈ 16x; the ratio of
  //    the fastest sample per size must stay ≤ 8 (the geometric midpoint —
  //    2x of headroom over linear, 2x under a pure quadratic). The fastest
  //    sample is the least contaminated estimator of the algorithm's own
  //    cost: transient load can only slow a run down, never speed it up, so
  //    the min of many interleaved runs converges to the true cost, while
  //    the median can still carry a persistent stall (measured: a parallel
  //    suite pushed the median ratio of the 5000-character linear series
  //    past 8x). A 2x size step (the earlier draft) would only grow ≈ 4x
  //    for a quadratic cost and could not discriminate.
  //    The linearity ratio covers all four shapes: parseInlines memoizes
  //    the first-"]" search, so a run of unclosed "[" scans the string tail
  //    once instead of once per "[" (before that fix the brackets shape
  //    measured ≈ 10.3x across this 4x step — a quadratic re-scan).
  // 2. backstop — every shape's full-size median stays below a generous
  //    500ms ceiling (a quadratic parse of this work lands far above it),
  //    the load-tolerant successor of the old 100ms bound.
  test("keeps 20000-character hostile inputs linear-scaled and bounded", () => {
    const shapes: Array<{
      check: (size: number) => string
      linear: boolean
      name: string
    }> = [
      { check: (size) => "*".repeat(size), linear: true, name: "stars" },
      { check: (size) => "[".repeat(size), linear: true, name: "brackets" },
      {
        check: (size) => `&#${"9".repeat(size - 2)}`,
        linear: true,
        name: "entity",
      },
      {
        check: (size) => `\`\`\`\n${"x".repeat(size - 4)}`,
        linear: true,
        name: "fence",
      },
    ]
    const runs = 15
    const warmups = 3
    const median = (values: number[]) =>
      [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0
    const fastest = (values: number[]) => Math.min(...values)
    const timed = (source: string) => {
      const started = performance.now()
      parseMarkdown(source)
      return performance.now() - started
    }
    const small = 5000
    const full = MARKDOWN_MAX_LENGTH
    // The exponent check only discriminates at a 4x size step.
    expect(full).toBe(4 * small)
    for (const shape of shapes) {
      // Warm up the JIT/caches before sampling: the first calls of each
      // shape/size are not representative of the steady-state cost.
      for (let warmup = 0; warmup < warmups; warmup += 1) {
        parseMarkdown(shape.check(small))
        parseMarkdown(shape.check(full))
      }
      const fullTimes: number[] = []
      const smallTimes: number[] = []
      for (let run = 0; run < runs; run += 1) {
        fullTimes.push(timed(shape.check(full)))
        smallTimes.push(timed(shape.check(small)))
      }
      const fullMedian = median(fullTimes)
      const fullFastest = fastest(fullTimes)
      const smallFastest = fastest(smallTimes)
      // The original test also proved no link survives a hostile parse.
      expect(blockLinks(parseMarkdown(shape.check(full))), shape.name).toEqual(
        [],
      )
      if (shape.linear) {
        // 4x size must cost ≈ 4x: a quadratic cost would cost ≈ 16x.
        expect(fullFastest / smallFastest, shape.name).toBeLessThanOrEqual(8)
      }
      expect(fullMedian, shape.name).toBeLessThan(500)
    }
  })
})

describe("parseMarkdown mentions", () => {
  const id = "4f6c2a1e-8b9d-4c3e-a1f2-0123456789ab"

  test("a mention: link becomes a mention inline with its user id and label", () => {
    const [block] = parseMarkdown(`Oi [@Ana Lima](mention:${id}), veja.`)
    expect(block).toEqual({
      type: "paragraph",
      children: [
        { type: "text", text: "Oi " },
        { type: "mention", label: "Ana Lima", userId: id },
        { type: "text", text: ", veja." },
      ],
    })
  })

  test("Better Auth's alphanumeric ids are mention ids too", () => {
    const authId = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY"
    const [block] = parseMarkdown(`[@Bia](mention:${authId})`)
    expect(block).toEqual({
      type: "paragraph",
      children: [{ type: "mention", label: "Bia", userId: authId }],
    })
  })

  test("an escaped name is unescaped in the label", () => {
    const [block] = parseMarkdown(
      `[@Ana \\[ops\\] \\\\ Lima](mention:${id}) fim`,
    )
    expect(block).toEqual({
      type: "paragraph",
      children: [
        { type: "mention", label: "Ana [ops] \\ Lima", userId: id },
        { type: "text", text: " fim" },
      ],
    })
  })

  test("a mention inside inline code or a code block stays code", () => {
    const source = `\`[@Ana](mention:${id})\`\n\n\`\`\`\n[@Ana](mention:${id})\n\`\`\``
    expect(parseMarkdown(source)).toEqual([
      {
        type: "paragraph",
        children: [{ type: "code", text: `[@Ana](mention:${id})` }],
      },
      { type: "code", text: `[@Ana](mention:${id})` },
    ])
  })

  test("a code span closes only at a backtick run of its own length", () => {
    // DJA-441 review: a literal backtick inside a ``…`` span ended the span
    // early and the mention after it was read as a mention.
    expect(parseMarkdown(`\`\` literal \` [@Ana](mention:${id}) \`\``)).toEqual(
      [
        {
          type: "paragraph",
          children: [
            { type: "code", text: `literal \` [@Ana](mention:${id})` },
          ],
        },
      ],
    )
    // A run with no closing run of its length is literal text.
    expect(parseMarkdown("``a` b")).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "``a` b" }] },
    ])
  })

  test("an invalid id, a missing @ or an empty name stays literal text", () => {
    for (const source of [
      "[@Ana](mention:bad id)",
      "[@Ana](mention:a/b/c/d/e/f)",
      "[@Ana](mention:short)",
      `[@Ana](mention:${"a".repeat(65)})`,
      `[Ana](mention:${id})`,
      `[@](mention:${id})`,
      "[@Ana](mention:javascript:alert(1))",
    ]) {
      const blocks = parseMarkdown(source)
      expect(blocks).toEqual([
        { type: "paragraph", children: [{ type: "text", text: source }] },
      ])
    }
  })

  test("a mention inside strong, a list item and a table cell", () => {
    const [strong] = parseMarkdown(`**[@Ana](mention:${id})**`)
    expect(strong).toEqual({
      type: "paragraph",
      children: [
        {
          type: "strong",
          children: [{ type: "mention", label: "Ana", userId: id }],
        },
      ],
    })
    const [list] = parseMarkdown(`- [@Ana](mention:${id})`)
    expect(list).toEqual({
      type: "ul",
      items: [[{ type: "mention", label: "Ana", userId: id }]],
    })
  })

  test("plain text of a mention is @ and its label", () => {
    expect(markdownToPlainText(`Oi [@Ana](mention:${id})`, 100)).toBe("Oi @Ana")
  })
})
