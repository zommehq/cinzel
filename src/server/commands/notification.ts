import {
  and,
  desc,
  eq,
  isNull,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import type { IssueSubscriptionState } from "@/lib/issue-subscription-fields"
import {
  channelNotificationPreferenceKey,
  type NotificationChannel,
  notificationActivityTypes,
  notificationEvents,
  notificationPreferenceKey,
  notificationPreferenceOff,
  notificationPreferenceOn,
} from "@/lib/notification-fields"
import {
  activityEvent,
  agentRun,
  comment,
  initiative,
  intake,
  issue,
  issueSubscription,
  notification,
  project,
  telegramConnection,
  telegramDelivery,
  user,
  userPreference,
  workspaceMembership,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import { projectActivityPayload } from "./activity-payload"
import type { WorkspaceActor } from "./actor"
import { telegramDecisionSuspended } from "./telegram-delivery"
import type { AppDatabase } from "./types"
import { webhookFanOut } from "./webhook"

export const notificationListMax = 100
/** Ids one mark/delete call may name; matches the server-function validator. */
export const notificationIdsMax = 100
/**
 * Rows kept per recipient and workspace. The fan-out prunes beyond it in the
 * same batch (oldest first, read or not: a cap that spared unread rows would
 * be no cap against a flood of unread ones), so an inbox can never grow past
 * it whatever a writer does with hundreds of issues.
 */
export const notificationsPerUserMax = 500

/**
 * Pending rows kept per Telegram link, the private-chat counterpart of
 * `webhookPendingCap` (same value, separate backlog): a link whose queue is
 * that deep stops taking new rows, in-batch rows included, so a fan-out can
 * never grow a queue a consumer is not draining.
 *
 * Admission uses two limits (F1): pending rows the worker can act on — those
 * without a reversible `decision_suspended` park — count toward this
 * limit, and every pending row counts toward a hard total ceiling of twice
 * it. A parked suspension is not backlog the consumer is failing to drain
 * (the sweep, not the due scan, owns it), so suspensions never hold the
 * actionable quota: a link whose parks alone reached the per-kind ceiling
 * still admits new alerts of any category, and retention stays reversible
 * but bounded because the parks count toward the total. Admission requires
 * room under both limits, as does the overdue re-offer's candidate query.
 */
export const telegramPendingCap = 1000

/**
 * A v4 UUID minted by SQLite, one per recipient row the fan-out creates.
 * (Same expression as `membership.ts`; hoist when a third caller appears.)
 */
const sqlRandomUuid = sql.raw(
  "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))",
)

/** The event alias the `events` predicate of `notificationFanOut` sees. */
export const fanOutEvent = alias(activityEvent, "e")

/**
 * User ids in the implicit S11 issue audience: assignee, creator, and
 * comment authors. Correlated on `issueId` / `workspaceId` (an event's
 * issue, or the issue row itself). Explicit choices (`issue_subscription`)
 * are applied on top by `issueAudienceUserIds`.
 */
export function issueImplicitAudienceUserIds(ref: {
  issueId: SQLWrapper
  workspaceId: SQLWrapper
}): SQL {
  return sql`select i.assigneeUserId as userId from ${issue} as i where i.id = ${ref.issueId} and i.workspaceId = ${ref.workspaceId} union select i.createdByUserId from ${issue} as i where i.id = ${ref.issueId} and i.workspaceId = ${ref.workspaceId} union select c.authorUserId from ${comment} as c where c.issueId = ${ref.issueId} and c.workspaceId = ${ref.workspaceId}`
}

/** User ids that stored `state` for the issue (DJA-442). */
export function issueSubscriptionUserIds(
  ref: { issueId: SQLWrapper; workspaceId: SQLWrapper },
  state: IssueSubscriptionState,
): SQL {
  return sql`select s.userId from ${issueSubscription} as s where s.issueId = ${ref.issueId} and s.workspaceId = ${ref.workspaceId} and s.state = ${state}`
}

/**
 * User ids in the effective issue audience (DJA-442): the implicit one
 * (`issueImplicitAudienceUserIds`) plus whoever is `watching`, minus
 * whoever is `ignoring` (silencing wins over every implicit link). Callers
 * still filter by current membership and drop the actor. Project leads
 * and initiative owners are not in this set — fan-out adds those only for
 * project and initiative events.
 *
 * The silenced set is removed by one `except` over the whole union, so it
 * is read once per issue. A `not in` correlated with each audience row read
 * the issue's subscriptions again for every row: work grew with watchers².
 * The compound sits in a derived table, so a caller that appends `union …`
 * does not fall under the `except`.
 */
export function issueAudienceUserIds(ref: {
  issueId: SQLWrapper
  workspaceId: SQLWrapper
}): SQL {
  return sql`select a.userId from (
    ${issueImplicitAudienceUserIds(ref)}
    union ${issueSubscriptionUserIds(ref, "watching")}
    except ${issueSubscriptionUserIds(ref, "ignoring")}
  ) as a where a.userId is not null`
}

/**
 * Lead of the project identified by `projectId` in `workspaceId`. Fan-out
 * passes the project event's target; the subscribed filter passes the
 * issue's own `projectId` (BR-PAR-036). A null id matches nothing.
 */
export function issueProjectLeadUserIds(ref: {
  projectId: SQLWrapper
  workspaceId: SQLWrapper
}): SQL {
  return sql`select p.leadUserId from ${project} as p where p.id = ${ref.projectId} and p.workspaceId = ${ref.workspaceId}`
}

/**
 * The statements that turn a set of activity events into inbox rows, meant
 * to sit in the same batch as the events (after them, and after the change
 * they describe, so the recipients are read from the state the batch
 * leaves). `events` selects the batch's own rows of `activity_event` (alias
 * `e`): one id for a claim, or a correlated predicate for a mass write.
 *
 * One `INSERT … SELECT` joining those events with the current membership:
 * recipients are the issue's effective audience (`issueAudienceUserIds`:
 * its assignee, its creator, everyone who commented on it and whoever
 * watches it, minus whoever silenced it), the lead of the project of a project event, or the owner
 * of the initiative of an initiative event, minus the actor, and only while
 * they are still members. A recipient who stored
 * `notification.<event> = "off"` for that activity type
 * (`notificationActivityTypes`) is left out; no row means on, and types
 * outside the map still notify. That check is a `not exists` inside this
 * insert, so the batch stays two statements. Mention events never go
 * through here (`mentionFanOut` owns their recipients), and a member whose
 * mention of the same write already landed is skipped (`notMentionedBy`).
 * Membership is unique per
 * user, so rows are deduplicated by construction; the `(activityEventId,
 * userId)` index keeps that true whatever wrote them. Nothing lands for an
 * event that did not (a lost claim). The second statement enforces
 * `notificationsPerUserMax` for exactly the recipients this batch touched.
 *
 * The third statement queues the workspace's webhook deliveries for the
 * same events (`webhookFanOut`), so every emitter that notifies also feeds
 * the webhook outbox in its own transaction. The fourth queues the
 * Telegram counterpart (`telegramDeliveryInsert`): the same audience on the
 * member's own per-event opt-in, independent of the inbox preference, so a
 * member may be reached on either channel, both or neither. Spread
 * `statements` (all four, in order) rather than picking fields, so a new
 * emitter cannot forget one.
 */
export function notificationFanOut(
  db: AppDatabase,
  input: {
    actor: Pick<WorkspaceActor, "userId" | "workspaceId">
    events: SQL
    now: Date
  },
) {
  const workspaceId = input.actor.workspaceId
  const recipients = sql`${workspaceMembership.userId} in (
    ${issueAudienceUserIds({
      issueId: fanOutEvent.issueId,
      workspaceId: fanOutEvent.workspaceId,
    })}
    union select p.leadUserId from ${project} as p
      where ${fanOutEvent.targetType} = 'project' and p.id = ${fanOutEvent.targetId} and p.workspaceId = ${fanOutEvent.workspaceId}
    union select ini.ownerUserId from ${initiative} as ini
      where ${fanOutEvent.targetType} = 'initiative' and ini.id = ${fanOutEvent.targetId} and ini.workspaceId = ${fanOutEvent.workspaceId}
  )`
  // Column order follows the table definition (`insert().select()` maps positionally).
  const insert = db.insert(notification).select(
    sql`select ${fanOutEvent.id}, ${input.now.getTime()}, ${sqlRandomUuid}, ${fanOutEvent.issueId}, null, ${workspaceMembership.userId}, ${fanOutEvent.workspaceId}
      from ${activityEvent} as ${fanOutEvent}
      join ${workspaceMembership} on ${workspaceMembership.workspaceId} = ${fanOutEvent.workspaceId}
      where ${fanOutEvent.workspaceId} = ${workspaceId}
        and (${input.events})
        and ${fanOutEvent.type} <> ${mentionActivityType}
        and ${workspaceMembership.userId} <> ${input.actor.userId}
        and ${recipients}
        and ${notMentionedBy(fanOutEvent)}
        and ${preferenceNotOff()}`,
  )
  const prune = pruneRecipients(db, workspaceId, input.events)
  const webhooks = webhookFanOut(db, {
    events: input.events,
    now: input.now,
    workspaceId,
  })
  const telegram = telegramDeliveryInsert(db, {
    audience: sql`${recipients} and ${fanOutEvent.type} <> ${mentionActivityType}`,
    events: input.events,
    excludeActor: sql`${workspaceMembership.userId} <> ${input.actor.userId}`,
    now: input.now,
    suppressMentions: true,
    workspaceId,
  })
  return {
    insert,
    prune,
    /** Inbox insert, inbox prune, webhook outbox and Telegram queue, in batch order. */
    statements: [insert, prune, webhooks, telegram] as const,
    telegram,
    webhooks,
  }
}

/** Activity type of a mention (DJA-441); its inbox rows come from `mentionFanOut`. */
export const mentionActivityType = "issue.mentioned"

/** Activity types whose audience a mention of the same write replaces. */
const mentionSourceTypes = ["issue.commented", "issue.description_changed"]

/**
 * The recipient did not already get the mention of the same write: a
 * mention event points at the event of its write through
 * `payload.sourceEventId`, and its inbox rows land earlier in the batch
 * (`mentionFanOut`), so one comment or description change gives a
 * mentioned member of the audience the mention instead of the plain
 * event. A mention the recipient's preference cut leaves no row, and the
 * plain event then still reaches them.
 */
function notMentionedBy(event: typeof fanOutEvent): SQL {
  return sql`(${event.type} not in (${sql.join(
    mentionSourceTypes.map((type) => sql`${type}`),
    sql`, `,
  )}) or not exists (
    select 1 from ${notification} as mn
    join ${activityEvent} as me on me.id = mn.activityEventId
    where mn.workspaceId = ${event.workspaceId}
      and mn.userId = ${workspaceMembership.userId}
      and me.type = ${mentionActivityType}
      and me.issueId = ${event.issueId}
      and json_extract(me.payload, '$.sourceEventId') = ${event.id}
  ))`
}

/** The recipient has not stored `notification.<event> = "off"` for the event's type. */
function preferenceNotOff(): SQL {
  return sql`not exists (
    select 1 from ${userPreference}
    where ${userPreference.userId} = ${workspaceMembership.userId}
      and ${userPreference.workspaceId} = ${fanOutEvent.workspaceId}
      and ${userPreference.value} = ${notificationPreferenceOff}
      and ${userPreference.key} = ${notificationPreferenceKeySql()}
  )`
}

/**
 * Newest `notificationsPerUserMax` per (workspace, recipient) survive; only
 * the recipients of `events` are ranked, so the cost follows the fan-out.
 */
function pruneRecipients(db: AppDatabase, workspaceId: string, events: SQL) {
  return db.delete(notification).where(
    sql`${notification.id} in (
      select ranked.id from (
        select n.id, row_number() over (
          partition by n.userId order by n.createdAt desc, n.rowid desc
        ) as rank
        from ${notification} as n
        where n.workspaceId = ${workspaceId} and n.userId in (
          select r.userId from ${notification} as r
          join ${activityEvent} as ${fanOutEvent} on ${fanOutEvent.id} = r.activityEventId
          where r.workspaceId = ${workspaceId} and (${events})
        )
      ) as ranked where ranked.rank > ${notificationsPerUserMax}
    )`,
  )
}

/**
 * The members one mention write notifies, as a `select userId`: the
 * `candidates` that are members of the workspace when the batch runs,
 * minus the actor, anyone who turned `notification.mentioned` off, and
 * anyone an earlier `issue.mentioned` of the same source already lists in
 * its `userIds` (DJA-441: one notification per person and per comment or
 * description, whatever the edits). The source is the comment (its id) or
 * the issue description (the issue id). Read inside the write's batch, so
 * of two concurrent writes the later one sees the earlier one's event; the
 * inbox rows play no part (they can be read, deleted or pruned).
 */
export function mentionRecipients(input: {
  actor: Pick<WorkspaceActor, "userId" | "workspaceId">
  candidates: readonly string[]
  issueId: string
  source: "comment" | "description"
  sourceId: string
}): SQL {
  const workspaceId = input.actor.workspaceId
  return sql`select mm.userId from ${workspaceMembership} as mm
    where mm.workspaceId = ${workspaceId}
      and mm.userId <> ${input.actor.userId}
      and mm.userId in (select value from json_each(${JSON.stringify(input.candidates)}))
      and not exists (
        select 1 from ${userPreference} as up
        where up.userId = mm.userId
          and up.workspaceId = ${workspaceId}
          and up.value = ${notificationPreferenceOff}
          and up.key = ${notificationPreferenceKey("mentioned")}
      )
      and not exists (
        select 1 from ${activityEvent} as pe
        where pe.workspaceId = ${workspaceId}
          and pe.issueId = ${input.issueId}
          and pe.type = ${mentionActivityType}
          and json_extract(pe.payload, '$.source') = ${input.source}
          and json_extract(pe.payload, '$.sourceId') = ${input.sourceId}
          and ${listsUser(sql`pe.payload`, sql`mm.userId`)}
      )`
}

/** The mention event `payload` lists `userId` in its `userIds` (comma-separated). */
function listsUser(payload: SQL, userId: SQLWrapper): SQL {
  return sql`instr(',' || coalesce(json_extract(${payload}, '$.userIds'), '') || ',', ',' || ${userId} || ',') > 0`
}

/**
 * The inbox rows of one `issue.mentioned` event, for the batch that writes
 * it (after the event, before the fan-out of the write's own event, so
 * `notMentionedBy` sees them). Recipients are the event's own
 * `payload.userIds` (`mentionRecipients` chose them in the same batch)
 * that are still members, minus the actor and anyone who turned
 * `notification.mentioned` off. The issue's audience is not involved: a
 * mention reaches a member who does not follow the card, and one who
 * silenced it (DJA-442: like GitHub, a direct mention still arrives). Nothing lands
 * when the event did not (a lost claim, or nobody left to notify). The
 * second statement is the retention prune. The third is the Telegram
 * counterpart: the same event's recipients on their own `telegram.mentioned`
 * opt-in, queued before the write's own fan-out so that fan-out's
 * channel-side mention suppression sees this row (one notice per person and
 * per action, per channel).
 */
export function mentionFanOut(
  db: AppDatabase,
  input: {
    actor: Pick<WorkspaceActor, "userId" | "workspaceId">
    eventId: string
    now: Date
  },
) {
  const workspaceId = input.actor.workspaceId
  const events = eq(fanOutEvent.id, input.eventId)
  const insert = db.insert(notification).select(
    sql`select ${fanOutEvent.id}, ${input.now.getTime()}, ${sqlRandomUuid}, ${fanOutEvent.issueId}, null, ${workspaceMembership.userId}, ${fanOutEvent.workspaceId}
      from ${activityEvent} as ${fanOutEvent}
      join ${workspaceMembership} on ${workspaceMembership.workspaceId} = ${fanOutEvent.workspaceId}
      where ${fanOutEvent.workspaceId} = ${workspaceId}
        and ${events}
        and ${fanOutEvent.type} = ${mentionActivityType}
        and ${workspaceMembership.userId} <> ${input.actor.userId}
        and ${listsUser(sql`${fanOutEvent.payload}`, workspaceMembership.userId)}
        and ${preferenceNotOff()}`,
  )
  const telegram = telegramDeliveryInsert(db, {
    audience: listsUser(
      sql`${fanOutEvent.payload}`,
      workspaceMembership.userId,
    ),
    events,
    excludeActor: sql`${workspaceMembership.userId} <> ${input.actor.userId}`,
    now: input.now,
    suppressMentions: false,
    workspaceId,
  })
  return {
    insert,
    /** Inbox insert, retention prune and Telegram queue, in batch order. */
    statements: [
      insert,
      pruneRecipients(db, workspaceId, events),
      telegram,
    ] as const,
  }
}

/**
 * `notification.<event>` for a gated activity type, else null. A null key
 * matches no preference row, so the recipient is kept.
 */
function notificationPreferenceKeySql(): SQL {
  return preferenceKeyCaseSql(fanOutEvent.type, "inbox")
}

/**
 * The channel preference key of the event type, as a CASE over the shared
 * activity-type map, else null. An event with no category in the channel's
 * switches has no key: the inbox keeps it (no `off` row matches), Telegram
 * drops it (no `on` row matches). `eventType` is the activity-type column
 * the caller reads (`fanOutEvent.type`, or the delivery's event).
 */
export function preferenceKeyCaseSql(
  eventType: SQLWrapper,
  channel: NotificationChannel,
): SQL {
  const branches: SQL[] = []
  for (const event of notificationEvents) {
    for (const activityType of notificationActivityTypes[event]) {
      branches.push(
        sql`when ${activityType} then ${channelNotificationPreferenceKey(
          channel,
          event,
        )}`,
      )
    }
  }
  return sql`(case ${eventType} ${sql.join(branches, sql` `)} else null end)`
}

/**
 * The recipient took Telegram into for the event: an explicit
 * `telegram.<event> = "on"` row for this workspace. Telegram is opt-in per
 * event and independent of the inbox preference: absent, `off` or an event
 * with no channel category all keep the delivery out.
 */
function telegramOptedIn(event: typeof fanOutEvent): SQL {
  return sql`exists (
    select 1 from ${userPreference}
    where ${userPreference.userId} = ${workspaceMembership.userId}
      and ${userPreference.workspaceId} = ${event.workspaceId}
      and ${userPreference.value} = ${notificationPreferenceOn}
      and ${userPreference.key} = ${preferenceKeyCaseSql(event.type, "telegram")}
  )`
}

/**
 * The Telegram counterpart of `notMentionedBy`: a mention of the same write
 * that reached this person's Telegram queue replaces the plain event there
 * too (deduplication per action on the channel itself). A mention the
 * recipient's Telegram opt-in left out lands no queue row, so the plain
 * Telegram delivery still goes when its own event is on.
 */
function notTelegramMentionedBy(event: typeof fanOutEvent): SQL {
  return sql`(${event.type} not in (${sql.join(
    mentionSourceTypes.map((type) => sql`${type}`),
    sql`, `,
  )}) or not exists (
    select 1 from ${telegramDelivery} as td
    join ${activityEvent} as me on me.id = td.eventId
    where td.workspaceId = ${event.workspaceId}
      and td.userId = ${workspaceMembership.userId}
      and me.type = ${mentionActivityType}
      and me.issueId = ${event.issueId}
      and json_extract(me.payload, '$.sourceEventId') = ${event.id}
  ))`
}

/**
 * The statement that queues Telegram deliveries for a set of activity
 * events, the private-chat counterpart of `webhookFanOut`: one `INSERT …
 * SELECT` joining the events with the workspace's memberships and each
 * member's confirmed link (`chatIdCipher` and `authVersion` set — a pending
 * code is not a delivery target). On top of the caller's audience and actor
 * rules: the member took this event's category into on (`telegramOptedIn`,
 * independent of the inbox), and — for audience fan-out — no mention of the
 * same write already reached their queue (`notTelegramMentionedBy`). One
 * row per (link, event): the unique index keeps replays no-ops, and the
 * replay guard keeps a replay from taking backlog room under the
 * `telegramPendingCap`, counted bounded per link the same way the webhook
 * cap counts per webhook — split into the actionable and the parked-
 * suspension quota described on `telegramPendingCap`. Captured with the
 * row: the link id and the
 * authorization version current when written — the consumer revalidates
 * both, so a rotated or withdrawn link makes the row ineligible instead of
 * re-pointed. No chat id, ciphertext, payload or message text lands here.
 */
function telegramDeliveryInsert(
  db: AppDatabase,
  input: {
    /** Boolean predicate narrowing the member to the event's audience. */
    audience: SQL
    events: SQL
    /** Boolean predicate removing the actor's own row (per fan-out rules). */
    excludeActor: SQL
    now: Date
    /** Apply the mention-of-the-same-write suppression (audience fan-out). */
    suppressMentions: boolean
    workspaceId: string
  },
) {
  const now = input.now.getTime()
  // Column order follows the table definition (`insert().select()` maps positionally).
  // The per-link cap holds for a whole batch: the inner select numbers each
  // link's new rows (rows already queued for the same event excluded, so a
  // replay takes no room) and the outer one keeps only what fits under the
  // cap; the counts read the pending partial index, at most `cap` entries
  // for the actionable count and `2 × cap` for the total. The split (F1):
  // `pending` counts only rows the due scan can act on — a row parked under
  // `decision_suspended` waits for the sweep, not for the consumer, and may
  // not hold the actionable quota, so a wall of parks never blocks another
  // category's alert — while every pending row counts toward `total`, whose
  // hard ceiling (twice the cap) bounds the reversible retention. The
  // overdue re-offer's pre-selection applies the same criterion.
  return db
    .insert(telegramDelivery)
    .select(
      sql`select 0, c.authVersion, c.connectionId, ${now}, null, c.eventId, ${sqlRandomUuid}, null, null, null, ${now}, 'pending', c.userId, c.workspaceId
        from (
          select ${fanOutEvent.id} as eventId,
            tc.authVersion as authVersion,
            tc.id as connectionId,
            ${workspaceMembership.userId} as userId,
            ${fanOutEvent.workspaceId} as workspaceId,
            row_number() over (partition by tc.id order by ${fanOutEvent.createdAt}, ${fanOutEvent.id}) as rank,
            (select count(*) from (select 1 from ${telegramDelivery} as q where q.connectionId = tc.id and q.status = 'pending' and (q.lastError is null or q.lastError != ${telegramDecisionSuspended}) limit ${telegramPendingCap})) as pending,
            (select count(*) from (select 1 from ${telegramDelivery} as q where q.connectionId = tc.id and q.status = 'pending' limit ${telegramPendingCap} * 2)) as total
          from ${activityEvent} as ${fanOutEvent}
          join ${workspaceMembership} on ${workspaceMembership.workspaceId} = ${fanOutEvent.workspaceId}
          join ${telegramConnection} as tc on tc.userId = ${workspaceMembership.userId} and tc.workspaceId = ${fanOutEvent.workspaceId} and tc.chatIdCipher is not null and tc.authVersion is not null
          where ${fanOutEvent.workspaceId} = ${input.workspaceId}
            and (${input.events})
            and (${input.audience})
            and (${input.excludeActor})
            and ${telegramOptedIn(fanOutEvent)}
            ${input.suppressMentions ? sql`and ${notTelegramMentionedBy(fanOutEvent)}` : sql``}
            and not exists (
              select 1 from ${telegramDelivery} as x
              where x.connectionId = tc.id and x.eventId = ${fanOutEvent.id}
            )
        ) as c
        where c.rank <= ${telegramPendingCap} - c.pending
          and c.rank <= ${telegramPendingCap} * 2 - c.total`,
    )
    .onConflictDoNothing()
}

/** `notificationFanOut` for one event known by id. */
export function notificationFanOutForEvent(
  db: AppDatabase,
  input: {
    actor: Pick<WorkspaceActor, "userId" | "workspaceId">
    eventId: string
    now: Date
  },
) {
  return notificationFanOut(db, {
    actor: input.actor,
    events: eq(fanOutEvent.id, input.eventId),
    now: input.now,
  })
}

/**
 * Inbox fan-out for events whose recipients are named per event instead of
 * by the issue audience (`notificationFanOut`): CIN-133's pending-decision
 * notices go to one correlated person — the member who requested a draft's
 * run, the creator of an intake awaiting an answer, the lead of a project
 * overdue for an update. `recipients` is a `select userId` correlated with
 * the event alias (`fanOutEvent`), read inside the batch, so the person
 * who is a member when the write lands is the one notified; a lost claim
 * (no event row) notifies nobody. Like the audience fan-out: the recipient
 * must be a current member, a stored `off` preference (`notificationActivityTypes`)
 * silences them, and the actor's own write does not notify the actor —
 * except for `ai_agent` events, where `actorUserId` only names the human
 * the agent ran for, and that human is exactly the audience. No webhook
 * outbox: these types are inbox notices, not integration events. The
 * `notificationsPerUserMax` prune for the touched recipients is the second
 * statement, and the Telegram counterpart — the same recipients on their
 * own per-event opt-in — is the third; spread `statements`.
 */
export function directedNotificationFanOut(
  db: AppDatabase,
  input: {
    events: SQL
    now: Date
    recipients: SQL
    workspaceId: string
  },
) {
  // Column order follows the table definition (`insert().select()` maps positionally).
  const insert = db.insert(notification).select(
    sql`select ${fanOutEvent.id}, ${input.now.getTime()}, ${sqlRandomUuid}, ${fanOutEvent.issueId}, null, ${workspaceMembership.userId}, ${fanOutEvent.workspaceId}
      from ${activityEvent} as ${fanOutEvent}
      join ${workspaceMembership} on ${workspaceMembership.workspaceId} = ${fanOutEvent.workspaceId}
      where ${fanOutEvent.workspaceId} = ${input.workspaceId}
        and (${input.events})
        and ${workspaceMembership.userId} in (${input.recipients})
        and not (${fanOutEvent.actorKind} = 'human' and ${workspaceMembership.userId} = ${fanOutEvent.actorUserId})
        and ${preferenceNotOff()}`,
  )
  const prune = pruneRecipients(db, input.workspaceId, input.events)
  const telegram = telegramDeliveryInsert(db, {
    audience: sql`${workspaceMembership.userId} in (${input.recipients})`,
    events: input.events,
    excludeActor: sql`not (${fanOutEvent.actorKind} = 'human' and ${workspaceMembership.userId} = ${fanOutEvent.actorUserId})`,
    now: input.now,
    suppressMentions: false,
    workspaceId: input.workspaceId,
  })
  return {
    insert,
    prune,
    /** Inbox insert, inbox prune and Telegram queue, in batch order. */
    statements: [insert, prune, telegram] as const,
    telegram,
  }
}

export type NotificationView = {
  actor: {
    id: string
    image: string | null
    kind: "human" | "agent"
    name: string
  } | null
  createdAt: Date
  /**
   * The pending decision (CIN-133) this notice points at, or null. Derived
   * server-side from the event and its confirmed source row, never from
   * payload text: for `agent_draft.proposed` only when the event's run
   * exists in the notification's workspace and is audited to this recipient
   * (`actorUserId`); for `intake.clarification_requested` only when the
   * event's intake exists in the workspace and this recipient created it. A
   * foreign or dangling id yields null — the notice keeps its wording, it
   * just carries no link. Kind and id only: never body or context.
   */
  decisionTarget: { id: string; kind: "intake" | "run" } | null
  event: { createdAt: Date; id: string; payload: string; type: string }
  id: string
  issue: { id: string; key: string; title: string } | null
  project: { id: string; name: string } | null
  readAt: Date | null
}

/** Where the previous page ended: the last row's `createdAt` (ms) and `id`. */
export type NotificationCursor = { createdAt: number; id: string }

export type NotificationPage = {
  items: NotificationView[]
  /** Pass back as `before` for the next page; `null` when this was the last. */
  nextCursor: NotificationCursor | null
}

/**
 * One page of the actor's inbox in this workspace, newest first, in one
 * statement: the event (actor, type, payload), the issue or the project it
 * is about. Every join repeats the workspace so a row can never surface
 * another tenant's record through a dangling id. Pages are keyset-based on
 * `(createdAt, id)` — the same key the ordering uses — so a row read,
 * marked or deleted between two pages never shifts the next one, and a
 * cursor whose row is gone still resolves. Every retained row is reachable:
 * the retention cap (`notificationsPerUserMax`) is above the page size on
 * purpose, and `countUnread` counts what the pages will eventually show.
 */
export async function listNotifications(
  db: AppDatabase,
  actor: WorkspaceActor,
  options: {
    before?: NotificationCursor
    limit?: number
    unreadOnly?: boolean
  } = {},
): Promise<NotificationPage> {
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? notificationListMax)),
    notificationListMax,
  )
  const rows = await notificationRows(db)
    .where(
      and(
        eq(notification.userId, actor.userId),
        eq(notification.workspaceId, actor.workspaceId),
        options.unreadOnly ? isNull(notification.readAt) : undefined,
        options.before
          ? sql`(${notification.createdAt} < ${options.before.createdAt} or (${notification.createdAt} = ${options.before.createdAt} and ${notification.id} < ${options.before.id}))`
          : undefined,
      ),
    )
    // `id` breaks same-millisecond ties: a total order the cursor can name.
    .orderBy(desc(notification.createdAt), desc(notification.id))
    // One row past the page tells whether another page exists.
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  return {
    items: pageRows.map(toView),
    nextCursor:
      hasMore && last
        ? { createdAt: last.createdAt.getTime(), id: last.id }
        : null,
  }
}

