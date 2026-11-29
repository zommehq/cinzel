/**
 * Tiptap bundle for the rich editor. This module is loaded through a
 * dynamic `import()` only after hydration (see `rich-editor.tsx`), so the
 * ~130 KB gzip of Tiptap stays out of the eager client graph and out of SSR:
 * `@tiptap/core` is import-guarded, but the editor itself needs `document`.
 *
 * Schema parity with the renderer (`src/lib/markdown.ts` +
 * `src/components/ui/markdown.tsx`): the editor can only produce headings
 * 1–3, paragraphs, bullet/ordered lists (including GFM task items), quotes,
 * code blocks, horizontal rules, text with strong/italic/inline code and
 * `http(s)` links — exactly the blocks and inlines the renderer draws.
 * Everything outside that subset is disabled in the editor so what you type
 * is what the read view shows after save:
 *
 * - `underline` is off: it serializes as the non-standard `++x++`, which the
 *   renderer does not parse;
 * - `strike` is off: the renderer has no `~~` support;
 * - `hardBreak` is off: the renderer joins paragraph lines with a space, so
 *   a hard break would not survive a round trip;
 * - Markdown import uses the reader AST for initial content, setContent
 *   and plain-text paste. Unsupported blocks remain editable literal source;
 * - regular tables keep code whitespace; irregular rows remain literal.
 *   Cells keep the
 *   one-paragraph contract: Enter inside a cell is a no-op (keybinding —
 *   a second line would serialize to a `<br>` the renderer draws as
 *   literal text), and pre-existing violations are normalized by the
 *   sanitize plugin;
 * - links are `http(s)` on every entry point (manual form, paste,
 *   autolink, Markdown import) — the same `isSafeHttpUrl` subset the
 *   renderer draws; `mailto:` and friends stay plain text in both views;
 * - quotes hold paragraphs only: the renderer draws anything else as
 *   literal text, and the Markdown import flattens nested blocks into the
 *   same paragraphs the renderer folds;
 * - slash commands open only outside code blocks, table cells and quotes
 *   (block structures there would break the inline-only contract above);
 * - bubble tools: bold/italic/`code`/link; heading toggles are disabled
 *   while the selection sits inside a table cell or a quote.
 */

import { Editor, Extension, type Extensions, type Range } from "@tiptap/core"
import { BubbleMenu } from "@tiptap/extension-bubble-menu"
import { Placeholder } from "@tiptap/extensions"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import {
  Suggestion,
  type SuggestionKeyDownProps,
  type SuggestionProps,
} from "@tiptap/suggestion"
import { badgeVariants } from "@/components/ui/badge"
import type { MentionMember } from "@/components/ui/markdown"
import { createTranslate } from "@/lib/i18n/dictionary"
import { fallbackLocale, isLocale } from "@/lib/i18n/locales"
import rawHeading1 from "~icons/tabler/h-1?raw"
import rawHeading2 from "~icons/tabler/h-2?raw"
import rawHeading3 from "~icons/tabler/h-3?raw"
import rawList from "~icons/tabler/list?raw"
import rawListOrdered from "~icons/tabler/list-numbers?raw"
import rawQuote from "~icons/tabler/quote?raw"
import rawRobot from "~icons/tabler/robot?raw"
import rawSquareCode from "~icons/tabler/source-code?raw"
import rawSquareCheckBig from "~icons/tabler/square-check?raw"
import {
  mentionMenuKey,
  richEditorContentExtensions,
} from "./content-extensions"
import type { HocuspocusProvider } from "@hocuspocus/provider"
import type * as Y from "yjs"
import type { ChangeOriginCheck } from "./change-origin"
export {
  findContractViolations,
  isAllowedEditorHref,
  richEditorContentExtensions,
  sanitizeRichEditorDoc,
} from "./content-extensions"

export type SlashItemKey =
  | "bulletList"
  | "codeBlock"
  | "heading1"
  | "heading2"
  | "heading3"
  | "orderedList"
  | "quote"
  | "taskList"

export interface SlashItem {
  icon: string
  key: SlashItemKey
  label: string
}

/** Order of the slash menu; icons are the `icons.tsx` sprite ids. */
export const SLASH_ITEMS: { icon: string; key: SlashItemKey }[] = [
  { icon: "heading-1", key: "heading1" },
  { icon: "heading-2", key: "heading2" },
  { icon: "heading-3", key: "heading3" },
  { icon: "list", key: "bulletList" },
  { icon: "list-ordered", key: "orderedList" },
  { icon: "check-square", key: "taskList" },
  { icon: "code-square", key: "codeBlock" },
  { icon: "quote", key: "quote" },
]

