import type { AnyExtension, JSONContent } from "@tiptap/core"
import { Editor, Extension, getSchema, Node } from "@tiptap/core"
import {
  neverChangeOrigin,
  type ChangeOriginCheck,
} from "./change-origin"
import { Blockquote } from "@tiptap/extension-blockquote"
import { Link } from "@tiptap/extension-link"
import { TaskItem, TaskList } from "@tiptap/extension-list"
import { OrderedList } from "@tiptap/extension-ordered-list"
import { Paragraph } from "@tiptap/extension-paragraph"
import {
  Table,
  TableCell,
  TableHeader,
  TableRow,
} from "@tiptap/extension-table"
import { Markdown } from "@tiptap/markdown"
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model"
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list"
import {
  type EditorState,
  Plugin,
  PluginKey,
  type Transaction,
} from "@tiptap/pm/state"
import StarterKit from "@tiptap/starter-kit"
import { SuggestionPluginKey } from "@tiptap/suggestion"
import { isSafeHttpUrl, parseMarkdown } from "@/lib/markdown"
import { formatMention, isMentionUserId } from "@/lib/mentions"
import {
  escapeBlockMarkers,
  excludePastedAutolinks,
  hasUnrepresentableMixedList,
  LiteralMarkdown,
  pastedAutolinkRanges,
  pastedRangesIn,
  RendererDocument,
  RendererImport,
} from "./renderer-markdown"

/** The slash menu holds the suggestion plugin's default key. */
export const mentionMenuKey = new PluginKey("richEditorMentionMenu")

/**
 * The renderer only draws a link for http(s) hrefs (`isSafeHttpUrl` in
 * `@/lib/markdown`); anything else — `mailto:`, `javascript:`, a relative
 * path — is drawn as literal text. This is the editor-side half of the
 * same rule, applied on every entry point:
 *
 * - manual form and `setLink` (pasting a plain URL, programmatic set);
 * - paste of HTML/Markdown and the linkify autolink: both run through the
 *   Link extension's `isAllowedUri` (set on `SafeLink` below), so a
 *   disallowed href never gains a link mark in the first place;
 * - the Markdown import path (`parseMarkdown`), which the stock Link
 *   handler does not validate at all — `SafeLink` rewrites it.
 *
 * A scheme-less value is allowed because linkify prefixes the `http`
 * default protocol before the href is stored; a leading `/` is a relative
 * reference and is refused (the linkify autolink path cannot produce one).
 */
export function isAllowedEditorHref(value: string): boolean {
  const href = value.trim()
  if (href === "") return true
  if (href.startsWith("/")) return false
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return isSafeHttpUrl(href)
  return isSafeHttpUrl(`http://${href}`)
}

/**
 * Link with the editor's href policy on the one entry point the stock
 * extension does not check: the Markdown import. `isAllowedUri` (configured
 * on `richEditorContentExtensions`) already gates paste/autolink/`setLink`/
 * rendering. A non-http href becomes the raw `[label](href)` text —
 * exactly what the read view shows for it.
 */
const SafeLink = Link.extend({
  parseMarkdown: (token, helpers) => {
    const href = typeof token.href === "string" ? token.href : ""
    // `[@Name](mention:<id>)` is a mention node when the read view's parser
    // reads it as one (same id rule, same unescaped label); otherwise it is
    // the raw text, like every other non-http link.
    if (href.startsWith("mention:")) {
      const mention = mentionFromSource(token.raw ?? "")
      return mention ?? { type: "text", text: token.raw ?? "" }
    }
    if (!isSafeHttpUrl(href)) return { type: "text", text: token.raw ?? "" }
    return helpers.applyMark("link", helpers.parseInline(token.tokens ?? []), {
      href,
      title: token.title ?? null,
    })
  },
})

/**
 * The mention node for a whole `[@Name](mention:<id>)` source, read by the
 * renderer's own parser so the editor and the read view agree on what is a
 * mention; null for anything else.
 */
function mentionFromSource(raw: string): JSONContent | null {
  const [block, ...rest] = parseMarkdown(raw)
  if (rest.length > 0 || block?.type !== "paragraph") return null
  const [inline, ...more] = block.children
  if (more.length > 0 || inline?.type !== "mention") return null
  return { attrs: { id: inline.userId, label: inline.label }, type: "mention" }
}

