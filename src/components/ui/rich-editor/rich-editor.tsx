import type { Editor, Extensions } from "@tiptap/core"
import { useEffect, useRef, useState } from "react"
import { Markdown, useMentionMembers } from "@/components/ui/markdown"
import { useI18n } from "@/lib/i18n/context"
import { normalizeLinkHref } from "@/lib/markdown"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import BoldIcon from "~icons/tabler/bold"
import CheckIcon from "~icons/tabler/check"
import CodeIcon from "~icons/tabler/code"
import Heading1Icon from "~icons/tabler/h-1"
import Heading2Icon from "~icons/tabler/h-2"
import Heading3Icon from "~icons/tabler/h-3"
import ItalicIcon from "~icons/tabler/italic"
import LinkIcon from "~icons/tabler/link"
import ListIcon from "~icons/tabler/list"
import XIcon from "~icons/tabler/x"
import type {
  RichEditorCollaborationOptions,
  SlashItemKey,
} from "./tiptap"
import type { ChangeOriginCheck } from "./change-origin"

export type RichEditorVariant = "compact" | "document"

export interface RichEditorProps {
  "aria-label": string
  className?: string
  /** Read-only while a save is in flight (the project page passes this). */
  disabled?: boolean
  /** Called once the Tiptap bundle has mounted the editor. */
  onEditorReady?: () => void
  /** Called when the Tiptap bundle (or the collab extensions) import rejects. */
  onMountError?: () => void
  id?: string
  /** Called on every document change with the Markdown string. */
  onChange?: (markdown: string) => void
  /** Called when the user asks to save (Mod/Ctrl+Enter). */
  onSave?: () => void
  /** Called on Escape (the comment edit form cancels). */
  onCancel?: () => void
  placeholder: string
  testId?: string
  /** Current Markdown content; external changes re-seed normal mode only. */
  value: string
  variant?: RichEditorVariant
  /** When present, content and awareness come from the collaborative hub. */
  collaboration?: RichEditorCollaborationOptions
}

/** The nearest scrollable ancestor (the app panel), for bubble repositioning. */
function findScrollAncestor(el: HTMLElement): Window | HTMLElement {
  let current = el.parentElement
  while (current) {
    const overflow = getComputedStyle(current).overflowY
    if (overflow === "auto" || overflow === "scroll" || overflow === "overlay")
      return current
    current = current.parentElement
  }
  return window
}

function ToolButton({
  active,
  disabled,
  icon,
  label,
  onClick,
}: {
  active?: boolean
  disabled?: boolean
  icon: React.ReactNode
  label: string
  onClick: () => void
}) {
  return (
    <button
      aria-label={label}
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-4xl text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50 data-[active=true]:bg-muted data-[active=true]:text-foreground [&_svg]:size-4"
      data-active={active ? "true" : undefined}
      data-slot="rich-editor-tool"
      disabled={disabled}
      onClick={onClick}
      // Keep the editor focused: without this, mousedown moves DOM focus to
      // the button, the editor blurs, and `chain().focus()` on click does not
      // reliably restore the selection — so `toggleMark`/`toggleNode` hit an
      // empty selection and silently do nothing (the flaky bubble button).
      onMouseDown={(event) => event.preventDefault()}
      type="button"
    >
      {icon}
    </button>
  )
}

/**
 * Inline rich-text editor (Tiptap) behind the static `Markdown` view.
 *
 * Props: see `RichEditorProps` (`value` is the Markdown source,
 * `onChange(markdown)` fires only for real edits, `onSave` on Mod/Ctrl+Enter,
 * `onCancel` on Escape, `disabled` makes it read-only, `variant`
 * `"document"` shows the bubble menu, `"compact"` a toolbar row below).
 *
 * SSR/hydration: the server and the first client render only the existing
 * `Markdown` component (identical tree). After `useHydrated()` the editor
 * loads through a dynamic `import()` (Tiptap needs `document` and stays out
 * of the eager graph) and mounts into the same box; `ready` flips only once
 * the editor exists, so the static view is never rendered twice and the
 * content swap is invisible. `value` changes made by the consumer (cancel,
 * invalidation) re-seed the editor without emitting an update (DJA-303: a
 * re-seed must never read as an edit); the editor's own updates flow out
 * through `onChange` and are recognized by the `lastEmitted` guard, which
 * keeps the feedback loop closed.
 *
 * The editor is the framework-free `@tiptap/core` `Editor` built by
 * `createRichEditor` (`./tiptap`, same extensions as before) and mounted from
 * an effect; `@tiptap/react` is not needed because React never owns the
 * ProseMirror DOM.
 */
