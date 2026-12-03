import { and, eq, like } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import { addComment, createIssue } from "@/server/commands/issue"
import { setTelegramNotificationPreference } from "@/server/commands/notification-preference"
import { createProject } from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import {
  confirmTelegramConnection,
  startTelegramConnection,
} from "@/server/commands/telegram-connection"
import type { AppDatabase } from "@/server/commands/types"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  agentRun,
  comment,
  intake,
  issue,
  notification,
  telegramDelivery,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { prepareTelegramMessage } from "./message"

const now = new Date("2026-12-02T12:00:00Z")
const authSecret = "test-server-secret-0123456789abcdef-32"
const CHAT_ID = "6123456789"
const APP_URL = "https://cinzel.example"
const WORKSPACE_SLUG = "acme-engineering"

/**
 * Message composition (CIN-76): from a queued row alone (no inbox row), the
 * message carries event type, author, the readable card with its key, the
 * snippet of the exact source the event pins, and one canonical link. Every
 * unreadable or foreign source shrinks the message to the safe shape; the
 * text is MarkdownV2-safe whatever the data carries.
 */

interface Base {
  bruno: { actor: WorkspaceActor; userId: string }
  connectionId: string
  owner: { actor: WorkspaceActor; workspaceId: string }
  teamId: string
}

async function seedBase(db: AppDatabase): Promise<Base> {
  const owner = await seedOwner(db, { now })
  const bruno = await seedMember(db, {
    name: "Bruno",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const { code } = await startTelegramConnection(db, bruno.actor, { now })
  const confirmed = await confirmTelegramConnection(db, {
    authSecret,
    chatId: CHAT_ID,
    code,
    now,
  })
  return {
    bruno: { actor: bruno.actor, userId: bruno.userId },
    connectionId: confirmed.connectionId,
    owner: { actor: owner.actor, workspaceId: owner.workspaceId },
    teamId: owner.teamId,
  }
}

/** Queues a delivery for one event by hand (the fan-out wrote the real one). */
async function queue(
  db: AppDatabase,
  base: Base,
  eventId: string,
  userId = base.bruno.userId,
): Promise<string> {
  const id = generateId()
  await db.insert(telegramDelivery).values({
    authVersion: "v-test",
    connectionId: base.connectionId,
    createdAt: now,
    eventId,
    id,
    nextAttemptAt: now,
    userId,
    workspaceId: base.owner.workspaceId,
  })
  return id
}

/** A real comment event for `issueId`, queued for Bruno, via the fan-out. */
async function seedQueuedComment(
  db: AppDatabase,
  body: string,
): Promise<Base & { commentId: string; deliveryId: string; issueId: string }> {
  const base = await seedBase(db)
  await setTelegramNotificationPreference(db, base.bruno.actor, {
    enabled: true,
    event: "commented",
    now,
  })
  const created = await createIssue(db, {
    actor: base.bruno.actor,
    now,
    teamId: base.teamId,
    title: "Placa de rota",
  })
  const commented = await addComment(db, {
    actor: base.owner.actor,
    body,
    issueId: created.id,
    now,
  })
  const [row] = await db
    .select({ id: telegramDelivery.id })
    .from(telegramDelivery)
    .where(eq(telegramDelivery.eventId, await commentEventId(db)))
  return {
    ...base,
    commentId: commented.id,
    deliveryId: row?.id ?? "",
    issueId: created.id,
  }
}

async function commentEventId(db: AppDatabase): Promise<string> {
  const [event] = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.type, "issue.commented"))
  return event?.id ?? ""
}

/** Deletes Bruno's inbox rows so the message must stand on the queue row. */
async function dropInbox(db: AppDatabase, userId: string) {
  await db.delete(notification).where(eq(notification.userId, userId))
}

/**
 * A second real comment on the seeded issue (the fan-out queues it), then
 * the message of that delivery: the queue row is read through SQLite, not
 * built by hand, so length assertions run on the real composition path.
 */
