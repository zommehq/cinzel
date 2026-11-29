import {
  Extension,
  getChangedRanges,
  type JSONContent,
  Node,
} from "@tiptap/core"
import {
  type EditorState,
  Plugin,
  type StateField,
  type Transaction,
} from "@tiptap/pm/state"
import {
  neverChangeOrigin,
  type ChangeOriginCheck,
} from "./change-origin"
import { AddMarkStep, RemoveMarkStep } from "@tiptap/pm/transform"
import {
  type Inline,
  isBlockStart,
  isListItem,
  isTableSeparator,
  isThematicBreak,
  normalizeLinkHref,
  type MarkdownBlock,
  parseBlocks,
  QUOTE_LINE,
} from "@/lib/markdown"
import { formatMention, isMentionUserId } from "@/lib/mentions"

interface PasteRange {
  from: number
  to: number
}
function subtractRange(
  ranges: PasteRange[],
  removed: PasteRange,
): PasteRange[] {
  return ranges.flatMap((range) => {
    if (removed.to <= range.from || removed.from >= range.to) return [range]
    const parts: PasteRange[] = []
    if (range.from < removed.from)
      parts.push({ from: range.from, to: removed.from })
    if (range.to > removed.to) parts.push({ from: removed.to, to: range.to })
    return parts
  })
}
function mapPasteRanges(
  ranges: PasteRange[],
  transaction: Transaction,
): PasteRange[] {
  let result = ranges
  transaction.mapping.maps.forEach((map, index) => {
    const changes: (PasteRange & { sameText: boolean })[] = []
    const before = transaction.docs[index]
    const after = transaction.docs[index + 1] ?? transaction.doc
    map.forEach((oldFrom, oldTo, from, to) => {
      changes.push({
        from,
        to,
        sameText:
          oldFrom < oldTo &&
          before.textBetween(oldFrom, oldTo, "\n") ===
            after.textBetween(from, to, "\n"),
      })
    })
    result = result
      .map((range) => ({
        from: map.map(range.from, -1),
        to: map.map(range.to, 1),
      }))
      .filter((range) => range.from < range.to)
    if (transaction.getMeta("paste"))
      result.push(...changes.filter((range) => range.from < range.to))
    else
      for (const change of changes) {
        // New typed/replaced text is eligible, even inside or at a pasted
        // boundary. A structural normalization with unchanged text retains
        // its paste provenance instead of implicitly linking that text.
        if (!change.sameText) result = subtractRange(result, change)
      }
  })
  return result
}
export function pastedRangesIn(
  transactions: readonly Transaction[],
): PasteRange[] {
  return transactions.reduce(mapPasteRanges, [] as PasteRange[])
}
export const pastedAutolinkRanges: StateField<PasteRange[]> = {
  init: () => [],
  apply(transaction, ranges) {
    // Provenance lasts only through this applyTransaction batch. Every
    // subsequent independent input starts a fresh scope.
    return mapPasteRanges(
      transaction.getMeta("appendedTransaction") ? ranges : [],
      transaction,
    )
  },
}
export function excludePastedAutolinks(
  original: Transaction | null | undefined,
  state: EditorState,
  ranges: PasteRange[],
): Transaction | null | undefined {
  if (!original || !ranges.length) return original
  const filtered = state.tr
  for (const step of original.steps) {
    if (
      (step instanceof AddMarkStep || step instanceof RemoveMarkStep) &&
      step.mark.type.name === "link"
    ) {
      const allowed = ranges.reduce(
        (parts, range) => subtractRange(parts, range),
        [{ from: step.from, to: step.to }],
      )
      for (const range of allowed)
        filtered.step(
          step instanceof AddMarkStep
            ? new AddMarkStep(range.from, range.to, step.mark)
            : new RemoveMarkStep(range.from, range.to, step.mark),
        )
    } else filtered.step(step)
  }
  return filtered.steps.length ? filtered : null
}

