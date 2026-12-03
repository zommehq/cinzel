// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  notificationChannels,
  notificationEvents,
} from "@/lib/notification-fields"
import {
  deleteNotifications,
  markAllRead,
  markNotificationsRead,
  markNotificationsUnread,
  notificationIdsMax,
} from "@/server/commands/notification"
import {
  setNotificationPreference,
  setTelegramNotificationPreference,
} from "@/server/commands/notification-preference"
import { setPreference } from "@/server/commands/preference"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

/**
 * The same id list the server-function validator uses (`notificationIds` in
 * `fns.ts`): non-empty, capped at `notificationIdsMax`, ids at most 64 chars.
 */
const notificationIdList = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(notificationIdsMax)

/**
 * Which channel a notification preference read or write applies to (CIN-76):
 * a closed enum over `notificationChannels`, inbox by default so calls made
 * before Telegram existed keep their historical meaning. The channels are
 * stored and toggled independently; the preference tools carry no chat id,
 * link code or connection state (the link flow is UI-only).
 */
export const notificationChannelInput = z
  .enum(notificationChannels)
  .default("inbox")
  .describe(
    "Delivery channel whose choice this reads or writes: inbox (the in-app inbox, the default when omitted) or telegram; each channel is stored and toggled independently, and the choice is the caller's own",
  )

/** Tools of the personal area: the caller's own inbox and preferences. */
export const PERSONAL_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Marks some of the caller's own notifications as read and returns { ids } of the rows marked; rows already read keep their first readAt. All or nothing: if any id is not one of the caller's own rows in this workspace (or was deleted), nothing is written and the call fails with NOT_FOUND errors.notification.notFound. Ids come from list_notifications. To clear the whole inbox use mark_all_notifications_read.",
    id: "mark_notifications_read",
    input: z
      .object({
        ids: notificationIdList.describe(
          "1-100 notification ids from list_notifications (each at most 64 characters, duplicates collapsed); every id must be one of the caller's own rows in this workspace",
        ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      markNotificationsRead(db, { actor, ids: input.ids }),
    scope: "inbox:write",
    title: "Mark notifications read",
  }),
  tool({
    description:
      "Moves some of the caller's own notifications back to unread and returns { ids } of the rows changed. All or nothing: if any id is not one of the caller's own rows in this workspace (or was deleted), nothing is written and the call fails with NOT_FOUND errors.notification.notFound. Ids come from list_notifications.",
    id: "mark_notifications_unread",
    input: z
      .object({
        ids: notificationIdList.describe(
          "1-100 notification ids from list_notifications (each at most 64 characters, duplicates collapsed); every id must be one of the caller's own rows in this workspace",
        ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      markNotificationsUnread(db, { actor, ids: input.ids }),
    scope: "inbox:write",
    title: "Mark notifications unread",
  }),
  tool({
    description:
      "Marks every unread notification of the caller in this workspace as read in one call and returns { count } of rows changed. Use mark_notifications_read to mark only some rows.",
    id: "mark_all_notifications_read",
    input: emptyInput,
    run: ({ actor, db }) => markAllRead(db, { actor }),
    scope: "inbox:write",
    title: "Mark all notifications read",
  }),
  tool({
    description:
      "Permanently deletes some of the caller's own notifications from the inbox and returns { ids } of the rows deleted; the activity event they point at stays in the activity feeds. All or nothing: if any id is not one of the caller's own rows in this workspace (or was already deleted), nothing is deleted and the call fails with NOT_FOUND errors.notification.notFound. Ids come from list_notifications.",
    id: "delete_notifications",
    input: z
      .object({
        ids: notificationIdList.describe(
          "1-100 notification ids from list_notifications (each at most 64 characters, duplicates collapsed); every id must be one of the caller's own rows in this workspace",
        ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      deleteNotifications(db, { actor, ids: input.ids }),
    scope: "inbox:write",
    title: "Delete notifications",
  }),
  tool({
    description:
      "Upserts one of the caller's own UI preferences and returns { key, value }; sidebar.collapsed, sidebar.width and shortcuts.mode apply across all of the caller's workspaces (the newest value wins), the other keys only to this workspace; get_preferences reads them back. The key must be in the closed catalog and the value must fit it: sidebar.collapsed (boolean), sidebar.width (integer 200-400), shortcuts.mode (keys, modifier or off), myIssues.tab (assigned, created, subscribed or activity), views.tab (issues or projects), sidebar.collapsed.workspace / .favorites / .teams (boolean), sidebar.collapsed.team.<teamId> and sidebar.collapsed.cycles.<teamId> (boolean, team ids from get_workspace). Errors: VALIDATION errors.preference.keyInvalid or errors.preference.valueInvalid; NOT_FOUND errors.team.notFound (team not in this workspace).",
    id: "set_preference",
    input: z
      .object({
        key: z
          .string()
          .min(1)
          .max(128)
          .describe(
            "Preference key from the closed catalog listed in the tool description, at most 128 characters",
          ),
        value: z
          .union([z.boolean(), z.number().int(), z.string().max(64)])
          .describe(
            "Value of the type the key takes: a boolean, an integer in the key's range, or one of the key's enum strings (at most 64 characters)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setPreference(db, { actor, key: input.key, value: input.value }),
    scope: "preferences:write",
    title: "Set preference",
  }),
  tool({
    description:
      "Turns one kind of notification on or off for the caller in this workspace on one channel and returns { event, enabled }; the write is self-only. channel inbox (the default): later inbox notifications of that kind are created or skipped accordingly (existing rows stay); kinds never stored are on. channel telegram: the Telegram-side choice of the same event, independent of the inbox and opt-in per event (never stored means off); the choice can be made before any chat is linked — the confirmed link is required to deliver, not to choose. get_notification_preferences reads the current choices of either channel. A channel outside inbox or telegram fails schema validation.",
    id: "set_notification_preference",
    input: z
      .object({
        channel: notificationChannelInput,
        enabled: z
          .boolean()
          .describe(
            "true to receive this kind of notification on the chosen channel, false to stop receiving it there",
          ),
        event: z
          .enum(notificationEvents)
          .describe(
            "Notification kind: assigned (issue assignments), commented (issue comments), status_changed (issue status changes), mentioned (direct @mentions), issue_updates (the other changes of a followed issue: priority, labels, due date, estimate, cycle, project, milestone, parent, title, description, relations, archive, trash and restore), project_update or initiative_update (posted updates)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      input.channel === "telegram"
        ? setTelegramNotificationPreference(db, actor, {
            enabled: input.enabled,
            event: input.event,
          })
        : setNotificationPreference(db, actor, {
            enabled: input.enabled,
            event: input.event,
          }),
    scope: "preferences:write",
    title: "Set notification preference",
  }),
]