/**
 * One notification by id, in the same shape as a list row. Only the
 * actor's own row in the active workspace resolves; anything else (another
 * user's, another workspace's, deleted) is "not found", like the mark and
 * delete commands answer for a foreign id.
 */
export async function getNotification(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { id: string },
): Promise<NotificationView> {
  const [row] = await notificationRows(db)
    .where(
      and(
        eq(notification.id, input.id),
        eq(notification.userId, actor.userId),
        eq(notification.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  if (!row) throw new NotFoundError("errors.notification.notFound")
  return toView(row)
}

/** The joined select every inbox read shares; callers add `where`/`limit`. */
function notificationRows(db: AppDatabase) {
  return db
    .select({
      actorId: user.id,
      actorImage: user.image,
      actorKind: user.kind,
      actorName: user.name,
      createdAt: notification.createdAt,
      // The confirmed decision targets (CIN-133): the id survives only with
      // the source row present, in this workspace, and owned by this
      // recipient (the draft's run audited to them; the intake they created).
      decisionIntakeId: sql<
        string | null
      >`case when ${activityEvent.type} = 'intake.clarification_requested' and exists (
        select 1 from ${intake}
        where ${intake.id} = ${activityEvent.targetId}
          and ${intake.workspaceId} = ${notification.workspaceId}
          and ${intake.createdByUserId} = ${notification.userId}
      ) then ${activityEvent.targetId} end`,
      decisionRunId: sql<
        string | null
      >`case when ${activityEvent.type} = 'agent_draft.proposed' and exists (
        select 1 from ${agentRun}
        where ${agentRun.id} = ${activityEvent.targetId}
          and ${agentRun.workspaceId} = ${notification.workspaceId}
          and ${agentRun.actorUserId} = ${notification.userId}
      ) then ${activityEvent.targetId} end`,
      eventCreatedAt: activityEvent.createdAt,
      eventId: activityEvent.id,
      id: notification.id,
      issueId: issue.id,
      issueKey: issue.key,
      issueTitle: issue.title,
      // The event stays, but a trashed issue must not hand its title to the
      // inbox: `toView` drops the issue reference when this is set.
      issueDeletedAt: issue.deletedAt,
      payload: activityEvent.payload,
      projectId: project.id,
      projectName: project.name,
      readAt: notification.readAt,
      type: activityEvent.type,
    })
    .from(notification)
    .innerJoin(
      activityEvent,
      and(
        eq(activityEvent.id, notification.activityEventId),
        eq(activityEvent.workspaceId, notification.workspaceId),
      ),
    )
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .leftJoin(
      issue,
      and(
        eq(issue.id, notification.issueId),
        eq(issue.workspaceId, notification.workspaceId),
      ),
    )
    .leftJoin(
      project,
      and(
        eq(activityEvent.targetType, "project"),
        eq(project.id, activityEvent.targetId),
        eq(project.workspaceId, notification.workspaceId),
      ),
    )
}

function toView(row: {
  actorId: string | null
  actorImage: string | null
  actorKind: "human" | "agent" | null
  actorName: string | null
  createdAt: Date
  decisionIntakeId: string | null
  decisionRunId: string | null
  eventCreatedAt: Date
  eventId: string
  id: string
  issueDeletedAt: Date | null
  issueId: string | null
  issueKey: string | null
  issueTitle: string | null
  payload: string
  projectId: string | null
  projectName: string | null
  readAt: Date | null
  type: string
}): NotificationView {
  return {
    actor: row.actorId
      ? {
          id: row.actorId,
          image: row.actorImage,
          kind: row.actorKind ?? "human",
          name: row.actorName ?? "",
        }
      : null,
    createdAt: row.createdAt,
    // The server-confirmed target only (never payload text): one event type
    // names one target kind, so at most one projection column is non-null.
    decisionTarget:
      row.decisionRunId !== null
        ? { id: row.decisionRunId, kind: "run" as const }
        : row.decisionIntakeId !== null
          ? { id: row.decisionIntakeId, kind: "intake" as const }
          : null,
    event: {
      createdAt: row.eventCreatedAt,
      id: row.eventId,
      payload: JSON.stringify(projectActivityPayload(row.type, row.payload)),
      type: row.type,
    },
    id: row.id,
    // The issue reference is hidden for a trashed issue (the event and its
    // wording remain); the same shape a workspace-level event already has.
    issue:
      row.issueId &&
      row.issueDeletedAt === null &&
      row.issueKey !== null &&
      row.issueTitle !== null
        ? { id: row.issueId, key: row.issueKey, title: row.issueTitle }
        : null,
    project:
      row.projectId && row.projectName !== null
        ? { id: row.projectId, name: row.projectName }
        : null,
    readAt: row.readAt,
  }
}

/** Deduplicated; more than `notificationIdsMax` distinct ids is refused, never cut. */
function uniqueIds(ids: readonly string[]) {
  const unique = [...new Set(ids)]
  if (unique.length > notificationIdsMax) {
    throw new ValidationError("errors.notification.tooManyIds")
  }
  return unique
}

/**
 * The actor's own rows among `ids`, and only when every id is one of them:
 * the count subquery makes the write all-or-nothing in one statement, so a
 * foreign (or already deleted) id leaves the others untouched and the
 * caller reports "not found" from the short result. The ids travel as one
 * JSON array bound once (`json_each`), so the statement stays at a handful
 * of bound parameters whatever the batch size.
 */
function ownRows(actor: WorkspaceActor, ids: string[]) {
  const list = JSON.stringify(ids)
  return sql`${notification.id} in (select value from json_each(${list}))
    and ${notification.userId} = ${actor.userId}
    and ${notification.workspaceId} = ${actor.workspaceId}
    and (select count(*) from ${notification} as n
      where n.id in (select value from json_each(${list}))
        and n.userId = ${actor.userId}
        and n.workspaceId = ${actor.workspaceId}) = ${ids.length}`
}

/**
 * Marks the named rows read (already-read rows keep their first `readAt`).
 * Any id that is not one of the actor's own is "not found" and nothing is
 * written (`ownRows`).
 */
export async function markNotificationsRead(
  db: AppDatabase,
  input: { actor: WorkspaceActor; ids: readonly string[]; now?: Date },
) {
  const ids = uniqueIds(input.ids)
  if (ids.length === 0) return { ids: [] as string[] }
  const now = input.now ?? new Date()
  const updated = await db
    .update(notification)
    .set({ readAt: sql`coalesce(${notification.readAt}, ${now.getTime()})` })
    .where(ownRows(input.actor, ids))
    .returning({ id: notification.id })
  if (updated.length !== ids.length) {
    throw new NotFoundError("errors.notification.notFound")
  }
  return { ids: updated.map((row) => row.id) }
}

export async function markNotificationsUnread(
  db: AppDatabase,
  input: { actor: WorkspaceActor; ids: readonly string[] },
) {
  const ids = uniqueIds(input.ids)
  if (ids.length === 0) return { ids: [] as string[] }
  const updated = await db
    .update(notification)
    .set({ readAt: null })
    .where(ownRows(input.actor, ids))
    .returning({ id: notification.id })
  if (updated.length !== ids.length) {
    throw new NotFoundError("errors.notification.notFound")
  }
  return { ids: updated.map((row) => row.id) }
}

/** Every unread row of the actor in this workspace; returns how many moved. */
export async function markAllRead(
  db: AppDatabase,
  input: { actor: WorkspaceActor; now?: Date },
) {
  const now = input.now ?? new Date()
  const updated = await db
    .update(notification)
    .set({ readAt: now })
    .where(
      and(
        eq(notification.userId, input.actor.userId),
        eq(notification.workspaceId, input.actor.workspaceId),
        isNull(notification.readAt),
      ),
    )
    .returning({ id: notification.id })
  return { count: updated.length }
}

/**
 * Removes the rows from the inbox. A hard delete, not a `hiddenAt` flag: the
 * notification is a personal pointer whose audit record is the event it
 * points at (which stays), and without a hidden state every read and the
 * unread badge remain a single predicate on `(userId, readAt)`. Deleting is
 * implicitly "read": the row no longer counts anywhere.
 */
export async function deleteNotifications(
  db: AppDatabase,
  input: { actor: WorkspaceActor; ids: readonly string[] },
) {
  const ids = uniqueIds(input.ids)
  if (ids.length === 0) return { ids: [] as string[] }
  const deleted = await db
    .delete(notification)
    .where(ownRows(input.actor, ids))
    .returning({ id: notification.id })
  if (deleted.length !== ids.length) {
    throw new NotFoundError("errors.notification.notFound")
  }
  return { ids: deleted.map((row) => row.id) }
}

export async function countUnread(db: AppDatabase, actor: WorkspaceActor) {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(notification)
    .where(
      and(
        eq(notification.userId, actor.userId),
        eq(notification.workspaceId, actor.workspaceId),
        isNull(notification.readAt),
      ),
    )
  return row?.count ?? 0
}
