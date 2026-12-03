import { and, eq, isNull, sql } from "drizzle-orm"
import { activityActorLabel } from "@/lib/activity-actor-label"
import { createTranslate } from "@/lib/i18n/dictionary"
import { fallbackLocale, isLocale, type Locale } from "@/lib/i18n/locales"
import { activityKey } from "@/lib/issue-fields"
import { markdownToPlainText } from "@/lib/markdown"
import {
  WORKSPACE_SLUG_PATTERN,
  withWorkspaceSlugPath,
} from "@/lib/workspace-slug"
import { projectActivityPayloadForStorage } from "@/server/commands/activity-payload"
import type { AppDatabase } from "@/server/commands/types"
import {
  activityEvent,
  agentRun,
  comment,
  initiative,
  initiativeUpdate,
  intake,
  issue,
  project,
  projectUpdate,
  telegramDelivery,
  user,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import { type EntityUrlKind, entityUrl } from "@/server/mcp/tools/urls"

/**
 * The composed text of one queued Telegram delivery (CIN-76). Reading the
 * queue row gives the event, the workspace and the recipient; this file
 * turns them into the message the worker will send: event type, author, the
 * record's card (key plus title when one is readable), a short snippet when
 * its source row is currently readable, and one canonical absolute link.
 *
 * The visibility rules are the inbox's (see `notificationRows`): every join
 * repeats the delivery's workspace, a trashed issue keeps its event but not
 * its title, and the private surfaces (an intake, an agent run) surface as a
 * link only when the row confirms the same authorship the inbox confirms —
 * never their body or context. No inbox row is required: the queue row
 * itself says who may be told; `resolveTelegramDelivery` re-validates the
 * version, the opt-in and the destination right before the send, so this
 * read never opens the ciphertext or picks a chat.
 *
 * Nothing is written: the message is transient text, never a row.
 */

/** The Bot API length contract for one message (see `bot-api.ts`). */
const MESSAGE_MAX = 4096
/** Graphemes of snippet kept per event; "short" is the product rule. */
const SNIPPET_MAX_GRAPHEMES = 300
/** Grapheme caps on the parts a workspace controls (names, titles). */
const TITLE_MAX_GRAPHEMES = 200
const ACTOR_MAX_GRAPHEMES = 120

const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" })

/** First `max` grapheme clusters, so an emoji (or a ZWJ family) never cuts. */
function takeGraphemes(text: string, max: number): string {
  let count = 0
  let out = ""
  for (const { segment } of segmenter.segment(text)) {
    if (count >= max) break
    count += 1
    out += segment
  }
  return out
}

/**
 * The invisible characters that can lie about a line: the BiDi controls and
 * isolates, the zero-width junk other than the joiners that legally bind
 * text together, the soft hyphen, BOM and the tag characters. A trailing
 * RLO could otherwise make an escaped message read as something else on
 * screen, so they are dropped outright. What changes the text as rendered
 * survives: ZWJ (a family bound by it) and ZWNJ (Persian spelling), and a
 * flag's tag sequence (U+1F3F4, tag characters, U+E007F) kept as one unit
 * — those tags are what make the emoji. A tag outside such a sequence is
 * junk and goes with the rest. Line/paragraph separators and C0/C1
 * controls become one space each run: they cannot glue words either.
 */
const INVISIBLE_CHARS =
  /(\u{1F3F4}[\u{E0020}-\u{E007E}]{1,10}\u{E007F})|[\u00AD\u061C\u180E\u200B\u200E-\u200F\u202A-\u202E\u2060-\u2064\u2065\u2066-\u206F\uFEFF\uFFF9-\uFFFB\u{E0001}\u{E0020}-\u{E007F}]/gu
function controlSafe(text: string): string {
  return text
    .replace(INVISIBLE_CHARS, (match, flag: string | undefined) =>
      flag === undefined ? "" : match,
    )
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
}

/**
 * Every MarkdownV2 sigil (the set in
 * https://core.telegram.org/bots/api#markdownv2-style) gets its backslash,
 * so user text renders literally — never as emphasis, a link the author
 * picked, or a numbered list the product never wrote.
 */
function escapeMarkdownV2(text: string): string {
  return controlSafe(text).replace(/[\\_*[\]()~`>#+\-=|{}.!]/g, "\\$&")
}

/**
 * A URL placed inside a MarkdownV2 link: parentheses and the backslash are
 * the two characters the link syntax cannot carry, and whitespace or quotes
 * cannot survive an honest URL anyway. Percent-encoding (what `entityUrl`
 * applies to ids) is the escape mechanism here, so a URL that still carries
 * a raw sigil of the link syntax gets no link at all.
 */
function safeLinkUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  return /^https?:\/\/[A-Za-z0-9\-._~:/?#[\]!$&'+,;=%@]+$/.test(url)
    ? url
    : undefined
}

/**
 * `APP_URL` as the base of a canonical link, or undefined: HTTP(S) only, no
 * userinfo (credentials must never ride an outbound link), no backslash or
 * parentheses (the link syntax cannot carry them) and no fragment or query
 * — a base is an origin with an optional path, not a prepared link.
 */
function validatedAppUrl(appUrl: string | undefined): string | undefined {
  if (!appUrl) return undefined
  let parsed: URL
  try {
    parsed = new URL(appUrl)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined
  }
  if (parsed.username !== "" || parsed.password !== "") return undefined
  const base = parsed.href.replace(/\/+$/, "")
  if (base === "" || /[()\s\\'"#?]/.test(base)) return undefined
  return base
}

/** The event's stored payload, fail-closed through the storage allowlist. */
function storedPayload(type: string, payload: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return {}
  }
  return projectActivityPayloadForStorage(type, parsed)
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function uuidValue(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value : undefined
}

/**
 * The one readable source of a snippet for this event, in the delivery's
 * own workspace, or undefined. Each case names its exact source row and
 * binds it to the event (same workspace, same issue or same parent, not
 * deleted): a legacy event without the pinned id, a deleted comment, a
 * foreign id or a trashed record all answer with no snippet. Never "the
 * newest comment" — the id in the payload or nothing.
 */
async function readSnippet(
  db: AppDatabase,
  event: {
    issueDeletedAt: Date | null
    issueDescription: string | null
    issueId: string | null
    initiativeId: string | null
    payload: string
    projectId: string | null
    projectDeletedAt: Date | null
    type: string
    workspaceId: string
  },
): Promise<string | undefined> {
  const stored = storedPayload(event.type, event.payload)
  const workspaceId = event.workspaceId
  const plain = (body: string) => {
    // Sanitize first, then segment and cap: an invisible control is not
    // readable text and must not spend the snippet's grapheme budget (a
    // 300-control prefix would otherwise delete a whole legible snippet).
    // No read-time character cut: that is how an emoji gets split in half.
    const text = controlSafe(markdownToPlainText(body, body.length))
    return text === "" ? undefined : takeGraphemes(text, SNIPPET_MAX_GRAPHEMES)
  }
  switch (event.type) {
    case "issue.commented": {
      // The exact comment the event pinned, on the event's own issue. A
      // trashed issue takes its thread's snippet down with it, as it takes
      // the card: no title or snippet of a deleted element.
      const commentId = uuidValue(stored.commentId)
      if (!commentId || event.issueId === null) return undefined
      if (event.issueDeletedAt !== null) return undefined
      const [row] = await db
        .select({ body: comment.body })
        .from(comment)
        .where(
          and(
            eq(comment.id, commentId),
            eq(comment.workspaceId, workspaceId),
            eq(comment.issueId, event.issueId),
            isNull(comment.deletedAt),
          ),
        )
        .limit(1)
      return row ? plain(row.body) : undefined
    }
    case "issue.mentioned": {
      // The mention's own source (DJA-441 pins it): the comment that
      // mentioned, or the issue description that did.
      const sourceId = uuidValue(stored.sourceId)
      if (!sourceId || event.issueId === null) return undefined
      if (event.issueDeletedAt !== null) return undefined
      if (stored.source === "comment") {
        const [row] = await db
          .select({ body: comment.body })
          .from(comment)
          .where(
            and(
              eq(comment.id, sourceId),
              eq(comment.workspaceId, workspaceId),
              eq(comment.issueId, event.issueId),
              isNull(comment.deletedAt),
            ),
          )
          .limit(1)
        return row ? plain(row.body) : undefined
      }
      if (stored.source === "description" && sourceId === event.issueId) {
        // The description belongs to a trashed issue: no snippet.
        return event.issueDeletedAt === null && event.issueDescription
          ? plain(event.issueDescription)
          : undefined
      }
      return undefined
    }
    case "project.update_posted": {
      const updateId = uuidValue(stored.updateId)
      if (!updateId || event.projectDeletedAt !== null) {
        return undefined
      }
      const projectId = event.projectId
      if (projectId === null || projectId === undefined) return undefined
      const [row] = await db
        .select({ body: projectUpdate.body })
        .from(projectUpdate)
        .where(
          and(
            eq(projectUpdate.id, updateId),
            eq(projectUpdate.workspaceId, workspaceId),
            eq(projectUpdate.projectId, projectId),
          ),
        )
        .limit(1)
      return row ? plain(row.body) : undefined
    }
    case "initiative.update_posted": {
      const updateId = uuidValue(stored.updateId)
      if (!updateId || event.initiativeId === null) return undefined
      const [row] = await db
        .select({ body: initiativeUpdate.body })
        .from(initiativeUpdate)
        .where(
          and(
            eq(initiativeUpdate.id, updateId),
            eq(initiativeUpdate.workspaceId, workspaceId),
            eq(initiativeUpdate.initiativeId, event.initiativeId),
          ),
        )
        .limit(1)
      return row ? plain(row.body) : undefined
    }
    default:
      return undefined
  }
}

export interface TelegramMessage {
  /** MarkdownV2 text inside the adapter's 4096-char contract. */
  text: string
}

/**
 * The message text of one queued delivery, or null when there is nothing
 * safe to send: an unknown delivery, an event outside the delivery's
 * workspace, or a recipient who is no longer a member. A source that cannot
 * be read shrinks the message (generic line plus the workspace inbox link),
 * it never fails it; a hostile input produces the safe shape without ever
 * being quoted.
 */
export async function prepareTelegramMessage(
  db: AppDatabase,
  input: { appUrl?: string; deliveryId: string; locale?: string },
): Promise<TelegramMessage | null> {
  const locale: Locale =
    input.locale !== undefined && isLocale(input.locale)
      ? input.locale
      : fallbackLocale
  const t = createTranslate(() => locale)
  const [row] = await db
    .select({
      actorName: user.name,
      // The private references, confirmed exactly as the inbox confirms a
      // decision target (`notificationRows`): the row exists in this
      // workspace and is owned by this recipient, or the id names nothing.
      confirmedIntakeId: sql<
        string | null
      >`case when ${activityEvent.targetType} = 'intake' and exists (
        select 1 from ${intake}
        where ${intake.id} = ${activityEvent.targetId}
          and ${intake.workspaceId} = ${telegramDelivery.workspaceId}
          and ${intake.createdByUserId} = ${telegramDelivery.userId}
      ) then ${activityEvent.targetId} end`,
      confirmedRunId: sql<
        string | null
      >`case when ${activityEvent.type} = 'agent_draft.proposed' and exists (
        select 1 from ${agentRun}
        where ${agentRun.id} = ${activityEvent.targetId}
          and ${agentRun.workspaceId} = ${telegramDelivery.workspaceId}
          and ${agentRun.actorUserId} = ${telegramDelivery.userId}
      ) then ${activityEvent.targetId} end`,
      initiativeId: sql<
        string | null
      >`case when ${activityEvent.targetType} = 'initiative' then ${activityEvent.targetId} end`,
      initiativeName: initiative.name,
      issueDeletedAt: issue.deletedAt,
      issueDescription: issue.description,
      issueId: activityEvent.issueId,
      issueKey: issue.key,
      issueTitle: issue.title,
      projectId: sql<
        string | null
      >`case when ${activityEvent.targetType} = 'project' then ${activityEvent.targetId} end`,
      projectDeletedAt: project.deletedAt,
      projectName: project.name,
      payload: activityEvent.payload,
      slug: workspace.slug,
      targetId: activityEvent.targetId,
      targetType: activityEvent.targetType,
      type: activityEvent.type,
      workspaceId: telegramDelivery.workspaceId,
    })
    .from(telegramDelivery)
    .innerJoin(
      activityEvent,
      and(
        eq(activityEvent.id, telegramDelivery.eventId),
        eq(activityEvent.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    // The recipient must still be a member to be told anything.
    .innerJoin(
      workspaceMembership,
      and(
        eq(workspaceMembership.userId, telegramDelivery.userId),
        eq(workspaceMembership.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .innerJoin(workspace, eq(workspace.id, telegramDelivery.workspaceId))
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .leftJoin(
      issue,
      and(
        eq(issue.id, activityEvent.issueId),
        eq(issue.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .leftJoin(
      project,
      and(
        eq(activityEvent.targetType, "project"),
        eq(project.id, activityEvent.targetId),
        eq(project.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .leftJoin(
      initiative,
      and(
        eq(activityEvent.targetType, "initiative"),
        eq(initiative.id, activityEvent.targetId),
        eq(initiative.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .where(eq(telegramDelivery.id, input.deliveryId))
    .limit(1)
  if (!row) return null

  const snippet = await readSnippet(db, row)

  // --- the parts, each capped, cleaned of invisible controls, escaped -----
  const actorName =
    row.actorName === null || row.actorName === undefined
      ? null
      : takeGraphemes(controlSafe(row.actorName), ACTOR_MAX_GRAPHEMES)
  const headlineOf = (name: string | null) =>
    escapeMarkdownV2(
      `${activityActorLabel(row.type, name, t)} · ${t(activityKey(row.type))}`,
    )

  // The card: what the event is about, only while the record is readable.
  // A blank name (shape anomaly, not a product state) keeps the card out.
  let card: string | undefined
  let cardKind: EntityUrlKind | undefined
  let cardId: string | undefined
  const cardCandidates: Array<
    [string | undefined, EntityUrlKind, string | null]
  > = [
    [
      row.issueId !== null && row.issueDeletedAt === null
        ? `${row.issueKey} · ${takeGraphemes(
            controlSafe(row.issueTitle ?? ""),
            TITLE_MAX_GRAPHEMES,
          )}`
        : undefined,
      "issue",
      row.issueId,
    ],
    [
      row.projectId !== null && row.projectDeletedAt === null
        ? takeGraphemes(controlSafe(row.projectName ?? ""), TITLE_MAX_GRAPHEMES)
        : undefined,
      "project",
      row.projectId,
    ],
    [
      row.initiativeId !== null
        ? takeGraphemes(
            controlSafe(row.initiativeName ?? ""),
            TITLE_MAX_GRAPHEMES,
          )
        : undefined,
      "initiative",
      row.initiativeId,
    ],
  ]
  for (const [text, kind, id] of cardCandidates) {
    if (text !== undefined && id !== null && text.trim() !== "") {
      card = text
      cardKind = kind
      cardId = id
      break
    }
  }

  // --- the one link, canonical, from the app base and the workspace slug --
  const base = validatedAppUrl(input.appUrl)
  const slug =
    row.slug !== null &&
    row.slug !== undefined &&
    WORKSPACE_SLUG_PATTERN.test(row.slug)
      ? row.slug
      : undefined
  let linkUrl: string | undefined
  let linkLabel: string | undefined
  if (base !== undefined && slug !== undefined) {
    const appPath = (pathname: string, id?: string) =>
      withWorkspaceSlugPath(
        id === undefined ? pathname : `${pathname}/${encodeURIComponent(id)}`,
        slug,
      )
    if (cardKind !== undefined && cardId !== undefined) {
      // The card is the link's own text: the reader sees where they land.
      linkUrl = safeLinkUrl(entityUrl(base, cardKind, cardId, slug))
      linkLabel = card
    } else if (row.confirmedIntakeId !== null) {
      linkUrl = safeLinkUrl(
        `${base}${appPath("/intakes", row.confirmedIntakeId)}`,
      )
      linkLabel = t("nav.intakes")
    } else if (row.confirmedRunId !== null) {
      linkUrl = safeLinkUrl(
        `${base}${appPath("/assistant/runs", row.confirmedRunId)}`,
      )
      linkLabel = t("nav.assistant")
    } else {
      linkUrl = safeLinkUrl(`${base}${appPath("/inbox")}`)
      linkLabel = t("nav.inbox")
    }
  }

  // --- assembly: headline, card (as the link's text when there is one), ---
  // --- snippet. The budget is UTF-16 units measured after escaping, and a -
  // --- part enters only while its escaped line still fits: the text is    -
  // --- never cut inside a grapheme, an escape pair or the link. The       -
  // --- snippet gives up room first; the card drops its link before its   -
  // --- text, and loses its text before anything else. One grapheme of an  -
  // --- author's name can carry thousands of UTF-16 units (a profile       -
  // --- field has no product cap), so the name gives up its line before    -
  // --- the card gives up its link: the layouts are tried in order — the   -
  // --- real name with the linked card, the neutral actor label with the   -
  // --- linked card, the real name with the plain card, the neutral label  -
  // --- with the plain card. A card that fits in none of them steps        -
  // --- aside, the headline taking the neutral label when it alone would   -
  // --- cross the contract.                                               -
  const fullHeadline = headlineOf(actorName)
  const neutralHeadline = headlineOf(null)
  let text = fullHeadline.length > MESSAGE_MAX ? neutralHeadline : fullHeadline
  const fits = (line: string) => text.length + 1 + line.length <= MESSAGE_MAX
  if (card !== undefined) {
    const escaped = escapeMarkdownV2(card)
    const asLink =
      linkUrl !== undefined && linkLabel === card
        ? `[${escaped}](${linkUrl})`
        : undefined
    const layouts: Array<[string, string]> = []
    if (asLink !== undefined) {
      layouts.push([fullHeadline, asLink], [neutralHeadline, asLink])
    }
    layouts.push([fullHeadline, escaped], [neutralHeadline, escaped])
    const pick = layouts.find(
      ([headline, line]) => headline.length + 1 + line.length <= MESSAGE_MAX,
    )
    if (pick !== undefined) text = `${pick[0]}\n${pick[1]}`
  } else if (linkUrl !== undefined && linkLabel !== undefined) {
    // No readable record: the link carries a neutral product label instead
    // (never a title this recipient may not see).
    const line = `[${escapeMarkdownV2(linkLabel)}](${linkUrl})`
    if (fits(line)) text += `\n${line}`
  }
  if (snippet !== undefined) {
    // The overhead is everything already composed plus the joining newline.
    const overhead = text.length + 1
    let kept = escapeMarkdownV2(snippet)
    if (overhead + kept.length > MESSAGE_MAX) {
      kept = ""
      // Shrink by graphemes (never inside an escape pair or an emoji), in
      // descending steps, and keep the first candidate that fits.
      let count = SNIPPET_MAX_GRAPHEMES
      while (count > 0 && kept === "") {
        count = Math.max(0, count - Math.max(1, count >> 2))
        const candidate = escapeMarkdownV2(takeGraphemes(snippet, count))
        if (overhead + candidate.length <= MESSAGE_MAX) kept = candidate
      }
    }
    if (kept !== "") text += `\n${kept}`
  }
  if (text === "" || text.length > MESSAGE_MAX) return null
  return { text }
}
