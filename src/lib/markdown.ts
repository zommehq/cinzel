/** Same ceiling as `updateIssueContent`: anything past this is not rendered. */
export const MARKDOWN_MAX_LENGTH = 20_000

/**
 * Render ceiling for the fields the domain admits up to 200k (artifact
 * bodies, intake context/outcome, AI drafts). A widened read window may
 * never grow past it, whatever argument it is given.
 */
export const MARKDOWN_EXPANDED_MAX_LENGTH = 200_000

import { isMentionUserId } from "./mentions"

const INLINE_DEPTH = 12

/**
 * The window `parseMarkdown` actually cuts at: the default read cap, a
 * finite argument widened up to the expanded ceiling, or zero for a
 * non-positive one. Non-finite arguments (NaN, ±Infinity) never remove the
 * cap and fall back to the default.
 */
function resolveMarkdownWindow(maxLength: number): number {
  if (!Number.isFinite(maxLength)) return MARKDOWN_MAX_LENGTH
  if (maxLength <= 0) return 0
  return Math.min(maxLength, MARKDOWN_EXPANDED_MAX_LENGTH)
}

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }
  /** `[@Name](mention:<userId>)` (`@/lib/mentions`); `label` is the name without `@`. */
  | { type: "mention"; userId: string; label: string }

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "ul"; items: Inline[][]; checked?: (boolean | null)[] }
  | { type: "ol"; items: Inline[][]; checked?: (boolean | null)[] }
  | { type: "quote"; paragraphs: Inline[][] }
  | { type: "code"; text: string }
  | { type: "hr" }
  | { type: "table"; header: Inline[][]; rows: Inline[][][] }

const SAFE_HTTP_URL = /^https?:\/\/[^\s"'<>\\]+$/i

/**
 * `http` and `https` only. `javascript:`, `data:`, `mailto:` and relative
 * URLs are not links; the caller keeps the source characters as text.
 */
export function isSafeHttpUrl(value: string): boolean {
  const url = value.trim()
  if (!SAFE_HTTP_URL.test(url)) return false
  for (let index = 0; index < url.length; index += 1) {
    if (url.charCodeAt(index) <= 0x1f) return false
  }
  return true
}

/**
 * The href the rich editor accepts for a new link: `http(s):` only, through
 * `isSafeHttpUrl` (the read view rejects anything else, so the editor must
 * not create it). A scheme-less value gets `https://` prefixed.
 */
export function normalizeLinkHref(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  // A value that already carries a URL scheme must be `http(s):` — anything
  // else (`javascript:`, `mailto:`, `data:`, …) is refused, mirroring the
  // read view. A bare `/path` cannot become a domain, so it is refused too.
  if (/^([a-z][a-z0-9+.-]*):/i.test(value)) {
    return isSafeHttpUrl(value) ? value : null
  }
  if (value.startsWith("/")) return null
  const href = `https://${value}`
  return isSafeHttpUrl(href) ? href : null
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, body: string) => {
      if (body === "amp") return "&"
      if (body === "lt") return "<"
      if (body === "gt") return ">"
      if (body === "quot") return '"'
      if (body === "apos") return "'"
      const code =
        body[1] === "x"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10)
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return match
      return String.fromCodePoint(code)
    },
  )
}

/**
 * The ASCII punctuation set of CommonMark: a backslash before one of these
 * characters is an escape and renders the character literally. Backslashes
 * only act inside inline text — code spans and fenced blocks are handled
 * earlier and keep their backslashes verbatim.
 */
const PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"

/**
 * `[@label](mention:<id>)` at the scan position (sticky). The label is one
 * line of at most 200 characters with no unescaped `[` or `]`; a backslash
 * escapes ASCII punctuation, as in text. The id is checked afterwards by
 * `isMentionUserId`, so a bad one leaves the whole link as text.
 */
const MENTION_LINK =
  /\[@((?:\\[!-/:-@[-`{-~]|[^\\[\]\n]){1,200})\]\(mention:([^()\s]{1,64})\)/y

function mentionAt(
  input: string,
  index: number,
): { end: number; inline: Inline } | null {
  MENTION_LINK.lastIndex = index
  const match = MENTION_LINK.exec(input)
  if (!match?.[1] || !match[2] || !isMentionUserId(match[2])) return null
  return {
    end: index + match[0].length,
    inline: {
      type: "mention",
      label: match[1].replace(/\\([!-/:-@[-`{-~])/g, "$1"),
      userId: match[2],
    },
  }
}