/** Accents are folded and case is dropped so "titulo" matches "Título". */
function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
}

/**
 * Filters the slash items by an accent-folded, case-insensitive match on the
 * (locale-provided) label: "titulo" matches "Título".
 */
export function filterSlashItems(
  query: string,
  labels: Record<SlashItemKey, string>,
): SlashItem[] {
  const needle = fold(query.trim())
  return SLASH_ITEMS.filter(
    (item) => needle === "" || fold(labels[item.key]).includes(needle),
  ).map((item) => ({ icon: item.icon, key: item.key, label: labels[item.key] }))
}

export function runSlashItem(editor: Editor, range: Range, key: SlashItemKey) {
  const chain = editor.chain().focus().deleteRange(range)
  switch (key) {
    case "heading1":
      chain.toggleNode("heading", "paragraph", { level: 1 })
      break
    case "heading2":
      chain.toggleNode("heading", "paragraph", { level: 2 })
      break
    case "heading3":
      chain.toggleNode("heading", "paragraph", { level: 3 })
      break
    case "bulletList":
      chain.toggleBulletList()
      break
    case "orderedList":
      chain.toggleOrderedList()
      break
    case "taskList":
      chain.toggleTaskList()
      break
    case "codeBlock":
      chain.toggleCodeBlock()
      break
    case "quote":
      chain.toggleBlockquote()
      break
  }
  chain.run()
}

// Raw Lucide SVG markup per slash item, inlined at build time by
// unplugin-icons (`?raw`): the menu is built imperatively, outside React.
const SLASH_ICON_SVG: Record<string, string> = {
  "heading-1": rawHeading1,
  "heading-2": rawHeading2,
  "heading-3": rawHeading3,
  list: rawList,
  "list-ordered": rawListOrdered,
  "check-square": rawSquareCheckBig,
  "code-square": rawSquareCode,
  quote: rawQuote,
}

type SlashRendererProps = SuggestionProps<SlashItem, SlashItem>

/**
 * Vanilla renderer for the `/` slash menu. Tiptap v3 hands the plugin
 * lifecycle callbacks (`onStart`/`onUpdate`/`onExit`/`onKeyDown`) outside
 * any Solid scope, so the popup is built imperatively; `props.mount` appends
 * it to the configured container and takes over the floating-ui positioning
 * (scroll/resize tracking included), and `props.command(item)` runs the
 * extension's `command` option, which deletes the trigger range and applies
 * the block. Labels arrive pre-translated through the extension options,
 * and icons are raw Lucide SVG strings inlined at build time.
 */
function createSlashRenderer(slashLabel: string) {
  let popup: HTMLDivElement | null = null
  let props: SlashRendererProps | null = null
  let unmount: (() => void) | null = null
  let items: SlashItem[] = []
  let selected = 0

  function commit(index: number) {
    const item = items[index]
    if (!item || !props) return
    props.command(item)
  }

  function appendIcon(button: HTMLButtonElement, icon: string) {
    const markup = SLASH_ICON_SVG[icon]
    if (!markup) return
    const template = document.createElement("template")
    template.innerHTML = markup
    const svg = template.content.firstElementChild
    if (!(svg instanceof SVGElement)) return
    // CSS sizes the icon through its slot; drop the intrinsic 1.2em size.
    svg.removeAttribute("width")
    svg.removeAttribute("height")
    svg.setAttribute("aria-hidden", "true")
    svg.dataset.slot = "rich-editor-slash-icon"
    button.appendChild(svg)
  }

  function render() {
    if (!popup) return
    popup.replaceChildren()
    items.forEach((item, index) => {
      const button = document.createElement("button")
      button.type = "button"
      button.dataset.slot = "rich-editor-slash-item"
      if (index === selected) button.dataset.active = "true"
      button.setAttribute("role", "option")
      button.setAttribute("aria-label", item.label)
      appendIcon(button, item.icon)
      const label = document.createElement("span")
      label.textContent = item.label
      button.appendChild(label)
      button.addEventListener("mousedown", (event) => {
        // Keep the editor focused; the plugin deletes the trigger range.
        event.preventDefault()
        commit(index)
      })
      popup?.appendChild(button)
    })
    popup
      .querySelector(`[data-slot="rich-editor-slash-item"][data-active]`)
      ?.scrollIntoView({ block: "nearest" })
  }

  return {
    onStart(slashProps: SlashRendererProps) {
      props = slashProps
      popup = document.createElement("div")
      popup.dataset.slot = "rich-editor-slash"
      popup.setAttribute("role", "listbox")
      popup.setAttribute("aria-label", slashLabel)
      unmount = slashProps.mount(popup)
      items = slashProps.items
      selected = 0
      render()
    },
    onUpdate(slashProps: SlashRendererProps) {
      props = slashProps
      items = slashProps.items
      selected = 0
      render()
    },
    onExit() {
      unmount?.()
      unmount = null
      popup = null
      props = null
      items = []
      selected = 0
    },
    onKeyDown({ event }: SuggestionKeyDownProps) {
      if (items.length === 0) return false
      if (event.key === "ArrowDown") {
        selected = (selected + 1) % items.length
        render()
        return true
      }
      if (event.key === "ArrowUp") {
        selected = (selected - 1 + items.length) % items.length
        render()
        return true
      }
      if (event.key === "Enter") {
        commit(selected)
        return true
      }
      return false
    },
  }
}