async function renderCommentMessage(
  db: AppDatabase,
  seeded: Base & { issueId: string },
  body: string,
): Promise<string | undefined> {
  const added = await addComment(db, {
    actor: seeded.owner.actor,
    body,
    issueId: seeded.issueId,
    now,
  })
  const [row] = await db
    .select({ id: telegramDelivery.id })
    .from(telegramDelivery)
    .innerJoin(activityEvent, eq(activityEvent.id, telegramDelivery.eventId))
    .where(like(activityEvent.payload, `%${added.id}%`))
  if (!row) return undefined
  return (
    await prepareTelegramMessage(db, {
      appUrl: APP_URL,
      deliveryId: row.id,
    })
  )?.text
}

/* Invisible characters, by code point: the filter's contract is per point. */
const zwj = String.fromCodePoint(0x200d)
const zwnj = String.fromCodePoint(0x200c)
const zwsp = String.fromCodePoint(0x200b)
const rlo = String.fromCodePoint(0x202e)
const acute = String.fromCodePoint(0x301)
/** England's subdivision flag: black flag, five tags, terminator. */
const flag = String.fromCodePoint(
  0x1f3f4,
  0xe0067,
  0xe0062,
  0xe0065,
  0xe006e,
  0xe0067,
  0xe007f,
)
/** Tag characters with no flag before them: junk, not an emoji. */
const strayTag = String.fromCodePoint(0xe0061, 0xe007f)