function parseInlines(input: string, depth = 0): Inline[] {
  if (depth > INLINE_DEPTH)
    return [{ type: "text", text: decodeEntities(input) }]
  const out: Inline[] = []
  let buffer = ""
  const flush = () => {
    if (!buffer) return
    out.push({ type: "text", text: decodeEntities(buffer) })
    buffer = ""
  }
  let index = 0
  // First known "]" position (or -1 when there is no "]" from the last
  // search position on). The search position only moves forward, so a run
  // of "[" without "]" rescans the string tail at most once — the scan is
  // linear.
  let closeBracket: number | undefined
  // Backtick run lengths with no closing run left in the string: the scan
  // only moves forward, so each length is searched to the end at most once.
  const unclosedRuns = new Set<number>()
  while (index < input.length) {
    // A backslash-escaped punctuation mark is literal text (`\*` is `*`),
    // which is what the rich editor's serializer emits to keep typed text
    // from being re-read as markup. Checked first so `\`` is a literal
    // backtick, not the start of a code span.
    if (input[index] === "\\") {
      const next = input[index + 1]
      if (next !== undefined && PUNCTUATION.includes(next)) {
        buffer += next
        index += 2
        continue
      }
    }
    if (input[index] === "`") {
      const span = codeSpanAt(input, index, unclosedRuns)
      if (span.code === null) {
        // An opening run with no closing run of its length is literal.
        buffer += input.slice(index, span.end)
      } else {
        flush()
        out.push({ type: "code", text: span.code })
      }
      index = span.end
      continue
    }
    if (input[index] === "[") {
      const mention = mentionAt(input, index)
      if (mention) {
        flush()
        out.push(mention.inline)
        index = mention.end
        continue
      }
      // Reuse the cached "]" position unless the scan has already passed
      // it; a cached -1 stays valid for any later search position.
      if (
        closeBracket === undefined ||
        (closeBracket > -1 && closeBracket < index + 1)
      ) {
        closeBracket = input.indexOf("]", index + 1)
      }
      const labelEnd = closeBracket
      if (labelEnd > index && input[labelEnd + 1] === "(") {
        const hrefEnd = input.indexOf(")", labelEnd + 2)
        if (hrefEnd > labelEnd + 2) {
          // `<url>` is the CommonMark spelling of the same destination.
          const raw = input.slice(labelEnd + 2, hrefEnd).trim()
          const href =
            raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw
          if (isSafeHttpUrl(href)) {
            flush()
            out.push({
              type: "link",
              href: href.trim(),
              children: parseInlines(
                input.slice(index + 1, labelEnd),
                depth + 1,
              ),
            })
            index = hrefEnd + 1
            continue
          }
        }
      }
    }
    const marker = input.startsWith("**", index)
      ? "**"
      : input.startsWith("__", index)
        ? "__"
        : null
    if (marker) {
      const end = input.indexOf(marker, index + 2)
      if (end > index + 2) {
        flush()
        out.push({
          type: "strong",
          children: parseInlines(input.slice(index + 2, end), depth + 1),
        })
        index = end + 2
        continue
      }
    }
    const emphasis = emphasisAt(input, index)
    if (emphasis) {
      flush()
      out.push({
        type: "em",
        children: parseInlines(
          input.slice(emphasis.start, emphasis.end),
          depth + 1,
        ),
      })
      index = emphasis.end + 1
      continue
    }
    buffer += input[index]
    index += 1
  }
  flush()
  return out
}

/**
 * The code span opening at `index` (CommonMark): a run of N backticks
 * closes at the next run of exactly N, so `` `` a ` b `` `` is one span
 * holding a literal backtick. Inside, one leading and one trailing space
 * are dropped when both are there and the content is not all spaces.
 * `code` is null when no run of that length closes it (the run is then
 * literal text) or when the span is empty, like the single-backtick `` ` ``
 * pair always was.
 */