/**
 * The `/` suggestion. A ProseMirror plugin is created per editor, so it must
 * live in an `Extension` rather than a module-level constant.
 */
const SlashMenu = Extension.create({
  addOptions() {
    return {
      labels: {} as Record<SlashItemKey, string>,
      slashLabel: "Blocks",
    }
  },
  name: "richEditorSlashMenu",
  addProseMirrorPlugins() {
    return [
      Suggestion<SlashItem, SlashItem>({
        allow: ({ range, state }) => {
          // No slash menu inside a code block: `/` is literal text there.
          // Table cells and quotes hold paragraph-only content (the
          // renderer's contract), so block commands are refused there too.
          const $pos = state.doc.resolve(range.from)
          if ($pos.parent.type.spec.code) return false
          for (let depth = $pos.depth; depth > 0; depth -= 1) {
            const name = $pos.node(depth).type.name
            if (
              name === "tableCell" ||
              name === "tableHeader" ||
              name === "blockquote"
            ) {
              return false
            }
          }
          return true
        },
        char: "/",
        command: ({ editor, range, props: item }) => {
          runSlashItem(editor, range, item.key)
        },
        editor: this.editor,
        items: ({ query }) => filterSlashItems(query, this.options.labels),
        render: () => createSlashRenderer(this.options.slashLabel),
      }),
    ]
  },
})

type MentionRendererProps = SuggestionProps<
  MentionMemberItem,
  MentionMemberItem
>

/** Members the `@` list shows at most; typing narrows it. */
const MENTION_ITEMS_MAX = 20

/**
 * Vanilla renderer for the `@` member list, built like the slash menu's
 * (imperative DOM mounted by the suggestion plugin, keyboard handled in
 * `onKeyDown`). Classes are the preset's popover/command-item tokens. With
 * no match it shows the empty label, which is not an option.
 */