/**
 * An `@` mention of a workspace member (`@/lib/mentions`): an atomic inline
 * node holding the user id and the name it was inserted with, drawn as the
 * same chip as the read view (with the member's current name when
 * `nameFor` knows it) and serialized as `[@Name](mention:<id>)`.
 */
const MentionNode = Node.create({
  addOptions() {
    return {
      nameFor: (_userId: string): string | undefined => undefined,
    }
  },
  addAttributes() {
    // Read back from the chip's HTML (copy and paste between editors): the
    // id from `data-user-id`, the stored name from `data-label`, else the
    // chip's text without its `@`.
    return {
      id: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-user-id"),
        renderHTML: () => ({}),
      },
      label: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-label") ??
          (element.textContent ?? "").replace(/^@/, ""),
        renderHTML: () => ({}),
      },
    }
  },
  atom: true,
  group: "inline",
  inline: true,
  name: "mention",
  parseHTML() {
    // A chip whose id is not a mention id is not a mention: the span's
    // text (`@Name`) is then pasted as plain text, never dropped.
    return [
      {
        getAttrs: (element) =>
          isMentionUserId(element.getAttribute("data-user-id") ?? "")
            ? null
            : false,
        tag: 'span[data-slot="mention"]',
      },
    ]
  },
  renderHTML({ node }) {
    return [
      "span",
      {
        class: MENTION_CHIP_CLASS,
        "data-label": node.attrs.label,
        "data-slot": "mention",
        "data-user-id": node.attrs.id,
      },
      `@${this.options.nameFor(node.attrs.id) ?? node.attrs.label}`,
    ]
  },
  renderMarkdown: (node) => {
    const id = typeof node.attrs?.id === "string" ? node.attrs.id : ""
    const label = typeof node.attrs?.label === "string" ? node.attrs.label : ""
    // A node without a valid id (a hostile paste) keeps only its text.
    if (!isMentionUserId(id)) {
      return label ? `@${label.replace(/[\\[\]]/g, "\\$&")}` : ""
    }
    return formatMention({ name: label, userId: id })
  },
  renderText: ({ node }) => `@${node.attrs.label}`,
  selectable: false,
})

/** Same chip as the read view (`MentionChip` in `markdown.tsx`). */
const MENTION_CHIP_CLASS =
  "rounded-sm bg-primary/10 px-1 font-medium text-primary"

/**
 * Escapes the leading marker of a paragraph that the read view would
 * otherwise re-parse into another block, so a paragraph that *reads* like
 * a block (a hostile paste of `# h`, `- item`, `1. item`, `> q`, `---`)
 * serializes back to the exact text the renderer drew. The stock
 * paragraph renderer already escapes leading emphasis (`*`, `_`) and
 * backticks and HTML-escapes `>`, so the cases it leaves raw — ATX
 * headings, bullets and `+`, ordered items, `---` breaks — are guarded
 * here. Matching the renderer's own block rules (`@/lib/markdown`):
 * fence `^``` `, break `^ {0,3}([-*_])([ \t]*m){2,}[ \t]*$`, list
 * `^[ \t]*[-*+][ \t]+` and `^[ \t]*\d{1,6}\.[ \t]+`, heading
 * `^#{1,3}[ \t]+\S`, quote `^>`. A backslash escape consumes exactly
 * the following punctuation mark in the renderer's inline parse (the
 * digit in an ordered item is not escapable there, so the `.`/`)` is
 * escaped instead), leaving the visible text unchanged.
 */

/**
 * Paragraph with the leading-marker escape above applied to the stock
 * serialization. The stock renderer (read off the extension's `config`,
 * not through `this.parent`, which is not wired in the DOM-free
 * `MarkdownManager` path) handles the empty-paragraph placeholder
 * through the serializer context, so the override only post-processes
 * the rendered line. The stock implementation is an arrow function that
 * uses only its arguments, so the unbound call is safe.
 */
const stockParagraphRenderMarkdown = (
  Paragraph.config as {
    renderMarkdown?: (
      node: JSONContent,
      helpers: unknown,
      ctx: unknown,
    ) => string
  }
).renderMarkdown