function codeSpanAt(
  input: string,
  index: number,
  unclosedRuns: Set<number>,
): { code: string | null; end: number } {
  let open = index
  while (input[open] === "`") open += 1
  const length = open - index
  if (unclosedRuns.has(length)) return { code: null, end: open }
  let from = open
  while (true) {
    const close = input.indexOf("`", from)
    if (close === -1) {
      unclosedRuns.add(length)
      return { code: null, end: open }
    }
    let after = close
    while (input[after] === "`") after += 1
    if (after - close === length) {
      const raw = input.slice(open, close)
      if (raw === "") return { code: null, end: after }
      const code =
        raw.length > 1 && raw.startsWith(" ") && raw.endsWith(" ") && raw.trim()
          ? raw.slice(1, -1)
          : raw
      return { code, end: after }
    }
    from = after
  }
}

function emphasisAt(
  input: string,
  index: number,
): { end: number; start: number } | null {
  const marker = input[index]
  if (marker !== "*" && marker !== "_") return null
  if (input[index + 1] === marker) return null
  if (marker === "_" && wordChar(input[index - 1])) return null
  for (let end = index + 1; end < input.length; end += 1) {
    if (input[end] !== marker) continue
    if (input[end + 1] === marker) continue
    if (end === index + 1) continue
    if (marker === "_" && wordChar(input[end + 1])) continue
    return { end, start: index + 1 }
  }
  return null
}

function wordChar(value: string | undefined): boolean {
  return value !== undefined && /[\p{L}\p{N}]/u.test(value)
}

export function isTableSeparator(line: string): boolean {
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

/**
 * Splits a pipe-table line into cells. Only an *unescaped* `|` separates
 * cells: `\|` stays inside the cell and is unescaped back to `|` — the
 * same rule the rich editor's serializer applies when it escapes pipes in
 * cell text.
 */
function splitRow(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "")
  return body
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"))
}

export function isListItem(
  line: string,
  ordered: boolean,
): RegExpExecArray | null {
  return (
    ordered ? /^[ \t]*\d{1,6}\.[ \t]+(.*)$/ : /^[ \t]*[-*+][ \t]+(.*)$/
  ).exec(line)
}

/** `---`, `***` or `___` (three or more, spaces allowed) on a line of its own. */
export function isThematicBreak(line: string): boolean {
  return /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)
}

/** A blockquote line: `>` with optional single space/tab, then the text. */
export const QUOTE_LINE = /^>[ \t]?(.*)$/

