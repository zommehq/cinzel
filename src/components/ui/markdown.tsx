import * as React from "react"

import { AgentBadge } from "@/components/app/member-identity"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import {
  type Inline,
  MARKDOWN_EXPANDED_MAX_LENGTH,
  MARKDOWN_MAX_LENGTH,
  type MarkdownBlock,
  parseMarkdown,
} from "@/lib/markdown"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import RobotIcon from "~icons/tabler/robot"

const headingClass = {
  1: "text-2xl leading-snug font-semibold tracking-tight",
  2: "text-base leading-snug font-semibold",
  3: "text-sm leading-snug font-semibold",
} as const

/** Shared workspace identity for read-only mentions and editor suggestions. */
export interface MentionMember {
  id: string
  name: string
  kind?: string | null
  image?: string | null
  banned?: boolean | null
}

const MentionMembersContext = React.createContext<readonly MentionMember[] | null>(
  null
)

/**
 * The members of the current workspace, for the surfaces that show or write
 * mentions: the read view draws a mention with the member's current name,
 * and the rich editor's `@` list offers them. Without a provider a mention
 * shows the name it was written with and `@` opens nothing.
 */
function MentionMembersProvider({
  children,
  members,
}: {
  children: React.ReactNode
  members: readonly MentionMember[]
}) {
  return (
    <MentionMembersContext.Provider value={members}>
      {children}
    </MentionMembersContext.Provider>
  )
}

function useMentionMembers(): readonly MentionMember[] | null {
  return React.useContext(MentionMembersContext)
}

/**
 * A mention as a chip, never a link: the member's current name, or the
 * name written in the Markdown when they are no longer a member.
 */
function MentionChip({ label, userId }: { label: string; userId: string }) {
  const members = useMentionMembers()
  const member = members?.find((member) => member.id === userId)
  const name = member?.name ?? label
  const agent = member?.kind === "agent"
  return (
    <span
      className={cn(
        "rounded-sm bg-primary/10 px-1 font-medium text-primary",
        agent && "inline-flex items-center gap-1 align-middle"
      )}
      data-slot="mention"
      data-user-id={userId}
    >
      {agent ? (
        member.image ? (
          <img alt="" className="size-4 rounded-full" src={member.image} />
        ) : (
          <RobotIcon aria-hidden="true" className="size-4" />
        )
      ) : null}
      @{name}
      {agent ? <AgentBadge member={member} /> : null}
    </span>
  )
}

function Inlines({ nodes }: { nodes: readonly Inline[] }) {
  return (
    <>
      {nodes.map((node, index) => {
        // React escapes text, so `<script>` in the source stays text.
        if (node.type === "text") return <span key={index}>{node.text}</span>
        if (node.type === "code") {
          return (
            <code
              key={index}
              className="rounded-sm bg-muted px-1 font-mono text-xs"
            >
              {node.text}
            </code>
          )
        }
        if (node.type === "strong") {
          return (
            <strong key={index} className="font-semibold">
              <Inlines nodes={node.children} />
            </strong>
          )
        }
        if (node.type === "mention") {
          return (
            <MentionChip key={index} label={node.label} userId={node.userId} />
          )
        }
        if (node.type === "em") {
          return (
            <em key={index} className="italic">
              <Inlines nodes={node.children} />
            </em>
          )
        }
        return (
          <a
            key={index}
            className="text-primary underline underline-offset-2"
            href={node.href}
            rel="noopener noreferrer"
            target="_blank"
          >
            <Inlines nodes={node.children} />
          </a>
        )
      })}
    </>
  )
}

/**
 * Read-only marker of a `- [ ]` / `- [x]` item, drawn like the Checkbox
 * primitive (same box and check mark) but not focusable or editable.
 */
function TaskBox({ done }: { done: boolean }) {
  const { t } = useI18n()
  return (
    <span
      aria-label={t(done ? "markdown.taskDone" : "markdown.taskOpen")}
      className={cn(
        "relative mt-1 inline-block size-4 shrink-0 rounded-sm border border-input bg-input/20 dark:bg-input/30",
        "data-[done=true]:border-primary data-[done=true]:bg-primary",
        "data-[done=true]:before:absolute data-[done=true]:before:top-px data-[done=true]:before:left-1 data-[done=true]:before:h-2 data-[done=true]:before:w-1 data-[done=true]:before:rotate-45 data-[done=true]:before:border-r-2 data-[done=true]:before:border-b-2 data-[done=true]:before:border-primary-foreground data-[done=true]:before:content-['']"
      )}
      data-done={done ? "true" : "false"}
      data-slot="markdown-task"
      role="img"
    />
  )
}

