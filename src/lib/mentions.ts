import { type Inline, parseMarkdown } from "./markdown"

/**
 * `@` mentions (DJA-441). A mention is an ordinary Markdown link whose
 * destination is `mention:<userId>` and whose text is `@` plus the member's
 * name when it was written: `[@Ana Lima](mention:<userId>)`. The editor,
 * the MCP tools and the read view share this one format; `parseMarkdown`
 * reads it as a `mention` inline, so a mention inside code (a span or a
 * fenced block) is code, not a mention.
 */

/**
 * The ids users really have: Better Auth's 32 alphanumeric characters and
 * the UUIDs of seeded or imported accounts. Anything else in a `mention:`
 * destination keeps the link as literal text.
 */
const MENTION_USER_ID = /^[A-Za-z0-9-]{8,64}$/

export function isMentionUserId(value: string): boolean {
  return MENTION_USER_ID.test(value)
}

/**
 * Distinct members one comment or description can notify; ids past it are
 * not notified (the text keeps them).
 */
export const mentionUserIdsMax = 50

/** `\`, `[` and `]` escaped, line breaks as spaces: the link text stays one label. */
function escapeMentionName(name: string): string {
  return name.replace(/\r\n|\r|\n/g, " ").replace(/[\\[\]]/g, "\\$&")
}

/** The Markdown of one mention. An id outside `isMentionUserId` is refused. */
export function formatMention(input: { name: string; userId: string }): string {
  if (!isMentionUserId(input.userId)) {
    throw new Error("invalid mention user id")
  }
  return `[@${escapeMentionName(input.name)}](mention:${input.userId})`
}

function collect(nodes: readonly Inline[], into: Set<string>) {
  for (const node of nodes) {
    if (node.type === "mention") into.add(node.userId)
    else if (node.type !== "text" && node.type !== "code") {
      collect(node.children, into)
    }
  }
}

/**
 * The distinct user ids mentioned in `markdown`, in order of first
 * appearance, at most `mentionUserIdsMax`. Read through `parseMarkdown`
 * (same window as the read view), so code never mentions anyone.
 */
export function extractMentionUserIds(markdown: string): string[] {
  return allMentionUserIds(markdown).slice(0, mentionUserIdsMax)
}

/**
 * Every distinct user id mentioned in `markdown`, uncapped: what an edit
 * compares against, so ids past the cap of the previous text never read as
 * added when the text is only reordered.
 */
export function allMentionUserIds(markdown: string): string[] {
  const ids = new Set<string>()
  for (const block of parseMarkdown(markdown)) {
    switch (block.type) {
      case "heading":
      case "paragraph":
        collect(block.children, ids)
        break
      case "ul":
      case "ol":
        for (const item of block.items) collect(item, ids)
        break
      case "quote":
        for (const paragraph of block.paragraphs) collect(paragraph, ids)
        break
      case "table":
        for (const cell of [...block.header, ...block.rows.flat()]) {
          collect(cell, ids)
        }
        break
      default:
        break
    }
  }
  return [...ids]
}