function createMentionRenderer(labels: { empty: string; list: string }) {
  let popup: HTMLDivElement | null = null
  let props: MentionRendererProps | null = null
  let unmount: (() => void) | null = null
  let items: MentionMemberItem[] = []
  let selected = 0

  function commit(index: number) {
    const item = items[index]
    if (!item || !props) return
    props.command(item)
  }

  function render() {
    if (!popup) return
    popup.replaceChildren()
    if (items.length === 0) {
      const empty = document.createElement("p")
      empty.className = "px-2.5 py-1.5 text-muted-foreground"
      empty.textContent = labels.empty
      popup.appendChild(empty)
      return
    }
    items.forEach((item, index) => {
      const button = document.createElement("button")
      button.type = "button"
      button.className =
        "flex min-h-7 w-full cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs/relaxed outline-hidden select-none data-[active=true]:bg-muted data-[active=true]:text-foreground"
      button.dataset.slot = "rich-editor-mention-item"
      button.dataset.userId = item.id
      if (index === selected) button.dataset.active = "true"
      button.setAttribute("role", "option")
      button.setAttribute(
        "aria-selected",
        index === selected ? "true" : "false",
      )
      if (item.kind === "agent") {
        if (item.image) {
          const image = document.createElement("img")
          image.alt = ""
          image.className = "size-4 rounded-full"
          image.src = item.image
          button.appendChild(image)
        } else {
          const icon = document.createElement("span")
          icon.className = "inline-flex size-4 shrink-0 [&>svg]:size-4"
          icon.setAttribute("aria-hidden", "true")
          icon.innerHTML = rawRobot
          button.appendChild(icon)
        }
      }
      button.appendChild(document.createTextNode(item.name))
      if (item.kind === "agent") {
        const badge = document.createElement("span")
        badge.className = badgeVariants({ variant: "secondary" })
        badge.dataset.slot = "agent-badge"
        badge.dataset.variant = "secondary"
        // The imperative menu is outside React; the root carries the same
        // resolved locale as I18nProvider (including its SSR fallback).
        const locale = document.documentElement.lang
        badge.textContent = createTranslate(() =>
          isLocale(locale) ? locale : fallbackLocale,
        )("member.agent")
        button.appendChild(badge)
      }
      button.addEventListener("mousedown", (event) => {
        // Keep the editor focused; the plugin replaces the `@query` range.
        event.preventDefault()
        commit(index)
      })
      popup?.appendChild(button)
    })
    popup
      .querySelector(`[data-slot="rich-editor-mention-item"][data-active]`)
      ?.scrollIntoView({ block: "nearest" })
  }

  return {
    onStart(mentionProps: MentionRendererProps) {
      props = mentionProps
      popup = document.createElement("div")
      popup.className =
        "z-50 flex max-h-64 w-56 flex-col gap-0.5 overflow-y-auto rounded-lg bg-popover p-1 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10"
      popup.dataset.slot = "rich-editor-mention"
      popup.setAttribute("role", "listbox")
      popup.setAttribute("aria-label", labels.list)
      unmount = mentionProps.mount(popup)
      items = mentionProps.items
      selected = 0
      render()
    },
    onUpdate(mentionProps: MentionRendererProps) {
      props = mentionProps
      items = mentionProps.items
      selected = 0
      render()
    },
    onExit() {
      unmount?.()
      unmount = null
      popup = null
      props = null
      items = []
      selected = 0
    },
    onKeyDown({ event }: SuggestionKeyDownProps) {
      if (items.length === 0) return false
      if (event.key === "ArrowDown") {
        selected = (selected + 1) % items.length
        render()
        return true
      }
      if (event.key === "ArrowUp") {
        selected = (selected - 1 + items.length) % items.length
        render()
        return true
      }
      if (event.key === "Enter" || event.key === "Tab") {
        commit(selected)
        return true
      }
      return false
    },
  }
}

/**
 * The `@` suggestion: lists the members `getMembers` returns (read on every
 * keystroke, so a refreshed list is used) and inserts the chosen one as a
 * mention node plus a space. Not offered inside code, where `@` is text.
 */
const MentionMenu = Extension.create({
  addOptions() {
    return {
      emptyLabel: "",
      getMembers: (() => []) as () => readonly MentionMemberItem[],
      listLabel: "",
    }
  },
  name: "richEditorMentionMenu",
  addProseMirrorPlugins() {
    return [
      Suggestion<MentionMemberItem, MentionMemberItem>({
        allow: ({ range, state }) => {
          const $pos = state.doc.resolve(range.from)
          if ($pos.parent.type.spec.code) return false
          return !$pos.marks().some((mark) => mark.type.name === "code")
        },
        char: "@",
        command: ({ editor, range, props: member }) => {
          editor
            .chain()
            .focus()
            .insertContentAt(range, [
              { attrs: { id: member.id, label: member.name }, type: "mention" },
              { text: " ", type: "text" },
            ])
            .run()
        },
        editor: this.editor,
        items: ({ query }) =>
          filterMentionMembers(query, this.options.getMembers()).slice(
            0,
            MENTION_ITEMS_MAX,
          ),
        pluginKey: mentionMenuKey,
        render: () =>
          createMentionRenderer({
            empty: this.options.emptyLabel,
            list: this.options.listLabel,
          }),
      }),
    ]
  },
})

/**
 * v3's BubbleMenu re-evaluates `shouldShow` only on the editor's `focus`
 * event and on meta transactions — it has no selection-change hook, so a
 * selection made while the editor is already focused (drag, Ctrl+A) would
 * leave the menu hidden. This plugin closes that gap: on every selection
 * change it dispatches the menu's own `show`/`hide` meta. The key is the
 * single `bubbleMenuKey` instance also passed to `BubbleMenu.configure`
 * (two separately constructed `PluginKey`s with the same name mint
 * different key strings, so a shared instance is mandatory). `show()` is a
 * no-op while visible, but it re-runs the positioning, which is exactly
 * what a moved selection needs.
 */