const SafeParagraph = Paragraph.extend({
  renderMarkdown: (node, helpers, ctx) =>
    escapeBlockMarkers(
      stockParagraphRenderMarkdown?.(node, helpers, ctx) ?? "",
      node.content?.[0]?.marks?.some((mark) => mark.type === "code") ?? false,
    ),
})

/**
 * The renderer treats a bare `>` line as the end of a quote group and
 * folds consecutive source lines into a single paragraph. `raw` is the
 * full quoted source (marking lines included); this returns the groups of
 * source lines (leading `>` removed) one paragraph should cover.
 */
const quoteSourceLine = /^>[ \t]?/
function quoteSourceGroups(raw: string): string[][] {
  const groups: string[][] = []
  let current: string[] = []
  for (const line of raw.split("\n")) {
    const body = line.replace(quoteSourceLine, "")
    if (body.trim() === "") {
      if (current.length > 0) groups.push(current)
      current = []
    } else {
      current.push(body)
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/**
 * The renderer draws quotes with inline paragraphs only: a bare `>` line
 * splits two paragraphs, and any other block inside the quote (heading,
 * list, code) is literal text — `> # h` + `> x` reads as the one paragraph
 * `# h x`. The stock blockquote accepts nested blocks and the stock
 * Markdown import keeps them, so the editor would show a `# Heading`
 * where the read view shows text. The schema is restricted to paragraphs
 * and the import flattens nested blocks into the same paragraphs the
 * renderer folds.
 */
const SafeBlockquote = Blockquote.extend({
  content: "paragraph+",
  parseMarkdown: (token, helpers) => {
    const lines = quoteSourceGroups(token.raw ?? "")
    const tokenizer = helpers.tokenizeInline
    const content = lines.map((group) =>
      helpers.createNode(
        "paragraph",
        undefined,
        helpers.parseInline(tokenizer ? tokenizer(group.join(" ")) : []),
      ),
    )
    return helpers.createNode("blockquote", undefined, content)
  },
})

/**
 * A piece of flattened block text: a string, or a mention node kept whole
 * so the sanitizer never turns a mention into nothing (its `@Name` lives in
 * attributes, outside `textContent`).
 */
type TextPiece = string | ProseMirrorNode

/** `node`'s text in document order, with its mention nodes kept. */
function inlinePieces(node: ProseMirrorNode): TextPiece[] {
  const out: TextPiece[] = []
  node.descendants((child) => {
    if (child.isText) out.push(child.text ?? "")
    else if (child.type.name === "mention") out.push(child)
    return true
  })
  return out
}

/** Splits pieces into lines at the `\n`s of their strings. */
function splitLines(pieces: TextPiece[]): TextPiece[][] {
  const lines: TextPiece[][] = [[]]
  for (const piece of pieces) {
    if (typeof piece !== "string") {
      lines[lines.length - 1]?.push(piece)
      continue
    }
    const [first = "", ...rest] = piece.split("\n")
    lines[lines.length - 1]?.push(first)
    for (const line of rest) lines.push([line])
  }
  return lines
}

/**
 * A block the renderer would draw as literal text inside a cell/quote,
 * back to its source-like lines (`# h`, `- item`, `1. item`, the code
 * block's lines, `---`) so the sanitizer loses no visible text; mentions
 * stay mention nodes.
 */
function blockToTextLines(node: ProseMirrorNode): TextPiece[][] {
  const name = node.type.name
  if (name === "heading") {
    const level = typeof node.attrs.level === "number" ? node.attrs.level : 1
    return [[`${"#".repeat(level)} `, ...inlinePieces(node)]]
  }
  if (name === "bulletList" || name === "taskList") {
    return childrenOf(node).map((item) => {
      const prefix =
        name === "taskList" ? (item.attrs?.checked ? "- [x] " : "- [ ] ") : "- "
      return [prefix, ...inlinePieces(item)]
    })
  }
  if (name === "orderedList") {
    let index = 0
    return childrenOf(node).map((item) => [
      `${++index}. `,
      ...inlinePieces(item),
    ])
  }
  if (name === "horizontalRule") return [["---"]]
  const pieces = inlinePieces(node)
  return pieces.some((piece) => piece !== "") ? splitLines(pieces) : []
}

/**
 * The lines of `blockToTextLines` joined by spaces as inline nodes (plain
 * text plus the kept mentions); empty when the block yields no text.
 */
function blockToInlines(
  schema: EditorState["schema"],
  node: ProseMirrorNode,
): ProseMirrorNode[] {
  const out: ProseMirrorNode[] = []
  let text = ""
  const flush = () => {
    if (text !== "") out.push(schema.text(text))
    text = ""
  }
  blockToTextLines(node).forEach((line, index) => {
    if (index > 0) text += " "
    for (const piece of line) {
      if (typeof piece === "string") {
        text += piece
      } else {
        flush()
        out.push(piece)
      }
    }
  })
  flush()
  return out
}

/** A ProseMirror `Fragment` is not iterable (and has no `length`), so
 * collect the children through `forEach` where a list is needed. */
function childrenOf(node: ProseMirrorNode): ProseMirrorNode[] {
  const out: ProseMirrorNode[] = []
  node.content.forEach((child) => out.push(child))
  return out
}

const isTableCellNode = (node: ProseMirrorNode) =>
  node.type.name === "tableCell" || node.type.name === "tableHeader"

const isSingleParagraphNode = (node: ProseMirrorNode) =>
  node.content.childCount === 1 &&
  node.content.firstChild?.type.name === "paragraph"

const violatesQuoteContract = (node: ProseMirrorNode) =>
  childrenOf(node).some((child) => child.type.name !== "paragraph")

/**
 * The editor's cell/quote contract: a table cell holds exactly one
 * paragraph, a quote holds only paragraphs. ProseMirror does not
 * re-validate content after a step is applied, so violations can exist
 * inside a doc — this lists them (cell ranges are the whole cell node,
 * quote ranges the whole quote).
 */
export function findContractViolations(doc: ProseMirrorNode): {
  from: number
  to: number
}[] {
  const out: { from: number; to: number }[] = []
  doc.nodesBetween(0, doc.content.size, (node, pos) => {
    if (isTableCellNode(node) && !isSingleParagraphNode(node)) {
      out.push({ from: pos, to: pos + node.nodeSize })
      return false
    }
    if (node.type.name === "blockquote" && violatesQuoteContract(node)) {
      out.push({ from: pos, to: pos + node.nodeSize })
      return false
    }
    return true
  })
  return out
}

/**
 * The cell/quote contract, as a normalizing transaction. Given the state
 * *after* a batch was applied (the `appendTransaction` hook's
 * `newState`), replaces each offending node with the contracted shape
 * (visible text is preserved through `blockToTextLines`), or returns
 * `null` when the doc already complies. This is the safety net for docs
 * that arrive violating the contract (lenient imports, programmatic
 * content); the interactive path is rejected up front by the plugin's
 * `filterTransaction`. The state is walked, never `apply`ed —
 * re-applying a transaction would re-enter the plugin pipeline and loop
 * (the doc is still in violation until the fix lands).
 */
export function sanitizeRichEditorDoc(state: EditorState): Transaction | null {
  const schema = state.schema
  const targets: { from: number; to: number; node: ProseMirrorNode }[] = []

  state.doc.nodesBetween(0, state.doc.content.size, (node, pos) => {
    if (isTableCellNode(node)) {
      if (isSingleParagraphNode(node)) return true
      const chunks: ProseMirrorNode[] = []
      node.content.forEach((child) => {
        if (child.type.name === "paragraph") {
          if (chunks.length > 0) chunks.push(schema.text(" "))
          child.content.forEach((inline) => chunks.push(inline))
        } else {
          // A block that yields no text (an empty code block) contributes
          // nothing: `schema.text("")` throws `RangeError`, and a stray
          // separator would turn the cell's text into a leading space.
          const inlines = blockToInlines(schema, child)
          if (inlines.length === 0) return
          if (chunks.length > 0) chunks.push(schema.text(" "))
          chunks.push(...inlines)
        }
      })
      // The flattened inlines go into one paragraph — the cell's content
      // spec is block+, so bare text nodes under the cell would be an
      // invalid doc the serializer would mangle.
      const paragraph = schema.nodes.paragraph.create(
        null,
        Fragment.from(chunks),
      )
      targets.push({
        from: pos,
        to: pos + node.nodeSize,
        node: schema.nodes[node.type.name].create(
          node.attrs,
          Fragment.from(paragraph),
        ),
      })
      return false
    }
    if (node.type.name === "blockquote" && violatesQuoteContract(node)) {
      const paragraphs = childrenOf(node).map((child) => {
        if (child.type.name === "paragraph") return child
        // Same empty-text guard as the cell branch above: an empty code
        // block becomes a valid empty paragraph instead of throwing.
        const inlines = blockToInlines(schema, child)
        return inlines.length === 0
          ? schema.nodes.paragraph.create(null)
          : schema.nodes.paragraph.create(null, Fragment.from(inlines))
      })
      targets.push({
        from: pos,
        to: pos + node.nodeSize,
        node: schema.nodes.blockquote.create(null, Fragment.from(paragraphs)),
      })
      return false
    }
    return true
  })

  if (targets.length === 0) return null
  let result = state.tr
  for (const target of targets.sort((a, b) => b.from - a.from)) {
    result = result.replaceRangeWith(target.from, target.to, target.node)
  }
  return result
}

/**
 * Keeps the cell/quote contract above on every transaction:
 *
 * - an `Enter` keybinding (in `KeyBindings`) is a no-op inside a table
 *   cell — the split never happens, so the caret never jumps and nothing
 *   is lost (a second cell line would serialize to a `<br>` the renderer
 *   draws as literal text);
 * - `appendTransaction` is the safety net for violations that still get
 *   in (a pasted block structure into a cell/quote, a lenient import,
 *   programmatic content): it normalizes the doc on the next batch, on
 *   top of the applied `newState`. The state is walked, never `apply`ed —
 *   re-applying a transaction would re-enter the plugin pipeline and loop.
 *
 * Note: `filterTransaction` (the PM plugin hook) was tried and dropped —
 *   re-applying `tr.steps` to `state.doc` by hand rejects stale
 *   transactions (suggestion retries) and even valid typing steps, so the
 *   contract is enforced at the input (keybinding) and normalization
 *   (appendTransaction) ends instead of by rejecting batches.
 */
const RichEditorSanitize = Extension.create({
  name: "richEditorSanitize",
  addOptions() {
    return { isChangeOrigin: neverChangeOrigin }
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction: (transactions, _oldState, newState) =>
          transactions.some(this.options.isChangeOrigin)
            ? null
            : (sanitizeRichEditorDoc(newState) ?? null),
      }),
    ]
  },
})