describe("prepareTelegramMessage", () => {
  test("opt-in member without an inbox row gets type, author, card, link and the pinned snippet", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "primeiro trecho útil")
    await dropInbox(db, seeded.bruno.userId)
    // A later comment must not move the snippet: it is read by pinned id.
    await addComment(db, {
      actor: seeded.bruno.actor,
      body: "comentário posterior intruso",
      issueId: seeded.issueId,
      now,
    })

    const message = await prepareTelegramMessage(db, {
      appUrl: APP_URL,
      deliveryId: seeded.deliveryId,
    })
    expect(message).not.toBeNull()
    const text = message?.text ?? ""
    // Event type and author (pt-BR is the product default locale).
    expect(text).toContain("comentou")
    expect(text).toContain("Owner")
    // Card with the issue key, from the live row, not the payload.
    expect(text).toContain("PLA\\-1")
    expect(text).toContain("Placa de rota")
    // The snippet of the pinned comment, not of the newer one.
    expect(text).toContain("primeiro trecho")
    expect(text).not.toContain("intruso")
    // One canonical absolute link: the issue card, slug-prefixed.
    expect(text).toContain(
      `](${APP_URL}/${WORKSPACE_SLUG}/issues/${seeded.issueId})`,
    )
  })

  test("user text stays literal: every MarkdownV2 sigil is escaped", async () => {
    const db = createMemoryDb()
    // The comment body is Markdown: the link is already plain text by the
    // time the snippet escapes; the bracket pair comes from the Markdown
    // escape `\[C\]`, which the extractor keeps as a literal `[C]`.
    const seeded = await seedQueuedComment(
      db,
      "A*B \\[C\\](https://evil.example) D_E F~G H>I#J+K-L=M|N{O}P.Q!R`S",
    )
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    // The body never reaches the text unescaped.
    expect(text).not.toContain("A*B")
    expect(text).toContain("A\\*B")
    expect(text).toContain("D\\_E")
    expect(text).toContain("F\\~G")
    expect(text).toContain("P\\.Q\\!R")
    expect(text).toContain("N\\{O\\}P")
    expect(text).toContain("\\#J")
    expect(text).toContain("\\+K\\-L\\=M\\|N")
    // The author's own brackets stay text, never a link the author chose:
    // the message carries exactly one link entity, the card's.
    expect(text.match(/(?<!\\)\]\(https/g)).toHaveLength(1)
    expect(text).toContain("\\[C\\]")
  })

  test("truncation keeps grapheme clusters whole, including ZWJ families", async () => {
    const db = createMemoryDb()
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}"
    const seeded = await seedQueuedComment(db, family.repeat(400))
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    const snippet = text.split("\n").at(-1) ?? ""
    // Capped at 300 graphemes, every one of them a whole family: no lone
    // code point, no dangling ZWJ at the cut.
    expect(snippet).toBe(family.repeat(300))
    expect(snippet.endsWith("\u200D")).toBe(false)
  })

  test("invisible BiDi controls do not enter the message", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(
      db,
      "ok\u202Emascarado\u200B\uFEFF fim",
    )
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).not.toContain("\u202E")
    expect(text).not.toContain("\u200B")
    expect(text).toContain("okmascarado")
  })
  test("a deleted comment keeps the message useful but loses the snippet", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "ia sumir")
    await db
      .update(comment)
      .set({ deletedAt: now })
      .where(eq(comment.id, seeded.commentId))

    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).not.toContain("ia sumir")
    expect(text).toContain("comentou")
    expect(text).toContain("PLA\\-1 · Placa de rota")
    expect(text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/issues/${seeded.issueId})`,
    )
  })

  test("a trashed issue shows neither title nor snippet, only the generic line and the inbox link", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "segredo da lixeira")
    await db
      .update(issue)
      .set({ deletedAt: now })
      .where(eq(issue.id, seeded.issueId))

    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).not.toContain("segredo da lixeira")
    expect(text).not.toContain("Placa de rota")
    expect(text).not.toContain("PLA\\-1")
    expect(text).toContain("comentou")
    // The fallback points at the workspace inbox, and nothing else.
    expect(text).toContain(`[Inbox](${APP_URL}/${WORKSPACE_SLUG}/inbox)`)
  })

  test("a legacy event without a pinned comment id stays useful without a snippet", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const created = await createIssue(db, {
      actor: base.bruno.actor,
      now,
      teamId: base.teamId,
      title: "Legado",
    })
    const eventId = generateId()
    await db.insert(activityEvent).values({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: base.owner.actor.userId,
      createdAt: now,
      id: eventId,
      issueId: created.id,
      payload: "{}",
      targetId: created.id,
      targetType: "issue",
      type: "issue.commented",
      workspaceId: base.owner.workspaceId,
    })
    const deliveryId = await queue(db, base, eventId)

    const text = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).toContain("comentou")
    expect(text).toContain("PLA\\-1 · Legado")
    expect(text).toContain(
      `](${APP_URL}/${WORKSPACE_SLUG}/issues/${created.id})`,
    )
    expect(text.split("\n")).toHaveLength(2)
  })

  test("a comment id from another workspace is not readable", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    // A real comment, in a second workspace owned by someone else.
    const other = await seedOwner(db, {
      email: "other@cinzel.local",
      name: "Outro",
      now,
    })
    const otherIssue = await createIssue(db, {
      actor: other.actor,
      now,
      teamId: other.teamId,
      title: "Estrangeira",
    })
    const foreign = await addComment(db, {
      actor: other.actor,
      body: "texto do outro workspace",
      issueId: otherIssue.id,
      now,
    })
    const created = await createIssue(db, {
      actor: base.bruno.actor,
      now,
      teamId: base.teamId,
      title: "Local",
    })
    const eventId = generateId()
    await db.insert(activityEvent).values({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: base.owner.actor.userId,
      createdAt: now,
      id: eventId,
      issueId: created.id,
      payload: JSON.stringify({ commentId: foreign.id }),
      targetId: created.id,
      targetType: "issue",
      type: "issue.commented",
      workspaceId: base.owner.workspaceId,
    })
    const deliveryId = await queue(db, base, eventId)

    const text = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).not.toContain("texto do outro workspace")
    expect(text).toContain("PLA\\-1 · Local")
  })

  test("a comment on another issue of this workspace yields no snippet", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const eventIssue = await createIssue(db, {
      actor: base.bruno.actor,
      now,
      teamId: base.teamId,
      title: "Do evento",
    })
    const otherIssue = await createIssue(db, {
      actor: base.bruno.actor,
      now,
      teamId: base.teamId,
      title: "Vizinha",
    })
    const misplaced = await addComment(db, {
      actor: base.owner.actor,
      body: "comentário da issue errada",
      issueId: otherIssue.id,
      now,
    })
    const eventId = generateId()
    await db.insert(activityEvent).values({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: base.owner.actor.userId,
      createdAt: now,
      id: eventId,
      issueId: eventIssue.id,
      payload: JSON.stringify({ commentId: misplaced.id }),
      targetId: eventIssue.id,
      targetType: "issue",
      type: "issue.commented",
      workspaceId: base.owner.workspaceId,
    })
    const deliveryId = await queue(db, base, eventId)

    const text = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).not.toContain("comentário da issue errada")
    expect(text).toContain("Do evento")
  })

  test("a malformed payload cannot smuggle a snippet", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const created = await createIssue(db, {
      actor: base.bruno.actor,
      now,
      teamId: base.teamId,
      title: "Payload hostil",
    })
    const eventId = generateId()
    await db.insert(activityEvent).values({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: base.owner.actor.userId,
      createdAt: now,
      id: eventId,
      issueId: created.id,
      payload: JSON.stringify({
        commentId: "https://evil.example/../nota-uuid",
      }),
      targetId: created.id,
      targetType: "issue",
      type: "issue.commented",
      workspaceId: base.owner.workspaceId,
    })
    const deliveryId = await queue(db, base, eventId)
    const text = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId })
    )?.text
    expect(text?.split("\n")).toHaveLength(2)
  })

  test("an intake event links only the intake its recipient created", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const mine = await insertIntake(db, base, base.bruno.userId)
    const theirs = await insertIntake(db, base, base.owner.actor.userId)

    const mineId = await queue(
      db,
      base,
      await insertEvent(db, base, {
        payload: {},
        targetId: mine,
        targetType: "intake",
        type: "intake.clarification_requested",
      }),
    )
    const theirsId = await queue(
      db,
      base,
      await insertEvent(db, base, {
        payload: {},
        targetId: theirs,
        targetType: "intake",
        type: "intake.clarification_requested",
      }),
      // A different recipient sees neither of them: pass Bruno anyway to
      // prove the check is the intake's author, not the delivery's user.
    )
    const ownText = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId: mineId })
    )?.text
    expect(ownText).toContain(`(${APP_URL}/${WORKSPACE_SLUG}/intakes/${mine})`)
    expect(ownText).not.toContain("inbox")
    const otherText = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: theirsId,
      })
    )?.text
    expect(otherText).toContain(`(${APP_URL}/${WORKSPACE_SLUG}/inbox)`)
    expect(otherText).not.toContain(`/intakes/${theirs}`)
  })

  test("agent_draft.proposed links only a run audited to the recipient", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const mine = await insertRun(db, base, base.bruno.userId)
    const theirs = await insertRun(db, base, base.owner.actor.userId)
    // The real flow proposes a draft with the event; the projection only
    // sends while that draft still waits (CIN-140), so both runs carry a
    // pending draft and the check under test stays the authorship.
    await insertDraft(db, base, mine)
    await insertDraft(db, base, theirs)

    const mineId = await queue(
      db,
      base,
      await insertEvent(db, base, {
        payload: { draftId: generateId(), runId: mine },
        targetId: mine,
        targetType: "agent_run",
        type: "agent_draft.proposed",
      }),
    )
    const theirsId = await queue(
      db,
      base,
      await insertEvent(db, base, {
        payload: { draftId: generateId(), runId: theirs },
        targetId: theirs,
        targetType: "agent_run",
        type: "agent_draft.proposed",
      }),
    )
    const ownText = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId: mineId })
    )?.text
    expect(ownText).toContain("rascunho da IA")
    expect(ownText).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/assistant/runs/${mine})`,
    )
    const otherText = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: theirsId,
      })
    )?.text
    expect(otherText).toContain(`(${APP_URL}/${WORKSPACE_SLUG}/inbox)`)
    expect(otherText).not.toContain(`/assistant/runs/${theirs}`)
  })

  test("a project update reads its body through the pinned update id", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const created = await createProject(db, {
      actor: base.owner.actor,
      name: "Rota",
      now,
    })
    const update = await postProjectUpdate(db, {
      actor: base.owner.actor,
      body: "update no prazo, sem sustos",
      health: "on_track",
      now,
      projectId: created.id,
    })
    const [event] = await db
      .select({ id: activityEvent.id, payload: activityEvent.payload })
      .from(activityEvent)
      .where(eq(activityEvent.type, "project.update_posted"))
    expect(event).toBeDefined()
    if (!event) return
    const deliveryId = await queue(db, base, event.id)

    const text = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).toContain("update no prazo")
    expect(text).toContain("Rota")
    expect(text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/projects/${created.id})`,
    )
    // The update id is the one the event pins.
    expect(event.payload).toContain(update.id)
  })

  test("losing the membership returns null even with the queue row kept", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "destinatário saiu")
    await db
      .delete(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, seeded.bruno.userId),
          eq(workspaceMembership.workspaceId, seeded.owner.workspaceId),
        ),
      )
    await expect(
      prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      }),
    ).resolves.toBeNull()
  })

  test("an unknown delivery returns null", async () => {
    const db = createMemoryDb()
    await expect(
      prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId: "nope" }),
    ).resolves.toBeNull()
  })

  test("a hostile APP_URL loses the link but never the message or a credential", async () => {
    for (const appUrl of [
      "http://user:pass@host.test",
      "ftp://host.test",
      "not a url",
      "https://host.test/segredo(a)",
    ]) {
      const db = createMemoryDb()
      const seeded = await seedQueuedComment(db, "sem destino")
      const text = (
        await prepareTelegramMessage(db, {
          appUrl,
          deliveryId: seeded.deliveryId,
        })
      )?.text
      expect(text, appUrl).toBeDefined()
      if (!text) continue
      expect(text).not.toContain("http")
      expect(text).not.toContain("pass")
      // The safe shape stays: label, author, card, snippet.
      expect(text).toContain("comentou")
      expect(text).toContain("PLA\\-1")
      expect(text).toContain("sem destino")
    }
  })

  test("a trailing slash in APP_URL does not double the path", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "barra final")
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: `${APP_URL}/`,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toContain(`${APP_URL}/${WORKSPACE_SLUG}/issues/`)
    expect(text).not.toContain(`${APP_URL}//`)
  })

  test("locale: en uses the catalog, an unsupported tag falls back to pt-BR", async () => {
    const dbEn = createMemoryDb()
    const en = await seedQueuedComment(dbEn, "english run")
    const enText = (
      await prepareTelegramMessage(dbEn, {
        appUrl: APP_URL,
        deliveryId: en.deliveryId,
        locale: "en",
      })
    )?.text
    expect(enText).toContain("commented")

    const dbDe = createMemoryDb()
    const de = await seedQueuedComment(dbDe, "alemão cai no padrão")
    const deText = (
      await prepareTelegramMessage(dbDe, {
        appUrl: APP_URL,
        deliveryId: de.deliveryId,
        locale: "de",
      })
    )?.text
    expect(deText).toContain("comentou")
  })

  test("the composed text stays inside the adapter's 4096-char contract", async () => {
    const db = createMemoryDb()
    // A workspace name slug, a long hostile title and a maximal snippet.
    const seeded = await seedQueuedComment(db, "! ".repeat(2000))
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text.length).toBeLessThanOrEqual(4096)
    // Escaped pairs never break at the cut: no trailing lone backslash.
    expect(text.endsWith("\\")).toBe(false)
  })

  test("visible Unicode survives the filter: ZWNJ, a tag-sequence flag, a bound family", async () => {
    const cases: Array<[string, string]> = [
      // A subdivision flag is one emoji: its tags define it and must stay.
      [flag, flag],
      // ZWNJ is spelling in Persian (می‌روم), not invisible junk.
      [`می${zwnj}روم`, `می${zwnj}روم`],
      [`👩${zwj}👧`, `👩${zwj}👧`],
      // A flag inside a sentence survives; the BiDi overrides do not.
      [`ab${flag}cd`, `ab${flag}cd`],
      [`ab${rlo}cd`, "abcd"],
      [`ab${zwsp}cd`, "abcd"],
      // Tags outside a flag sequence are junk, like every other control.
      [`ab${strayTag}cd`, "abcd"],
    ]
    for (const [body, snippet] of cases) {
      const db = createMemoryDb()
      const seeded = await seedQueuedComment(db, body)
      const text = (
        await prepareTelegramMessage(db, {
          appUrl: APP_URL,
          deliveryId: seeded.deliveryId,
        })
      )?.text
      expect(text, body).toBeDefined()
      if (!text) continue
      expect(text.split("\n").at(-1)).toBe(snippet)
    }
  })

  test("invisible controls do not spend the snippet's grapheme budget", async () => {
    // A prefix of 300 overrides used to measure as a full snippet and
    // escape to nothing: the readable text vanished whole.
    const dbPrefix = createMemoryDb()
    const prefixed = await seedQueuedComment(
      dbPrefix,
      `${rlo.repeat(300)}Trecho legível`,
    )
    const prefixText = (
      await prepareTelegramMessage(dbPrefix, {
        appUrl: APP_URL,
        deliveryId: prefixed.deliveryId,
      })
    )?.text
    expect(prefixText?.split("\n").at(-1)).toBe("Trecho legível")

    // At the boundary the controls are not counted either: the 300th
    // grapheme of the kept snippet is a visible one, not a free-rider.
    const dbEdge = createMemoryDb()
    const edge = await seedQueuedComment(dbEdge, `${"x".repeat(299) + rlo}YZ`)
    const edgeText = (
      await prepareTelegramMessage(dbEdge, {
        appUrl: APP_URL,
        deliveryId: edge.deliveryId,
      })
    )?.text
    expect(edgeText?.split("\n").at(-1)).toBe(`${"x".repeat(299)}Y`)

    // A combining sequence at the boundary stays whole: it counts once.
    const dbComb = createMemoryDb()
    const comb = await seedQueuedComment(dbComb, `${"a".repeat(299)}e${acute}Z`)
    const combText = (
      await prepareTelegramMessage(dbComb, {
        appUrl: APP_URL,
        deliveryId: comb.deliveryId,
      })
    )?.text
    expect(combText?.split("\n").at(-1)).toBe(`${"a".repeat(299)}e${acute}`)
  })

  test("the 4096 contract is measured on the composed text: exactly 4096, then one unit past", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "x")
    const baseline = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(baseline).toBeDefined()
    if (!baseline) return
    // The baseline ends with "\nx": the rest is the fixed overhead, and one
    // cluster of N marks is one grapheme of N+1 UTF-16 units, so a single
    // cluster lands the message exactly on the adapter's ceiling.
    const budget = 4096 - (baseline.length - 2) - 1
    const full = `a${acute.repeat(budget - 1)}`
    const exact = await renderCommentMessage(db, seeded, full)
    expect(exact).toBeDefined()
    if (!exact) return
    expect(exact.length).toBe(4096)
    expect(exact.split("\n").at(-1)).toBe(full)
    expect(exact).toContain("PLA\\-1 · Placa de rota")
    expect(exact).toContain(
      `](${APP_URL}/${WORKSPACE_SLUG}/issues/${seeded.issueId})`,
    )

    // One unit past: the snippet cannot enter whole, and the grapheme
    // shrink keeps the largest whole-cluster prefix. 4097 never ships.
    const crossed = await renderCommentMessage(db, seeded, `${full}b`)
    expect(crossed).toBeDefined()
    if (!crossed) return
    expect(crossed.length).toBeLessThanOrEqual(4096)
    expect(crossed.split("\n").at(-1)).toBe(full)
    // The card and the link still fit, so they are kept.
    expect(crossed).toContain("PLA\\-1 · Placa de rota")
    expect(crossed).toContain(
      `](${APP_URL}/${WORKSPACE_SLUG}/issues/${seeded.issueId})`,
    )
  })

  test("one huge author cluster falls back to the neutral label and keeps the rest", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "trecho que fica")
    // A profile name is one grapheme of 4097 UTF-16 units: the actor line
    // alone would cross the contract and used to discard the whole message.
    await db
      .update(user)
      .set({ name: `A${acute.repeat(4096)}` })
      .where(eq(user.id, seeded.owner.actor.userId))
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).toContain("Alguém")
    expect(text).not.toContain("AAA")
    expect(text).toContain("PLA\\-1 · Placa de rota")
    expect(text).toContain("trecho que fica")
    expect(text).toContain(
      `](${APP_URL}/${WORKSPACE_SLUG}/issues/${seeded.issueId})`,
    )
    expect(text.length).toBeLessThanOrEqual(4096)
  })

  test("an author cluster that fits alone but eats the card's room keeps card and link", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "trecho que fica")
    // The named-author rendering fixes the headline frame: the name "Owner"
    // plus the escaped " · " and event label. A single cluster of K UTF-16
    // units (A + combining marks, no sigil, one grapheme) renders a
    // headline of K + frame units, so the name lands the author line on
    // exactly 4096: it fits the contract alone, yet leaves the card no room.
    const baseline = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(baseline).toBeDefined()
    if (!baseline) return
    const lines = baseline.split("\n")
    const frame = (lines[0]?.length ?? 0) - "Owner".length
    const link = `](${APP_URL}/${WORKSPACE_SLUG}/issues/${seeded.issueId})`
    expect(lines[1]).toContain(link)
    await db
      .update(user)
      .set({ name: `A${acute.repeat(4096 - frame - 1)}` })
      .where(eq(user.id, seeded.owner.actor.userId))

    const text = (
      await prepareTelegramMessage(db, {
        appUrl: APP_URL,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    // The author line gives up its name before the card loses its link:
    // the neutral label carries the same event, and card, link and the
    // whole snippet survive as whole lines.
    expect(text).toContain("Alguém")
    expect(text).not.toContain("AAA")
    expect(text).toContain("PLA\\-1 · Placa de rota")
    expect(text).toContain(link)
    expect(text.split("\n").at(-1)).toBe("trecho que fica")
    expect(text.length).toBeLessThanOrEqual(4096)
  })

  test("a huge URL and a huge author together keep the card as plain text", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "sem espaço para o link")
    // A name that fits the contract alone (4091 escaped units) cannot carry
    // even the plain card, and the link fits with neither author: the
    // neutral label still leaves the card's text and the snippet room.
    await db
      .update(user)
      .set({ name: `A${acute.repeat(4079)}` })
      .where(eq(user.id, seeded.owner.actor.userId))
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: `${APP_URL}/${"p".repeat(4060)}`,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).toContain("Alguém")
    expect(text).toContain("PLA\\-1 · Placa de rota")
    expect(text).not.toContain("](")
    expect(text).toContain("sem espaço para o link")
    expect(text.length).toBeLessThanOrEqual(4096)
  })

  test("a link that does not fit gives up its room; the card text and snippet stay", async () => {
    const db = createMemoryDb()
    const seeded = await seedQueuedComment(db, "sem espaço para o link")
    // A legitimate origin whose URL alone leaves no room for the link
    // syntax: the link is dropped whole, never cut inside it.
    const text = (
      await prepareTelegramMessage(db, {
        appUrl: `${APP_URL}/${"p".repeat(4060)}`,
        deliveryId: seeded.deliveryId,
      })
    )?.text
    expect(text).toBeDefined()
    if (!text) return
    expect(text).toContain("Placa de rota")
    expect(text).not.toContain("](")
    expect(text).toContain("sem espaço para o link")
    expect(text.length).toBeLessThanOrEqual(4096)
  })
})