const bubbleMenuKey = new PluginKey("bubbleMenu")

const BubbleSync = Extension.create({
  name: "richEditorBubbleSync",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        view: (view) => {
          let previous = view.state.selection
          return {
            update: (next) => {
              const selection = next.state.selection
              if (selection.eq(previous)) return
              previous = selection
              const show =
                next.hasFocus() &&
                !selection.empty &&
                next.state.doc.textBetween(selection.from, selection.to)
                  .length > 0
              next.dispatch(
                next.state.tr.setMeta(bubbleMenuKey, show ? "show" : "hide"),
              )
            },
          }
        },
      }),
    ]
  },
})

/**
 * `Mod-Enter` asks the consumer to save/submit (compact composer);
 * `Escape` blurs the editor (document) and, when the consumer passed
 * `onEscape`, hands the gesture over before blurring (comment edit form
 * cancels). Plain `Enter` is a no-op inside a table cell (cells are
 * single-line — a second line would serialize to a `<br>` the renderer
 * draws as literal text).
 */
const KeyBindings = Extension.create({
  addOptions() {
    return {
      onEscape: undefined as (() => void) | undefined,
      onSubmit: undefined as (() => void) | undefined,
    }
  },
  name: "richEditorKeys",
  addKeyboardShortcuts() {
    return {
      // Cells are single-line by contract (a second line would serialize
      // to a `<br>` the renderer draws as literal text): Enter inside a
      // cell is a no-op — the split never happens and the caret stays put.
      Enter: ({ editor }) => {
        const { $from } = editor.state.selection
        return isInsideTableCell($from)
      },
      "Mod-Enter": () => {
        if (!this.options.onSubmit) return false
        this.options.onSubmit()
        return true
      },
      Escape: () => {
        this.options.onEscape?.()
        this.editor.view.dom.blur()
        return true
      },
    }
  },
})

/** True when the position's ancestors include a table cell or header.
 * Takes the minimal `ResolvedPos` surface (`node(depth)`/`depth`) so it
 * stays testable without a full editor state. */
export function isInsideTableCell(resolved: {
  node(depth: number): ProseMirrorNode
  depth: number
}): boolean {
  for (let depth = resolved.depth; depth > 0; depth--) {
    const name = resolved.node(depth).type.name
    if (name === "tableCell" || name === "tableHeader") return true
  }
  return false
}

/** The same workspace identity the read-only mention chip consumes. */
export type MentionMemberItem = MentionMember

/** Members whose name contains `query`, accents folded and case dropped. */
export function filterMentionMembers(
  query: string,
  members: readonly MentionMemberItem[],
): MentionMemberItem[] {
  const needle = fold(query.trim())
  return members.filter(
    (member) =>
      (member.kind !== "agent" || !member.banned) &&
      (needle === "" || fold(member.name).includes(needle)),
  )
}

/**
 * True when the selection sits inside a table cell or a blockquote — the
 * containers where a heading toggle would produce content the renderer
 * draws as literal text. The bubble menu disables its heading toggles
 * there; the slash menu refuses to open at all (see `SlashMenu`).
 */
export function headingsRestricted(editor: Editor): boolean {
  const $pos = editor.state.selection.$from
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    const name = $pos.node(depth).type.name
    if (
      name === "tableCell" ||
      name === "tableHeader" ||
      name === "blockquote"
    ) {
      return true
    }
  }
  return false
}

export interface RichEditorOptions {
  appendTo?: HTMLElement | null
  /**
   * The workspace members `@` offers, read on every keystroke; without it
   * `@` is plain text (surfaces with no mention support).
   */
  mentionMembers?: () => readonly MentionMemberItem[]
  mentionLabels?: { empty: string; list: string }
  /** `http(s)` links only — the renderer's `isSafeHttpUrl` rule. */
  bubbleElement?: HTMLDivElement | null
  onChange: (markdown: string) => void
  onEscape?: () => void
  onSubmit?: () => void
  placeholder: string
  scrollTarget?: Window | HTMLElement | null
  slashLabel: string
  slashLabels: Record<SlashItemKey, string>
  /** Element the editor mounts INTO (a `div`; the ProseMirror view uses it as its own contenteditable). */
  element: HTMLDivElement
  value: string
  /** Yjs state and awareness supplied by the collaboration hub. */
  collaboration?: RichEditorCollaborationOptions
  /**
   * The collaborative extensions (content sync and remote caret), built by
   * the dynamically imported `./tiptap-collab` module. Required when
   * `collaboration` is set, so this eager bundle never references the Yjs
   * packages.
   */
  collabExtensions?: Extensions
  /**
   * The sync-origin transaction predicate. Defaults to "never" (the normal
   * editor has no Yjs plugin); the collaborative editor receives the real
   * predicate from the dynamic `./tiptap-collab` module.
   */
  isChangeOrigin?: ChangeOriginCheck
}