function Block({ block }: { block: MarkdownBlock }) {
  switch (block.type) {
    case "heading": {
      const Tag = (["h1", "h2", "h3"] as const)[block.level - 1]
      return (
        <Tag className={headingClass[block.level]}>
          <Inlines nodes={block.children} />
        </Tag>
      )
    }
    case "quote":
      return (
        <div className="space-y-2 border-l-2 border-border pl-3 text-muted-foreground">
          {block.paragraphs.map((inlines, index) => (
            <p key={index}>
              <Inlines nodes={inlines} />
            </p>
          ))}
        </div>
      )
    case "ul":
    case "ol": {
      const Tag = block.type
      return (
        <Tag
          className={
            block.type === "ol"
              ? "list-decimal space-y-1 pl-5"
              : "list-disc space-y-1 pl-5"
          }
        >
          {block.items.map((item, index) => {
            const state = block.checked?.[index] ?? null
            return (
              <li
                key={index}
                className={cn(
                  state !== null && "-ml-5 flex list-none items-start gap-2"
                )}
              >
                {state !== null ? <TaskBox done={state === true} /> : null}
                <span className={cn(state === true && "text-muted-foreground")}>
                  <Inlines nodes={item} />
                </span>
              </li>
            )
          })}
        </Tag>
      )
    }
    case "hr":
      return <hr className="border-border" />
    case "code":
      return (
        <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">
          <code>{block.text}</code>
        </pre>
      )
    case "table":
      return (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>
                {block.header.map((cell, index) => (
                  <th
                    key={index}
                    className="border-b border-border px-2 py-1 font-medium"
                  >
                    <Inlines nodes={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index} className="border-b border-border px-2 py-1">
                      <Inlines nodes={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    case "paragraph":
      return (
        <p>
          <Inlines nodes={block.children} />
        </p>
      )
    default:
      return null
  }
}

/**
 * Read-only Markdown. The tree is built from text nodes only, so raw HTML in
 * the source cannot become an element. With `expandable`, a source past the
 * initial window shows a status warning and an outline action that widens
 * the window to the whole source (capped at `MARKDOWN_EXPANDED_MAX_LENGTH`);
 * the window goes back to the initial one when the source changes. SSR and
 * the first render always parse the initial window.
 */
function Markdown({
  className,
  expandable,
  source,
}: {
  className?: string
  expandable?: boolean
  source: string
}) {
  const { t } = useI18n()
  const hydrated = useHydrated()
  // The source the widened window belongs to; `null` is the collapsed
  // initial window. A different source never inherits a widened window.
  const [expandedSource, setExpandedSource] = React.useState<string | null>(
    null
  )
  const windowSize =
    expandedSource !== null && expandedSource === source
      ? Math.min(source.length, MARKDOWN_EXPANDED_MAX_LENGTH)
      : MARKDOWN_MAX_LENGTH
  const truncated = source.length > windowSize
  // Anomalous input past the ceiling stays truncated even after the click:
  // the warning names the limit and the action does not repeat.
  const atCeiling =
    source.length > MARKDOWN_EXPANDED_MAX_LENGTH &&
    windowSize >= MARKDOWN_EXPANDED_MAX_LENGTH
  const blocks = React.useMemo(
    () => parseMarkdown(source, windowSize),
    [source, windowSize]
  )
  return (
    <div
      className={cn(
        "space-y-2 text-sm leading-relaxed",
        // Word breaking is opt-in: only expandable surfaces hold sources
        // long enough for an unspaced run to overflow the column.
        expandable && "break-words",
        className
      )}
      data-slot="markdown"
    >
      {blocks.map((block, index) => (
        <Block key={index} block={block} />
      ))}
      {expandable && truncated ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <p
            aria-live="polite"
            className="text-xs text-muted-foreground"
            role="status"
          >
            {t(atCeiling ? "markdown.exceedsLimit" : "markdown.hiddenContent")}
          </p>
          {!atCeiling ? (
            <Button
              className="self-start"
              disabled={!hydrated}
              onClick={() => setExpandedSource(source)}
              size="sm"
              variant="outline"
            >
              {t("markdown.showFullContent")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export { Markdown, MentionMembersProvider, useMentionMembers }