export function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? ""
  if (line.startsWith("```")) return true
  if (isThematicBreak(line)) return true
  if (/^(#{1,3})[ \t]+\S/.test(line)) return true
  if (isListItem(line, false) || isListItem(line, true)) return true
  if (QUOTE_LINE.test(line)) return true
  return line.includes("|") && isTableSeparator(lines[index + 1] ?? "")
}

export function parseBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  const blocks: MarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ""
    if (line.trim() === "") {
      index += 1
      continue
    }
    if (line.startsWith("```")) {
      const body: string[] = []
      index += 1
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) {
        body.push(lines[index] ?? "")
        index += 1
      }
      if (index < lines.length) index += 1
      blocks.push({ type: "code", text: body.join("\n") })
      continue
    }
    // Before lists: `- - -` and `* * *` are breaks, not list items.
    if (isThematicBreak(line)) {
      blocks.push({ type: "hr" })
      index += 1
      continue
    }
    if (QUOTE_LINE.test(line)) {
      // Consecutive `>` lines form one paragraph (soft breaks join, like
      // plain paragraphs); a bare `>` line separates two quote paragraphs.
      const groups: string[][] = []
      let current: string[] = []
      while (index < lines.length) {
        const match = QUOTE_LINE.exec(lines[index] ?? "")
        if (!match) break
        if (match[1].trim() === "") {
          groups.push(current)
          current = []
        } else {
          current.push(match[1])
        }
        index += 1
      }
      groups.push(current)
      blocks.push({
        type: "quote",
        paragraphs: groups
          .filter((group) => group.length > 0)
          .map((group) => parseInlines(group.join(" "))),
      })
      continue
    }
    const heading = /^(#{1,3})[ \t]+(\S.*)$/.exec(line)
    if (heading?.[1] && heading[2]) {
      blocks.push({
        type: "heading",
        level: heading[1].length as 1 | 2 | 3,
        children: parseInlines(heading[2].trim()),
      })
      index += 1
      continue
    }
    if (line.includes("|") && isTableSeparator(lines[index + 1] ?? "")) {
      const header = splitRow(line).map((cell) => parseInlines(cell))
      index += 2
      const rows: Inline[][][] = []
      while (
        index < lines.length &&
        (lines[index] ?? "").trim() !== "" &&
        (lines[index] ?? "").includes("|")
      ) {
        rows.push(
          splitRow(lines[index] ?? "").map((cell) => parseInlines(cell)),
        )
        index += 1
      }
      blocks.push({ type: "table", header, rows })
      continue
    }
    const unordered = isListItem(line, false)
    const ordered = isListItem(line, true)
    // A marker with no text (`- `) is not an item: the item loop below would
    // stop before consuming it and this loop would meet the same line again,
    // forever (DJA-586). It falls through to a paragraph instead.
    if (unordered?.[1] || ordered?.[1]) {
      const asOrdered = Boolean(ordered)
      const items: Inline[][] = []
      const checked: (boolean | null)[] = []
      while (index < lines.length) {
        // A break line (`- - -`) ends the list instead of becoming an item.
        if (isThematicBreak(lines[index] ?? "")) break
        const match = isListItem(lines[index] ?? "", asOrdered)
        if (!match?.[1]) break
        // GFM task item: `[ ]`, `[x]` or `[X]` followed by its text.
        const task = /^\[([ xX])\][ \t]+(\S.*)$/.exec(match[1])
        items.push(parseInlines(task?.[2] ?? match[1]))
        checked.push(task?.[1] ? task[1] !== " " : null)
        index += 1
      }
      const list = asOrdered
        ? { type: "ol" as const, items }
        : { type: "ul" as const, items }
      blocks.push(
        checked.some((state) => state !== null) ? { ...list, checked } : list,
      )
      continue
    }
    const paragraph: string[] = []
    while (index < lines.length && (lines[index] ?? "").trim() !== "") {
      if (paragraph.length > 0 && isBlockStart(lines, index)) break
      paragraph.push((lines[index] ?? "").trim())
      index += 1
    }
    blocks.push({
      type: "paragraph",
      children: parseInlines(paragraph.join(" ")),
    })
  }
  return blocks
}

/**
 * Block structure of a Markdown source, cut at `maxLength` characters
 * (default `MARKDOWN_MAX_LENGTH`, ceiling `MARKDOWN_EXPANDED_MAX_LENGTH`).
 * Past the window the tail is dropped with a plain prefix cut — never a
 * newline-aligned cut, so a single long paragraph is not hidden whole.
 */
export function parseMarkdown(
  source: string,
  maxLength = MARKDOWN_MAX_LENGTH,
): MarkdownBlock[] {
  const window = resolveMarkdownWindow(maxLength)
  const capped = source.length > window ? source.slice(0, window) : source
  return parseBlocks(capped)
}

function inlinePlain(nodes: readonly Inline[]): string {
  let text = ""
  for (const node of nodes) {
    if (node.type === "text" || node.type === "code") text += node.text
    else if (node.type === "mention") text += `@${node.label}`
    else text += inlinePlain(node.children)
  }
  return text
}

function blockPlain(block: MarkdownBlock): string {
  if (block.type === "code") return block.text
  if (block.type === "hr") return ""
  if (block.type === "quote") {
    return block.paragraphs.map((inlines) => inlinePlain(inlines)).join(" ")
  }
  if (block.type === "ul" || block.type === "ol") {
    return block.items.map((item) => inlinePlain(item)).join(" ")
  }
  if (block.type === "table") {
    return [...block.header, ...block.rows.flat()]
      .map((cell) => inlinePlain(cell))
      .join(" ")
  }
  return inlinePlain(block.children)
}

/**
 * Visible text of a description. Markers are dropped, a link becomes its
 * label, and the result is cut at `maxLength` characters.
 */
export function markdownToPlainText(source: string, maxLength: number): string {
  const text = parseMarkdown(source)
    .map(blockPlain)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  if (maxLength <= 0) return ""
  return text.length <= maxLength ? text : text.slice(0, maxLength).trimEnd()
}