/**
 * The content extensions that define the editable subset. Shared with the
 * `MarkdownManager` tests so the round trip is verified against the exact
 * same extension configuration the editor mounts.
 */
// Preview exactly the list command behind Tab without dispatching it. A
// rejected shortcut consumes only that key; independent transactions are normal.
const RepresentableListKeys = Extension.create({
  name: "representableListKeys",
  priority: 1000,
  addKeyboardShortcuts() {
    const refuses = (lift: boolean) => {
      const { state } = this.editor
      // Suggestions own their keyboard interaction before list structure.
      if (
        mentionMenuKey.getState(state)?.active ||
        SuggestionPluginKey.getState(state)?.active
      )
        return false
      const { $from } = state.selection
      let item: ProseMirrorNode | undefined
      for (let depth = $from.depth; depth > 0; depth--) {
        const node = $from.node(depth)
        if (["tableCell", "tableHeader", "codeBlock"].includes(node.type.name))
          return false
        if (node.type.name === "listItem" || node.type.name === "taskItem") {
          item = node
          break
        }
      }
      if (!item) return false
      const command = lift ? liftListItem : sinkListItem
      // TaskItem has nested:false, so its Tab binding is absent. Shift-Tab
      // tries TaskItem first, then the StarterKit ListItem fallback.
      for (const name of lift ? ["taskItem", "listItem"] : ["listItem"]) {
        let captured: Transaction | undefined
        const handled = command(state.schema.nodes[name])(
          state,
          (transaction) => {
            captured = transaction
          },
        )
        if (handled)
          return captured ? hasUnrepresentableMixedList(captured) : false
      }
      return false
    }
    return { Tab: () => refuses(false), "Shift-Tab": () => refuses(true) }
  },
})