/* fixtures ------------------------------------------------------------- */

async function insertIntake(
  db: AppDatabase,
  base: Base,
  createdByUserId: string,
): Promise<string> {
  const id = generateId()
  await db.insert(intake).values({
    context: "",
    createdAt: now,
    createdByUserId,
    expectedOutcome: "",
    id,
    origin: "human",
    status: "needs_info",
    updatedAt: now,
    teamId: base.teamId,
    title: "intake privada",
    workspaceId: base.owner.workspaceId,
  })
  return id
}

async function insertRun(
  db: AppDatabase,
  base: Base,
  actorUserId: string,
): Promise<string> {
  const id = generateId()
  await db.insert(agentRun).values({
    actorUserId,
    contextId: base.owner.workspaceId,
    contextType: "workspace",
    id,
    model: "test-model",
    prompt: "prompt",
    provider: "test",
    reviewStatus: "pending",
    startedAt: now,
    status: "succeeded",
    workspaceId: base.owner.workspaceId,
  })
  return id
}

/** A draft on the run, pending by default: the decision that waits. */
async function insertDraft(
  db: AppDatabase,
  base: Base,
  runId: string,
  status: string = "pending",
): Promise<string> {
  const id = generateId()
  await db.insert(agentDraft).values({
    createdAt: now,
    id,
    kind: "artifact.create",
    payload: JSON.stringify({ bodyMarkdown: "# x", kind: "spec", title: "x" }),
    runId,
    status,
    targetId: null,
    targetType: null,
    workspaceId: base.owner.workspaceId,
  })
  return id
}