export interface RichEditorCollaborationOptions {
  document: Y.Doc
  provider: Pick<HocuspocusProvider, "awareness">
  user: { id: string }
  readonly: boolean
}

export function createRichEditor(options: RichEditorOptions): Editor {
  const collaboration = options.collaboration
  if (collaboration?.readonly) {
    // Awareness starts with an empty local state. Clear it before mounting
    // the editor so readonly sessions never publish presence or cursors.
    collaboration.provider.awareness?.setLocalState(null)
  }
  const contentExtensions: Extensions = richEditorContentExtensions({
    isChangeOrigin: options.isChangeOrigin,
    mentionName: (userId) =>
      options.mentionMembers?.().find((member) => member.id === userId)?.name,
  })
  // The collab extensions arrive pre-built from the dynamic `tiptap-collab`
  // module: this bundle loads on every editor page and must not reference
  // the Yjs packages (with the flag off they never load at all).
  let collaborationExtensions: Extensions = []
  if (collaboration) {
    const extensions = options.collabExtensions
    if (extensions === undefined)
      throw new Error(
        "createRichEditor: `collaboration` requires `collabExtensions` (the dynamic `tiptap-collab` module)",
      )
    collaborationExtensions = extensions
  }

  const editor = new Editor({
    // HTML already carries structure; plain Markdown uses RendererImport.
    // Paste rules would reinterpret literal delimiters in either path.
    enablePasteRules: false,
    ...(collaboration
      ? {}
      : {
          content: options.value,
          contentType: "markdown" as const,
        }),
    // v3: an `Element` is treated as a *container* (the view creates its own
    // child div inside it); `{ mount: el }` binds the view to `el` itself.
    element: { mount: options.element },
    extensions: [
      ...contentExtensions.map((extension) =>
        collaboration && extension.name === "starterKit"
          ? extension.configure({ undoRedo: false })
          : extension,
      ),
      ...collaborationExtensions,
      Placeholder.configure({
        placeholder: options.placeholder,
        showOnlyWhenEditable: true,
      }),
      SlashMenu.configure({
        labels: options.slashLabels,
        slashLabel: options.slashLabel,
      }),
      ...(options.mentionMembers
        ? [
            MentionMenu.configure({
              emptyLabel: options.mentionLabels?.empty ?? "",
              getMembers: options.mentionMembers,
              listLabel: options.mentionLabels?.list ?? "",
            }),
          ]
        : []),
      KeyBindings.configure({
        onEscape: options.onEscape,
        onSubmit: options.onSubmit,
      }),
      ...(options.bubbleElement
        ? [
            BubbleMenu.configure({
              appendTo: options.appendTo
                ? () => options.appendTo as HTMLElement
                : undefined,
              element: options.bubbleElement,
              // Same PluginKey instance as BubbleSync: two
              // `new PluginKey("bubbleMenu")` calls mint different key
              // strings, so the menu would not see the sync plugin's
              // `show`/`hide` meta.
              pluginKey: bubbleMenuKey,
              options: {
                offset: 8,
                placement: "top",
                scrollTarget: options.scrollTarget ?? undefined,
              },
            }),
            BubbleSync,
          ]
        : []),
    ],
    editorProps: {
      // The renderer keeps the same link rule as the schema: only http(s).
      attributes: {
        class: "rich-editor-host",
      },
    },
    onUpdate: ({ editor }) => {
      if (!editor.isInitialized) return
      options.onChange(editor.getMarkdown())
    },
  })

  // CollaborationCaret merges its defaults into `user` before publishing.
  // Replace that state with the protocol's identity-only awareness payload.
  if (collaboration && !collaboration.readonly) {
    collaboration.provider.awareness?.setLocalStateField("user", {
      id: collaboration.user.id,
    })
  }

  return editor
}