let importSchema: ReturnType<typeof getSchema> | undefined
function normalizeImportedNode(node: JSONContent): JSONContent {
  importSchema ??= getSchema(richEditorContentExtensions())
  const value = importSchema.nodeFromJSON(node)
  value.check()
  return value.toJSON()
}

// The paste path's span and start values. ProseMirror never validates them:
// the stock parsers hand "0" and strings for colspan/rowspan and -1 / NaN
// for start, and the collaborative hub refuses those values by closing the
// user's whole socket. A value is read the way the stock parser reads it
// (parseInt, so " 5 " and "+5" stay 5) and falls back to the default (1)
// only when it lands outside what the hub admits: spans 1..1000 and start
// 0..999_999_999.
const COLLAB_SPAN_MAX = 1_000
const COLLAB_LIST_START_MAX = 999_999_999
function pastedInteger(raw: string | null, min: number, max: number) {
  const value = raw === null ? Number.NaN : Number.parseInt(raw, 10)
  return Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : 1
}
function collabSpanFrom(element: HTMLElement, name: string): number {
  return pastedInteger(element.getAttribute(name), 1, COLLAB_SPAN_MAX)
}
function collabStartFrom(element: HTMLElement): number {
  return pastedInteger(element.getAttribute("start"), 0, COLLAB_LIST_START_MAX)
}