/** An overdue project led by `leadUserId` whose cycle started at `cycleAt`. */
async function insertOverdueProject(
  db: AppDatabase,
  base: Base,
  leadUserId: string,
  cycleAt: Date,
): Promise<string> {
  const created = await createProject(db, {
    actor: base.owner.actor,
    leadUserId,
    name: "Rota semanal",
    now: cycleAt,
  })
  await postProjectUpdate(db, {
    actor: base.owner.actor,
    body: "Ciclo aberto.",
    health: "on_track",
    now: cycleAt,
    projectId: created.id,
  })
  return created.id
}

/** A `project.update_overdue` event for that cycle, as the cron writes it. */
async function insertOverdueEvent(
  db: AppDatabase,
  base: Base,
  projectId: string,
  cycleAt: Date,
  recipientUserId: string,
): Promise<string> {
  return insertEvent(db, base, {
    payload: { cycleKey: String(cycleAt.getTime()), recipientUserId },
    targetId: projectId,
    targetType: "project",
    type: "project.update_overdue",
  })
}

async function insertEvent(
  db: AppDatabase,
  base: Base,
  input: {
    payload: unknown
    targetId: string
    targetType: string
    type: string
  },
): Promise<string> {
  const id = generateId()
  await db.insert(activityEvent).values({
    actorCredentialId: null,
    actorKind: "ai_agent",
    actorUserId: null,
    createdAt: now,
    id,
    issueId: null,
    payload: JSON.stringify(input.payload),
    targetId: input.targetId,
    targetType: input.targetType,
    type: input.type,
    workspaceId: base.owner.workspaceId,
  })
  return id
}

/**
 * CIN-140: link and content checks for the three pending-decision kinds
 * (eligibility of the occurrence is the consumer's resolver re-check,
 * proven in `deliver.test.ts` and `telegram-delivery.test.ts`). Fixtures
 * mirror the real writing commands: a pending draft under the run, an
 * intake whose latest question is unanswered, an overdue cycle standing.
 */
describe("decision notices project their canonical link (CIN-140)", () => {
  test("the overdue notice links the project while its cycle stands", async () => {
    const db = createMemoryDb()
    const base = await seedBase(db)
    const projectId = await insertOverdueProject(
      db,
      base,
      base.bruno.userId,
      now,
    )
    const deliveryId = await queue(
      db,
      base,
      await insertOverdueEvent(db, base, projectId, now, base.bruno.userId),
    )
    const text = (
      await prepareTelegramMessage(db, { appUrl: APP_URL, deliveryId })
    )?.text
    expect(text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/projects/${projectId})`,
    )
  })
})