function textNode(text: string): JSONContent[] {
  return text ? [{ type: "text", text }] : []
}
function importInlines(
  nodes: Inline[],
  marks: NonNullable<JSONContent["marks"]> = [],
): JSONContent[] {
  return nodes.flatMap((node): JSONContent[] => {
    if (node.type === "mention")
      return [
        { type: "mention", attrs: { id: node.userId, label: node.label } },
      ]
    if (node.type === "text" || node.type === "code") {
      const content = textNode(node.text)
      const next = node.type === "code" ? [...marks, { type: "code" }] : marks
      return content.map((child) =>
        next.length ? { ...child, marks: next } : child,
      )
    }
    const mark =
      node.type === "link"
        ? { type: "link", attrs: { href: node.href } }
        : { type: node.type === "strong" ? "bold" : "italic" }
    return importInlines(node.children, [...marks, mark])
  })
}
function paragraph(content: Inline[]): JSONContent {
  return { type: "paragraph", content: importInlines(content) }
}

// Use the reader's predicates for boundaries, never CommonMark's lexer. The
// reader remains the authority; a failed representation check falls back to
// editable literal source, not a partially imported block.
function sourceBlocks(source: string): string[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  const result: string[] = []
  let index = 0
  while (index < lines.length) {
    if (!lines[index].trim()) {
      index++
      continue
    }
    const start = index
    const line = lines[index++]
    if (line.startsWith("```")) {
      while (index < lines.length && !lines[index].startsWith("```")) index++
      if (index < lines.length) index++
    } else if (isThematicBreak(line) || /^(#{1,3})[ \t]+\S/.test(line)) {
      // One-line blocks.
    } else if (QUOTE_LINE.test(line)) {
      while (index < lines.length && QUOTE_LINE.test(lines[index])) index++
    } else if (line.includes("|") && isTableSeparator(lines[index] ?? "")) {
      index++
      while (
        index < lines.length &&
        lines[index].trim() &&
        lines[index].includes("|")
      )
        index++
    } else if (isListItem(line, false) || isListItem(line, true)) {
      const ordered = Boolean(isListItem(line, true))
      while (
        index < lines.length &&
        !isThematicBreak(lines[index]) &&
        isListItem(lines[index], ordered)
      )
        index++
    } else {
      while (
        index < lines.length &&
        lines[index].trim() &&
        !isBlockStart(lines, index)
      )
        index++
    }
    result.push(lines.slice(start, index).join("\n"))
  }
  return result
}
function importBlock(block: MarkdownBlock, source: string): JSONContent {
  if (block.type === "paragraph") return paragraph(block.children)
  if (block.type === "heading")
    return {
      type: "heading",
      attrs: { level: block.level },
      content: importInlines(block.children),
    }
  if (block.type === "hr") return { type: "horizontalRule" }
  if (block.type === "code")
    return {
      type: "codeBlock",
      attrs: { language: source.split("\n")[0].replace(/^`+/, "") || null },
      content: textNode(block.text),
    }
  if (block.type === "quote")
    return { type: "blockquote", content: block.paragraphs.map(paragraph) }
  if (block.type === "table") {
    const rows = [block.header, ...block.rows]
    const width = rows.reduce(
      (maximum, row) => Math.max(maximum, row.length),
      0,
    )
    return {
      type: "table",
      content: rows.map((row, index) => ({
        type: "tableRow",
        content: row.map((cell, column) => ({
          type: index === 0 ? "tableHeader" : "tableCell",
          // The reader allows unequal row lengths. Use the standard span
          // on the last cell so PM does not invent cells when editing.
          attrs: {
            colspan: column === row.length - 1 ? width - row.length + 1 : 1,
          },
          content: [paragraph(cell)],
        })),
      })),
    }
  }
  const tasks =
    block.type === "ul" &&
    (block.checked?.every((value) => value !== null) ?? false)
  return {
    type: tasks
      ? "taskList"
      : block.type === "ul"
        ? "bulletList"
        : "orderedList",
    content: block.items.map((item, index) => {
      const checked = block.checked?.[index]
      const isTask = checked !== undefined && checked !== null
      return {
        type: isTask ? "taskItem" : "listItem",
        ...(isTask ? { attrs: { checked } } : {}),
        content: [paragraph(item)],
      }
    }),
  }
}
function literal(source: string): JSONContent {
  return { type: "literalMarkdown", content: textNode(source) }
}

export function importRendererMarkdown(
  source: string,
  normalize: (node: JSONContent) => JSONContent,
): JSONContent[] {
  const blocks = parseBlocks(source)
  const chunks = sourceBlocks(source)
  if (blocks.length !== chunks.length) return [literal(source)]
  return blocks.map((block, index) => {
    const chunk = chunks[index]
    let candidate: JSONContent
    try {
      candidate = normalize(importBlock(block, chunk))
    } catch {
      return literal(chunk)
    }
    // PM cannot express every reader AST (mixed task groups, pathological
    // inline nesting). Preserve the entire source instead of losing a part.
    if (
      JSON.stringify(parseBlocks(serializeBlock(candidate))) !==
      JSON.stringify([block])
    )
      return literal(chunk)
    return candidate
  })
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/[\\*_`[\]]/g, "\\$&")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}
function escapeCellText(value: string, tableCell: boolean): string {
  return tableCell
    ? value.replace(/\\.|\|/g, (match) => (match === "|" ? "\\|" : match))
    : value
}
function codeSpan(value: string, tableCell: boolean): string {
  // In code, a backslash is content. splitRow removes one backslash before
  // every pipe, so add one for every content pipe, including after a slash.
  if (tableCell) value = value.replace(/\|/g, "\\|")
  const length =
    Math.max(
      0,
      ...Array.from(value.matchAll(/`+/g), (match) => match[0].length),
    ) + 1
  const fence = "`".repeat(length)
  const pad = /^`|`$|^ .* $/.test(value) ? " " : ""
  return `${fence}${pad}${value}${pad}${fence}`
}
function serializationMarks(node: JSONContent) {
  // Code is a leaf in the reader AST, even when PM ranks its mark before
  // italic. All other marks must wrap the code span, never sit inside it.
  return [
    ...(node.marks ?? []).filter((mark) => mark.type !== "code"),
    ...(node.marks ?? []).filter((mark) => mark.type === "code"),
  ]
}
function expectedInlines(nodes: JSONContent[], depth = 0): Inline[] {
  const result: Inline[] = []
  for (let index = 0; index < nodes.length; ) {
    const node = nodes[index],
      mark = serializationMarks(node)[depth]
    if (mark) {
      let end = index + 1
      while (
        end < nodes.length &&
        JSON.stringify(serializationMarks(nodes[end])[depth]) ===
          JSON.stringify(mark)
      )
        end++
      const group = nodes.slice(index, end)
      if (mark.type === "code")
        result.push({
          type: "code",
          text: group.map((child) => child.text ?? "").join(""),
        })
      else {
        const children = expectedInlines(group, depth + 1)
        if (mark.type === "link")
          result.push({ type: "link", href: mark.attrs?.href ?? "", children })
        else if (mark.type === "bold" || mark.type === "italic")
          result.push({
            type: mark.type === "bold" ? "strong" : "em",
            children,
          })
        else result.push(...children)
      }
      index = end
    } else {
      if (node.type === "mention")
        result.push({
          type: "mention",
          userId: node.attrs?.id ?? "",
          label: node.attrs?.label ?? "",
        })
      else if (node.text) {
        const last = result.at(-1)
        if (last?.type === "text") last.text += node.text
        else result.push({ type: "text", text: node.text })
      }
      index++
    }
  }
  return result
}
function readInlineSource(source: string, tableCell: boolean): Inline[] | null {
  if (tableCell) {
    const block = parseBlocks(`| h | v |\n| --- | --- |\n| ${source} | z |`)[0]
    return block?.type === "table" && block.rows[0]?.length === 2
      ? block.rows[0][0]
      : null
  }
  const blocks = parseBlocks("p " + source)
  const block = blocks[0]
  if (blocks.length !== 1 || block?.type !== "paragraph") return null
  const children = block.children
  if (children[0]?.type !== "text" || !children[0].text.startsWith("p "))
    return null
  children[0].text = children[0].text.slice(2)
  if (!children[0].text) children.shift()
  return children
}
function sameInlines(
  source: string,
  expected: Inline[],
  tableCell: boolean,
): boolean {
  return (
    JSON.stringify(readInlineSource(source, tableCell)) ===
    JSON.stringify(expected)
  )
}
function emphasisSource(
  group: JSONContent[],
  depth: number,
  inner: string,
  tableCell: boolean,
): string {
  const mark = serializationMarks(group[0])[depth]
  const delimiters = mark.type === "bold" ? ["**", "__"] : ["*", "_"]
  if (group.some((node) => node.marks?.some((mark) => mark.type === "code"))) {
    const expected = expectedInlines(group, depth)
    for (const delimiter of delimiters) {
      const source = delimiter + inner + delimiter
      if (sameInlines(source, expected, tableCell)) return source
    }
  }
  return delimiters[0] + inner + delimiters[0]
}

function serializeInlines(
  nodes: JSONContent[],
  depth = 0,
  tableCell = false,
): string {
  let result = ""
  for (let index = 0; index < nodes.length; ) {
    const node = nodes[index]
    const mark = serializationMarks(node)[depth]
    if (mark) {
      let end = index + 1
      while (
        end < nodes.length &&
        JSON.stringify(serializationMarks(nodes[end])[depth]) ===
          JSON.stringify(mark)
      )
        end++
      const group = nodes.slice(index, end)
      const inner =
        mark.type === "code"
          ? codeSpan(group.map((child) => child.text ?? "").join(""), tableCell)
          : serializeInlines(group, depth + 1, tableCell)
      result +=
        mark.type === "bold" || mark.type === "italic"
          ? emphasisSource(group, depth, inner, tableCell)
          : mark.type === "link"
            ? linkSource(mark.attrs?.href, inner, tableCell)
            : inner
      index = end
    } else {
      if (node.type === "mention") {
        const id = typeof node.attrs?.id === "string" ? node.attrs.id : ""
        const label =
          typeof node.attrs?.label === "string" ? node.attrs.label : ""
        result += escapeCellText(
          isMentionUserId(id)
            ? formatMention({ name: label, userId: id })
            : escapeText(`@${label}`),
          tableCell,
        )
      } else result += escapeCellText(escapeText(node.text ?? ""), tableCell)
      index++
    }
  }
  return result
}

// The reader ends a link destination at its first ")" and reads a link
// only when the destination is a safe http(s) URL and the label ends at
// its first "]" (escaped or not): a destination that survives neither rule
// would close the link and let the rest of the line re-scan, so an href
// could inject a mention or an emphasis the document does not show. Write
// the destination only when the reader re-reads it as one link — a safe
// destination (normalizeLinkHref also applies the https scheme the editor
// itself gives a scheme-less href) and a label without a "]" — and keep
// the label's text otherwise. ")" is the reader's destination terminator,
// so it is percent-encoded, as before: "%29" is the same URL.
//
// A label with a "]" (`array[0]`) cannot be read back as a link, but its URL
// stays visible as it did before: the destination is written with every
// Markdown syntax character percent-encoded, so the re-scanned text can
// show the URL but never form a mention, a link or an emphasis.
function linkSource(href: unknown, inner: string, tableCell: boolean): string {
  const destination = typeof href === "string" ? normalizeLinkHref(href) : null
  if (destination === null) return inner
  if (inner.includes("]"))
    return `[${inner}](${escapeCellText(inertDestination(destination), tableCell)})`
  return `[${inner}](${escapeCellText(
    destination.replaceAll(")", "%29"),
    tableCell,
  )})`
}

function inertDestination(destination: string): string {
  return destination.replace(
    /[[\]()*_`~<>!\\#|@\s]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  )
}

export function serializeBlock(node: JSONContent): string {
  const content = node.content ?? []
  if (node.type === "doc")
    return content
      .map(serializeBlock)
      .filter((value) => value !== "")
      .join("\n\n")
  if (node.type === "literalMarkdown")
    return content.map((child) => child.text ?? "").join("")
  if (node.type === "paragraph") {
    const inline = serializeInlines(content)
    const leadingCode =
      content[0]?.marks?.some((mark) => mark.type === "code") ?? false
    return leadingCode && inline.startsWith("```")
      ? ` ${inline}`
      : escapeBlockMarkers(inline, leadingCode)
  }
  if (node.type === "heading")
    return `${"#".repeat(node.attrs?.level ?? 1)} ${serializeInlines(content)}`
  if (node.type === "horizontalRule") return "---"
  if (node.type === "codeBlock") {
    const body = content.map((child) => child.text ?? "").join("")
    const size =
      Math.max(
        2,
        ...Array.from(body.matchAll(/`+/g), (match) => match[0].length),
      ) + 1
    const fence = "`".repeat(size)
    return `${fence}${node.attrs?.language ?? ""}\n${body}\n${fence}`
  }
  if (node.type === "blockquote")
    return content.map((child) => `> ${serializeBlock(child)}`).join("\n>\n")
  if (
    node.type === "bulletList" ||
    node.type === "orderedList" ||
    node.type === "taskList"
  )
    return content
      .map((item, index) => {
        const prefix =
          node.type === "orderedList"
            ? `${(node.attrs?.start ?? 1) + index}. `
            : "- "
        const task =
          item.type === "taskItem"
            ? `[${item.attrs?.checked ? "x" : " "}] `
            : ""
        return (
          prefix +
          task +
          (item.content ?? [])
            .map(serializeBlock)
            .join("\n\n")
            .replace(/\n/g, "\n  ")
        )
      })
      .join("\n")
  if (node.type === "table") {
    const rows = content.map((row) =>
      (row.content ?? []).map((cell) =>
        serializeInlines(cell.content?.[0]?.content ?? [], 0, true),
      ),
    )
    if (!rows.length) return ""
    return [rows[0], rows[0].map(() => "---"), ...rows.slice(1)]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n")
  }
  return content.map(serializeBlock).join("\n\n")
}

function invalidMarkedCode(
  transaction: Transaction,
): { from: number; to: number; content: JSONContent[] }[] {
  const doc = transaction.doc
  const seen = new Set<number>()
  const invalid: { from: number; to: number; content: JSONContent[] }[] = []
  for (const { newRange } of getChangedRanges(transaction))
    doc.nodesBetween(newRange.from, newRange.to, (node, pos, parent) => {
      if (node.type.name !== "paragraph" && node.type.name !== "heading") return
      if (seen.has(pos)) return false
      seen.add(pos)
      const content: JSONContent[] = node.toJSON().content ?? []
      if (
        !content.some(
          (child) =>
            child.marks?.some((mark) => mark.type === "code") &&
            (child.type !== "text" || (child.marks?.length ?? 0) > 1),
        )
      )
        return
      const tableCell =
        parent?.type.name === "tableCell" || parent?.type.name === "tableHeader"
      const expected = expectedInlines(content)
      // The reader trims ordinary paragraph/cell boundary whitespace, never code.
      if (expected[0]?.type === "text")
        expected[0].text = expected[0].text.trimStart()
      if (expected.at(-1)?.type === "text")
        (expected.at(-1) as { text: string }).text = (
          expected.at(-1) as { text: string }
        ).text.trimEnd()
      const normalized = expected.filter(
        (child) => child.type !== "text" || child.text !== "",
      )
      if (
        content.some(
          (child) =>
            child.type !== "text" &&
            child.marks?.some((mark) => mark.type === "code"),
        ) ||
        !sameInlines(
          serializeInlines(content, 0, tableCell),
          normalized,
          tableCell,
        )
      )
        invalid.push({ from: pos + 1, to: pos + node.nodeSize - 1, content })
    })
  return invalid
}
// Only the new heterogeneous lists need a representability boundary. Ordinary
// lists keep the historical editor behavior, including nested HTML and paragraphs.
function unrepresentableMixedLists(transaction: Transaction) {
  const lists: { list: Transaction["doc"]; pos: number }[] = []
  const mixedBefore = new Set<number>()
  const compositions = new Map<
    Transaction["doc"],
    { mixed: boolean; invalid: boolean; nestedTasks: boolean }
  >()
  const composition = (list: Transaction["doc"]) => {
    const cached = compositions.get(list)
    if (cached) return cached
    let ordinary = false,
      task = false,
      invalid = false,
      nestedTasks = false
    list.forEach((item) => {
      ordinary ||= item.type.name === "listItem"
      task ||= item.type.name === "taskItem"
      for (let i = 1; i < item.childCount; i++)
        nestedTasks ||= item.child(i).type.name === "taskList"
      invalid ||=
        item.childCount !== 1 ||
        item.firstChild?.type.name !== "paragraph" ||
        !item.firstChild.content.size
    })
    const result = {
      mixed: ordinary && task,
      invalid,
      nestedTasks: ordinary && nestedTasks,
    }
    compositions.set(list, result)
    return result
  }
  const isList = (node: Transaction["doc"]) =>
    ["bulletList", "orderedList", "taskList"].includes(node.type.name)
  transaction.before.descendants((list, pos) => {
    if (isList(list) && composition(list).mixed)
      mixedBefore.add(transaction.mapping.map(pos))
  })
  transaction.doc.descendants((list, pos) => {
    if (!isList(list)) return
    // Each parent is scanned once in each immutable snapshot, never per item.
    const { mixed, invalid, nestedTasks } = composition(list)
    if (!(mixed || mixedBefore.has(pos) || nestedTasks) || !invalid) return
    lists.push({ list, pos })
    return false
  })
  return lists
}

export function hasUnrepresentableMixedList(transaction: Transaction): boolean {
  return unrepresentableMixedLists(transaction).length > 0
}

function normalizeMixedLists(transaction: Transaction): void {
  const replacements: { from: number; to: number; content: JSONContent[] }[] =
    []
  for (const { list, pos } of unrepresentableMixedLists(transaction)) {
    // Split at extra blocks; keep all paragraph text and nested content. This
    // also keeps the base's homogeneous-list conversion boundaries intact.
    const blocks: JSONContent[] = []
    let group: JSONContent | undefined
    list.forEach((item, _offset, index) => {
      const children: JSONContent[] = item.toJSON().content ?? []
      const first = children.shift()
      if (first?.type === "paragraph" && first.content?.length) {
        if (!group) {
          group = {
            type: list.type.name,
            attrs: {
              ...list.attrs,
              ...(list.type.name === "orderedList"
                ? { start: (list.attrs.start ?? 1) + index }
                : {}),
            },
            content: [],
          }
          blocks.push(group)
        }
        group.content!.push({ ...item.toJSON(), content: [first] })
      } else if (first) {
        group = undefined
        blocks.push(first)
      }
      if (children.length) {
        group = undefined
        blocks.push(...children)
      }
    })
    const content = importRendererMarkdown(
      serializeBlock({ type: "doc", content: blocks }),
      (node) => {
        const value = transaction.doc.type.schema.nodeFromJSON(node)
        value.check()
        return value.toJSON()
      },
    )
    replacements.push({ from: pos, to: pos + list.nodeSize, content })
  }
  for (const replacement of replacements.reverse())
    transaction.replaceWith(
      replacement.from,
      replacement.to,
      replacement.content.map((node) =>
        transaction.doc.type.schema.nodeFromJSON(node),
      ),
    )
}
export function keepRepresentableEditing(
  transaction: Transaction,
  isChangeOrigin: ChangeOriginCheck = neverChangeOrigin,
): boolean {
  if (isChangeOrigin(transaction)) return true
  if (!transaction.docChanged) return true
  normalizeMixedLists(transaction)
  const invalid = invalidMarkedCode(transaction)
  if (!invalid.length) return true
  // Reject a formatting gesture; retain text/HTML edits by dropping only
  // incompatible extra marks from code. Never replay/apply the transaction.
  if (
    transaction.steps.every(
      (step) => step instanceof AddMarkStep || step instanceof RemoveMarkStep,
    )
  )
    return false
  for (const paragraph of invalid) {
    transaction.doc.nodesBetween(paragraph.from, paragraph.to, (node, pos) => {
      if (
        !node.isInline ||
        !node.marks.some((mark) => mark.type.name === "code")
      )
        return
      for (const mark of node.marks)
        if (mark.type.name !== "code" || !node.isText)
          transaction.removeMark(pos, pos + node.nodeSize, mark)
    })
  }
  return invalidMarkedCode(transaction).length === 0
}

export const RendererDocument = Node.create({
  name: "doc",
  topNode: true,
  content: "block+",
  renderMarkdown: (node) => serializeBlock(node),
})
export const LiteralMarkdown = Node.create({
  name: "literalMarkdown",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,
  parseHTML: () => [{ tag: 'pre[data-type="literal-markdown"]' }],
  renderHTML: () => ["pre", { "data-type": "literal-markdown" }, ["code", 0]],
  renderMarkdown: (node) => serializeBlock(node),
})
export const RendererImport = Extension.create({
  name: "rendererImport",
  addOptions() {
    return {
      normalize: (node: JSONContent) => node,
      isChangeOrigin: neverChangeOrigin,
    }
  },
  priority: 1,
  markdownTokenName: "cinzelRendererDocument",
  markdownTokenizer: {
    name: "cinzelRendererDocument",
    level: "block",
    start: () => 0,
    tokenize: (source) => ({ type: "cinzelRendererDocument", raw: source }),
  },
  parseMarkdown(token) {
    return importRendererMarkdown(token.raw ?? "", this.options.normalize)
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (transaction) =>
          keepRepresentableEditing(transaction, this.options.isChangeOrigin),
        props: {
          handlePaste: (_view, event) => {
            const text = event.clipboardData?.getData("text/plain")
            if (
              !text ||
              event.clipboardData?.getData("text/html") ||
              this.editor.state.selection.$from.parent.type.spec.code
            )
              return false
            return this.editor.commands.insertContent(text, {
              contentType: "markdown",
            })
          },
        },
      }),
    ]
  },
})
export const escapeBlockMarkers = (
  markdown: string,
  leadingCode = false,
): string => {
  if (markdown === "") return markdown
  // Fence: each backtick of the leading run is inline code syntax, so
  // every one needs its own escape (a single leading escape would let
  // the rest re-form an empty code span). A paragraph that opens with a
  // code mark starts with that span's own delimiter, not literal text.
  const fence = leadingCode ? null : /^`{3,}/.exec(markdown)
  if (fence) {
    return fence[0].replace(/`/g, "\\`") + markdown.slice(fence[0].length)
  }
  // Thematic break (whole line). The stock renderer already escapes `*`
  // and `_` runs, so only a dash break can reach here; escaping every
  // char keeps the rule uniform if that ever changes.
  const hr = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.exec(markdown)
  if (hr) {
    if (hr[1] === "-") {
      // The escape goes on the dash: a backslash before the indentation
      // would escape a space, which stays a visible backslash.
      const indent = markdown.length - markdown.trimStart().length
      return `${markdown.slice(0, indent)}\\${markdown.slice(indent)}`
    }
    return markdown.split(hr[1]).join(`\\${hr[1]}`)
  }
  const bullet = /^([ \t]*)([-*+])[ \t]+\S/.exec(markdown)
  if (bullet) {
    return `${bullet[1]}\\${bullet[2]}${markdown.slice(bullet[1].length + 1)}`
  }
  const ordered = /^([ \t]*\d{1,6})\.[ \t]+\S/.exec(markdown)
  if (ordered) {
    return `${ordered[1]}\\.${markdown.slice(ordered[1].length + 1)}`
  }
  if (/^#{1,3}[ \t]+\S/.test(markdown)) return `\\${markdown}`
  if (markdown.startsWith(">")) return `\\${markdown}`
  return markdown
}