export function richEditorContentExtensions(
  options: {
    mentionName?: (userId: string) => string | undefined
    isChangeOrigin?: ChangeOriginCheck
  } = {},
): AnyExtension[] {
  // The normal editor never sees sync-origin transactions; the collaborative
  // editor receives the real predicate through the dynamic `tiptap-collab`
  // module (DJA-515 S2b, P2-2).
  const { isChangeOrigin = neverChangeOrigin, mentionName } = options
  return [
    StarterKit.extend({
      addExtensions() {
        return (this.parent?.() ?? []).map((extension) => {
          // The renderer permits formatted code in list items. Reuse the
          // existing marks instead of forcing those lists into literal.
          if (extension.type === "mark" && extension.name === "code")
            return extension.extend({ excludes: "" })
          if (extension.type === "node" && extension.name === "bulletList")
            return extension.extend({ content: "(listItem | taskItem)+" })
          if (
            extension.type === "extension" &&
            extension.name === "trailingNode"
          )
            return extension.extend({
              addProseMirrorPlugins() {
                return (this.parent?.() ?? []).map((plugin) => {
                  const append = plugin.spec.appendTransaction
                  if (!append) return plugin
                  return new Plugin({
                    ...plugin.spec,
                    appendTransaction(transactions, oldState, newState) {
                      if (transactions.some(isChangeOrigin)) return null
                      return append.call(this, transactions, oldState, newState)
                    },
                  })
                })
              },
            })
          return extension
        })
      },
    }).configure({
      document: false,
      heading: { levels: [1, 2, 3] },
      // The stock Link and Blockquote are replaced by SafeLink/SafeBlockquote
      // below so their Markdown import path honors the editor's subset;
      // every other entry point is gated by the options on those extensions.
      blockquote: false,
      link: false,
      // The stock Paragraph is replaced by SafeParagraph below, which
      // escapes literal block markers a hostile paste can leave at the
      // start of a paragraph.
      paragraph: false,
      hardBreak: false,
      strike: false,
      underline: false,
      // The stock orderedList is replaced by the OrderedList extension in
      // the list below, whose paste parser normalizes `start` to a value
      // the hub's table admits (the stock hands it -1 and NaN).
      orderedList: false,
    }),
    SafeLink.extend({
      addProseMirrorPlugins() {
        return (this.parent?.() ?? []).map((plugin) => {
          const append = plugin.spec.appendTransaction
          if (!append) return plugin
          // Link's autolink append hook is independent of paste rules.
          // Keep typed autolinks, but never reinterpret structured paste.
          return new Plugin({
            ...plugin.spec,
            state: pastedAutolinkRanges,
            appendTransaction(transactions, oldState, newState) {
              if (transactions.some(isChangeOrigin)) return null
              // Keep the full batch for the parent's position mapping;
              // discard only link effects inside final pasted ranges.
              return excludePastedAutolinks(
                append.call(this, transactions, oldState, newState),
                newState,
                this.getState(newState) ?? pastedRangesIn(transactions),
              )
            },
          })
        })
      },
    }).configure({
      HTMLAttributes: {
        rel: "noopener noreferrer",
        target: "_blank",
      },
      openOnClick: false,
      // Paste/autolink/setLink/render: the same http(s)-only rule as the
      // renderer's `isSafeHttpUrl` (scheme-less values get linkify's
      // `http` default before storage).
      isAllowedUri: (url) => isAllowedEditorHref(url ?? ""),
      // The selection-paste handler calls shouldAutoLink, not isAllowedUri.
      shouldAutoLink: (url) =>
        isAllowedEditorHref(url) && Link.options.shouldAutoLink(url),
    }),
    SafeBlockquote,
    SafeParagraph,
    MentionNode.configure({
      nameFor: options.mentionName ?? (() => undefined),
    }),
    RepresentableListKeys,
    RendererDocument,
    RendererImport.configure({
      normalize: normalizeImportedNode,
      isChangeOrigin,
    }),
    LiteralMarkdown,
    Markdown.extend({
      addCommands() {
        const parent = this.parent?.()
        return {
          ...parent,
          setContent: (value, options) => (props) => {
            if (options?.contentType === "markdown")
              props.tr.setMeta("preventAutolink", true)
            return parent?.setContent?.(value, options)(props) ?? false
          },
          insertContentAt: (position, value, options) => (props) => {
            if (options?.contentType === "markdown")
              props.tr.setMeta("preventAutolink", true)
            return (
              parent?.insertContentAt?.(position, value, options)(props) ??
              false
            )
          },
        }
      },
    }),
    // TaskItem ships a custom node view that never adds `data-type` to the
    // `li`, so the editor's live DOM and the static `renderHTML` output only
    // share the static `HTMLAttributes` below: a class is the one stable
    // hook for the task-list CSS (see `src/styles.css`) in both mounts.
    TaskItem.configure({
      HTMLAttributes: { class: "rich-editor-task-item" },
      nested: false,
    }),
    TaskList.configure({
      HTMLAttributes: { class: "rich-editor-task-list" },
    }),
    // Tables round-trip: the extension ships the Markdown tokens, so
    // `getMarkdown()` writes back the pipe-table shape the renderer
    // parses. Cells keep the one-paragraph contract enforced by the
    // sanitize plugin (a second line would serialize to a `<br>` the
    // renderer draws as literal text).
    Table.configure({
      HTMLAttributes: { class: "w-full border-collapse" },
    }),
    TableRow,
    OrderedList.extend({
      // Same content as the StarterKit map widens the stock lists to, so a
      // bullet and an ordered list share the item set.
      content: "(listItem | taskItem)+",
      addAttributes() {
        return {
          ...(this.parent?.() ?? {}),
          start: {
            default: 1,
            parseHTML: (element: HTMLElement) => collabStartFrom(element),
          },
        }
      },
    }),
    TableCell.extend({
      addAttributes() {
        return {
          ...(this.parent?.() ?? {}),
          colspan: {
            default: 1,
            parseHTML: (element: HTMLElement) => collabSpanFrom(element, "colspan"),
          },
          rowspan: {
            default: 1,
            parseHTML: (element: HTMLElement) => collabSpanFrom(element, "rowspan"),
          },
        }
      },
    }).configure({
      HTMLAttributes: { class: "border-border border-b px-2 py-1" },
    }),
    TableHeader.extend({
      addAttributes() {
        return {
          ...(this.parent?.() ?? {}),
          colspan: {
            default: 1,
            parseHTML: (element: HTMLElement) => collabSpanFrom(element, "colspan"),
          },
          rowspan: {
            default: 1,
            parseHTML: (element: HTMLElement) => collabSpanFrom(element, "rowspan"),
          },
        }
      },
    }).configure({
      HTMLAttributes: { class: "border-border border-b px-2 py-1 font-medium" },
    }),
    RichEditorSanitize.configure({ isChangeOrigin }),
  ]
}