export function RichEditor(props: RichEditorProps) {
  const { t } = useI18n()
  const hydrated = useHydrated()
  const [ready, setReady] = useState(false)
  // Bumped from the editor's `transaction` event so the toolbar's `isActive`
  // states re-render; the editor itself is a stable instance.
  const [, setTick] = useState(0)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState("")

  const wrapperEl = useRef<HTMLDivElement | null>(null)
  const hostEl = useRef<HTMLDivElement | null>(null)
  const bubbleEl = useRef<HTMLDivElement | null>(null)
  const linkInputEl = useRef<HTMLInputElement | null>(null)
  const editorRef = useRef<Editor | null>(null)
  // The heading-toggle restriction check travels in the dynamic editor bundle
  // (it imports the Tiptap schema, so it stays out of the eager/SSR graph);
  // assigned before `ready` flips.
  const headingsRestrictedFn = useRef<((ed: Editor) => boolean) | null>(null)
  const propsRef = useRef(props)
  propsRef.current = props
  // The `@` list reads the members of `MentionMembersProvider` through this
  // ref on every keystroke; with no provider the editor has no `@` list.
  const mentionMembers = useMentionMembers()
  const mentionMembersRef = useRef(mentionMembers)
  mentionMembersRef.current = mentionMembers
  // One-off snapshot of the setup-time props (labels, placeholder, variant,
  // value); the mount effect reads the *latest* `value` and `disabled` when
  // the async import resolves (an external change that races the import — a
  // trashed issue, a cleared save — must win), and the realignment effects
  // own later changes.
  const [initial] = useState(() => ({
    mentionLabels: {
      empty: t("richEditor.mentionEmpty"),
      list: t("richEditor.mentionLabel"),
    },
    labels: {
      bulletList: t("richEditor.bulletList"),
      codeBlock: t("richEditor.codeBlock"),
      heading1: t("richEditor.heading1"),
      heading2: t("richEditor.heading2"),
      heading3: t("richEditor.heading3"),
      orderedList: t("richEditor.orderedList"),
      quote: t("richEditor.quote"),
      taskList: t("richEditor.taskList"),
    } as Record<SlashItemKey, string>,
    placeholder: props.placeholder,
    slashLabel: t("richEditor.slashLabel"),
    value: props.value,
    variant: props.variant ?? "document",
  }))
  const lastEmitted = useRef(initial.value)
  const variant = initial.variant

  /** Link button: toggles an existing link off; otherwise opens the URL row. */
  const toggleLink = () => {
    const ed = editorRef.current
    if (!ed) return
    if (ed.isActive("link")) {
      ed.chain().focus().extendMarkRange("link").unsetLink().run()
      return
    }
    if (ed.state.selection.empty) {
      // A link acts on a selection; with none, the form waits for one
      // instead of creating a zero-width link.
      ed.chain().focus().run()
      return
    }
    setLinkUrl((ed.getAttributes("link").href as string | undefined) ?? "")
    setLinkOpen(true)
    queueMicrotask(() => linkInputEl.current?.focus())
  }

  const validLink = normalizeLinkHref(linkUrl) !== null

  const confirmLink = () => {
    const href = normalizeLinkHref(linkUrl)
    const ed = editorRef.current
    if (!href || !ed) return
    ed.chain().focus().extendMarkRange("link").setLink({ href }).run()
    setLinkOpen(false)
    setLinkUrl("")
  }

  const closeLink = () => {
    setLinkOpen(false)
    setLinkUrl("")
    editorRef.current?.chain().focus().run()
  }

  // Read on every render; `transaction` bumps the tick that re-renders.
  const isActive = (name: string, options?: Record<string, unknown>) =>
    editorRef.current?.isActive(name, options) ?? false

  // Heading toggles are disabled while the selection sits inside a table cell
  // or a blockquote: the cell/quote content contract (one paragraph per cell,
  // paragraphs only in a quote) and the renderer's drawing (anything else
  // there is literal text) make a heading toggle lossy.
  const check = headingsRestrictedFn.current
  const headingDisabled =
    check !== null && editorRef.current !== null
      ? check(editorRef.current)
      : false

  useEffect(() => {
    if (!hydrated) return
    let cancelled = false
    void (async () => {
      const { createRichEditor, headingsRestricted } = await import("./tiptap")
      const host = hostEl.current
      if (cancelled || !host) return
      headingsRestrictedFn.current = headingsRestricted
      // The collaborative extensions (content sync, remote caret) live in a
      // second dynamic module so no editor page requests the Yjs packages
      // unless it actually mounts a collab editor (DJA-515 S2b, P2-2).
      const collaboration = propsRef.current.collaboration
      let collabExtensions: Extensions | undefined
      let isChangeOrigin: ChangeOriginCheck | undefined
      if (collaboration) {
        const {
          collabChangeOrigin,
          createCollabExtensions,
        } = await import("./tiptap-collab")
        if (cancelled || !hostEl.current) return
        isChangeOrigin = collabChangeOrigin
        collabExtensions = createCollabExtensions({
          document: collaboration.document,
          field: "default",
          nameFor: (userId) =>
            mentionMembersRef.current?.find((member) => member.id === userId)
              ?.name,
          provider: collaboration.provider,
          readonly: collaboration.readonly,
          userId: collaboration.user.id,
        })
      }
      const editor = createRichEditor({
        appendTo: wrapperEl.current ?? null,
        bubbleElement: initial.variant === "document" ? bubbleEl.current : null,
        collaboration,
        collabExtensions,
        element: host,
        isChangeOrigin,
        mentionLabels: initial.mentionLabels,
        mentionMembers:
          mentionMembersRef.current === null
            ? undefined
            : () => mentionMembersRef.current ?? [],
        onChange: (markdown) => {
          // Only real edits flow out: an update that leaves the markdown as
          // the last value the editor knows (a mode switch, a re-seed) must
          // not echo back. An echo would overwrite a `value` the consumer
          // just changed (moving to another issue) with the old content, and
          // the guard below would then skip the re-seed.
          if (markdown === lastEmitted.current) return
          lastEmitted.current = markdown
          propsRef.current.onChange?.(markdown)
        },
        onEscape: () => propsRef.current.onCancel?.(),
        onSubmit: () => propsRef.current.onSave?.(),
        placeholder: initial.placeholder,
        scrollTarget: findScrollAncestor(host),
        slashLabel: initial.slashLabel,
        slashLabels: initial.labels,
        // The latest `value` at the moment the async import resolves, not the
        // setup-time snapshot: an external change (loader realignment,
        // cancel) that lands while the bundle is loading must be what the
        // editor mounts with.
        value: propsRef.current.value,
      })
      editorRef.current = editor
      lastEmitted.current = propsRef.current.value
      editor.on("transaction", () => setTick((value) => value + 1))
      // The *current* `disabled`, not a setup-time snapshot: the bundle can
      // resolve after the issue went to the trash (or a save cleared). Tiptap
      // emits an `update` by default; a mode switch is not an edit.
      editor.setEditable(!(propsRef.current.disabled ?? false), false)
      setReady(true)
      propsRef.current.onEditorReady?.()
    })()
      .catch(() => {
        // A rejected bundle (or collab extension) never leaves the page on a
        // frozen placeholder: the consumer decides the fallback.
        if (!cancelled) propsRef.current.onMountError?.()
      })
    return () => {
      cancelled = true
      editorRef.current?.destroy()
      editorRef.current = null
      setReady(false)
    }
  }, [hydrated, initial])

  // External `value` changes (cancel, loader realignment) re-seed normal mode;
  // collaboration gets its canonical content from Yjs and never calls
  // setContent from a loader update. The editor's own updates are skipped
  // because they match `lastEmitted`.
  const collaborationEnabled = props.collaboration !== undefined
  useEffect(() => {
    const next = props.value
    if (collaborationEnabled) return
    if (next === lastEmitted.current) return
    lastEmitted.current = next
    // No `update` for a re-seed: the editor would serialize the new value its
    // own way (`2 * 3` becomes `2 \* 3`, `*` bullets become `-`) and hand that
    // back as an edit, so a value that only moved (another issue, a cancel)
    // would read as unsaved changes.
    editorRef.current?.commands.setContent(next, {
      contentType: "markdown",
      emitUpdate: false,
    })
  }, [collaborationEnabled, props.value])

  const disabled = props.disabled ?? false
  useEffect(() => {
    editorRef.current?.setEditable(!disabled, false)
  }, [disabled])

  const boxClass = cn(
    "w-full text-sm leading-relaxed",
    variant === "document" ? "min-h-20" : "min-h-16",
    props.className,
  )

  const markButton = (
    name: "bold" | "italic" | "code",
    icon: React.ReactNode,
    label: string,
  ) => (
    <ToolButton
      active={isActive(name)}
      icon={icon}
      label={label}
      onClick={() => editorRef.current?.chain().focus().toggleMark(name).run()}
    />
  )
  const headingButton = (level: 1 | 2 | 3, icon: React.ReactNode) => (
    <ToolButton
      active={isActive("heading", { level })}
      disabled={headingDisabled}
      icon={icon}
      label={t(`richEditor.heading${level}`)}
      onClick={() =>
        editorRef.current
          ?.chain()
          .focus()
          .toggleNode("heading", "paragraph", { level })
          .run()
      }
    />
  )
  const linkButton = (
    <ToolButton
      icon={<LinkIcon className="size-4" />}
      label={t("richEditor.link")}
      onClick={toggleLink}
    />
  )

  const linkRow = (
    <>
      <input
        aria-label={t("richEditor.linkUrl")}
        data-slot="rich-editor-link-input"
        onChange={(event) => setLinkUrl(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") confirmLink()
          if (event.key === "Escape") closeLink()
        }}
        placeholder={t("richEditor.linkUrlPlaceholder")}
        ref={linkInputEl}
        value={linkUrl}
      />
      <ToolButton
        disabled={!validLink}
        icon={<CheckIcon className="size-4" />}
        label={t("richEditor.link")}
        onClick={confirmLink}
      />
      <ToolButton
        icon={<XIcon className="size-4" />}
        label={t("issue.cancel")}
        onClick={closeLink}
      />
    </>
  )

  return (
    <div data-slot="rich-editor" data-testid={props.testId}>
      {ready ? null : (
        <div className={boxClass}>
          {props.value.trim() !== "" ? (
            <Markdown source={props.value} />
          ) : (
            <p className="text-muted-foreground">{props.placeholder}</p>
          )}
        </div>
      )}
      {hydrated ? (
        <div
          className={cn("relative", boxClass)}
          data-ready={ready ? "" : undefined}
          ref={wrapperEl}
          style={ready ? undefined : { display: "none" }}
        >
          <div
            aria-label={props["aria-label"]}
            contentEditable
            id={props.id}
            ref={hostEl}
            role="textbox"
            suppressContentEditableWarning
            tabIndex={0}
          />
          {variant === "document" ? (
            <div
              data-slot="rich-editor-bubble"
              ref={bubbleEl}
              style={{ visibility: "hidden" }}
            >
              {linkOpen ? (
                <div data-slot="rich-editor-link-row">{linkRow}</div>
              ) : (
                <>
                  {markButton(
                    "bold",
                    <BoldIcon className="size-4" />,
                    t("richEditor.bold"),
                  )}
                  {markButton(
                    "italic",
                    <ItalicIcon className="size-4" />,
                    t("richEditor.italic"),
                  )}
                  {markButton(
                    "code",
                    <CodeIcon className="size-4" />,
                    t("richEditor.inlineCode"),
                  )}
                  {linkButton}
                  {headingButton(1, <Heading1Icon className="size-4" />)}
                  {headingButton(2, <Heading2Icon className="size-4" />)}
                  {headingButton(3, <Heading3Icon className="size-4" />)}
                </>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      {ready && variant === "compact" ? (
        <div className="mt-1">
          {linkOpen ? (
            linkRow
          ) : (
            <div className="flex items-center gap-1">
              {markButton(
                "bold",
                <BoldIcon className="size-4" />,
                t("richEditor.bold"),
              )}
              {markButton(
                "italic",
                <ItalicIcon className="size-4" />,
                t("richEditor.italic"),
              )}
              {markButton(
                "code",
                <CodeIcon className="size-4" />,
                t("richEditor.inlineCode"),
              )}
              {linkButton}
              <ToolButton
                active={isActive("bulletList")}
                icon={<ListIcon className="size-4" />}
                label={t("richEditor.bulletList")}
                onClick={() =>
                  editorRef.current?.chain().focus().toggleBulletList().run()
                }
              />
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
