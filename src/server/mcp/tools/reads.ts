// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { issueSearchLimitMax, issueSearchQueryMax } from "@/lib/issue-query"
import { projectProgressSeriesBatchMax } from "@/lib/progress-fields"
import { getCycle } from "@/server/commands/cycle"
import { type ActivityTargetType, searchIssues } from "@/server/commands/issue"
import { listMyActivity, myActivityLimitMax } from "@/server/commands/my-issues"
import {
  countUnread,
  getNotification,
  listNotifications,
  notificationListMax,
} from "@/server/commands/notification"
import {
  getNotificationPreferences,
  getTelegramNotificationPreferences,
} from "@/server/commands/notification-preference"
import { getPreferences } from "@/server/commands/preference"
import {
  cycleBurnup,
  projectProgressSeries,
  projectProgressSeriesBatch,
} from "@/server/commands/progress"
import {
  listProjectActivity,
  projectActivityLimitMax,
} from "@/server/commands/project-activity"
import { getView } from "@/server/commands/view"
import {
  listActivityEventLinkOptions,
  listWorkspaceActivity,
} from "@/server/commands/workspace-activity"
import type { McpTool } from "../types"
import { notificationChannelInput } from "./personal"
import { emptyInput, tool } from "./shared"
import { urlField } from "./urls"

// The same target-type list the human transport pins in `fns.ts`; the command
// accepts the full `ActivityTargetType` union, so the tool mirrors the UI gate.
const workspaceActivityTargetTypes = [
  "issue",
  "workspace",
  "member",
  "invite",
  "label",
  "cycle",
  "team",
  "initiative",
  "project",
  "milestone",
  "artifact",
  "intake",
  "skill",
  "view",
] as const satisfies readonly ActivityTargetType[]

/**
 * Management reads of `mcp-full-parity` M1: one tool per read the UI already
 * has as a server function (`src/server/fns.ts`), all of them the same
 * commands the human transport calls. Personal data (notifications,
 * preferences, my activity) is self-only inside the command: the actor's own
 * user id is the predicate, so no input may name another user.
 */
export const READS_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Fetches one saved view by id: name, description, its saved issue query (the filters, grouping, ordering and layout list_issues takes), visibility, teamId, owner and the caller's favorite flag. View ids come from list_views. NOT_FOUND errors.view.notFound: a view of another workspace, or a personal view owned by someone else.",
    id: "get_view",
    input: z
      .object({
        viewId: z.string().min(1).describe("View id from list_views"),
      })
      .strict(),
    run: ({ actor, db }, input) => getView(db, { actor, viewId: input.viewId }),
    scope: "workspace:read",
    title: "Get view",
  }),
  tool({
    description:
      "Fetches one cycle (sprint) by id: its name, number, team (teamId, teamKey, teamName), start and end dates (YYYY-MM-DD), completedAt (null while open), issue counts (scope, done, totalIssues, estimate totals) and successRate. For its daily chart use cycle_burnup; for its issues, list_issues with a cycle filter. Cycle ids come from list_cycles. NOT_FOUND errors.cycle.notFound: the id is not in this workspace.",
    id: "get_cycle",
    input: z
      .object({
        cycleId: z.string().min(1).describe("Cycle id from list_cycles"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      getCycle(db, { actor, cycleId: input.cycleId }),
    scope: "issues:read",
    title: "Get cycle",
  }),
  tool({
    description:
      "Global search over the key's workspace, issues only (documents are a separate surface). `q` matches by issue number (194), by key (PLA-12, pla12, or a key prefix such as PLA-1), or by title in a tolerant way: accents and case are ignored, the words may appear in any order, and small typos are accepted. Best matches come first (exact key, then the same number, then key prefixes, then title hits), most recently updated before older ones. Semantic hits from the embeddings index fill the rows the keyword pass missed (rows the keyword pass missed keep the full row shape). Trashed and archived issues are never returned. Returns at most `limit` rows (default 20, ceiling 50) with id, key, title, status, priority, team and assignee.",
    id: "search_issues",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(issueSearchLimitMax)
          .optional()
          .describe(`Rows to return, 1-${issueSearchLimitMax}. Defaults to 20`),
        q: z
          .string()
          .trim()
          .min(1)
          .max(issueSearchQueryMax)
          .describe(
            `Search text, trimmed, 1-${issueSearchQueryMax} characters: an issue number (194), a key or key prefix (PLA-12, pla12, PLA-1) or title words; tolerant to accents, word order and small typos; semantic hits fill the rest`,
          ),
      })
      .strict(),
    run: async (ctx, input) => {
      // Lazy, like `get_ai_status`: the catalog's load-time surface must not
      // pull the transport env module (it needs the runtime provider).
      const { getEnv } = await import("@/server/env")
      const rows = await searchIssues(
        ctx.db,
        getEnv(),
        ctx.actor,
        input.q,
        input.limit,
      )
      return rows.map((row) => ({
        ...row,
        ...urlField(ctx.appUrl, "issue", row.id, ctx.workspaceSlug),
      }))
    },
    scope: "issues:read",
    title: "Search issues",
  }),
  tool({
    description:
      "Pages the caller's own inbox in this workspace, newest first: { items: [{ id, createdAt, readAt (null = unread), actor, event { id, type, createdAt, payload (JSON string) }, issue { id, key, title } or null, project { id, name } or null, decisionTarget { kind (run or intake), id } or null }], nextCursor }. decisionTarget is the confirmed AI run or intake for the recipient of a draft review or clarification notice. Personal data: a key only ever sees the rows of the user who owns it. Pass nextCursor back as `before` until it is null; it is null on the page that holds the last row, even when that page is full. Notification ids feed mark_notifications_read, mark_notifications_unread, delete_notifications and get_notification; count_unread_notifications gives the unread total.",
    id: "list_notifications",
    input: z
      .object({
        before: z
          .object({
            createdAt: z
              .number()
              .int()
              .nonnegative()
              .describe("createdAt of the cursor row, in epoch milliseconds"),
            id: z
              .string()
              .min(1)
              .max(64)
              .describe("Notification id of the cursor row"),
          })
          .strict()
          .optional()
          .describe(
            "nextCursor of the previous page, verbatim. Omit for the newest page",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(notificationListMax)
          .optional()
          .describe(
            `Rows per page, 1-${notificationListMax}. Defaults to ${notificationListMax}`,
          ),
        unreadOnly: z
          .boolean()
          .optional()
          .describe(
            "true to return only unread rows. Defaults to false (read and unread)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => listNotifications(db, actor, input),
    scope: "workspace:read",
    title: "List notifications",
  }),
  tool({
    description:
      "Fetches one inbox row by id, in the same shape as a list_notifications item. Only the caller's own rows of this workspace resolve; a row of another user, of another workspace, or a deleted row is NOT_FOUND errors.notification.notFound.",
    id: "get_notification",
    input: z
      .object({
        id: z
          .string()
          .min(1)
          .max(64)
          .describe("Notification id from list_notifications"),
      })
      .strict(),
    run: ({ actor, db }, input) => getNotification(db, actor, { id: input.id }),
    scope: "workspace:read",
    title: "Get notification",
  }),
  tool({
    description:
      "Returns { count } of the caller's own unread inbox rows in this workspace, the rows list_notifications with unreadOnly will eventually show. Cheaper than paging the inbox to check for news. Personal data: the counter only covers the user who owns the key.",
    id: "count_unread_notifications",
    input: emptyInput,
    run: async ({ actor, db }) => ({
      count: await countUnread(db, actor),
    }),
    scope: "workspace:read",
    title: "Count unread notifications",
  }),
  tool({
    description:
      'Returns the caller\'s own UI state as a map of preference key to typed value (for example sidebar.collapsed.teams: true, myIssues.tab: "assigned"); keys never set are absent. sidebar.collapsed, sidebar.width and shortcuts.mode follow the user across workspaces (newest value wins); the other keys are per workspace. Only keys of the closed catalog come back. Change one with set_preference. Personal data: a key reads only the rows of the user who owns it.',
    id: "get_preferences",
    input: emptyInput,
    run: ({ actor, db }) => getPreferences(db, actor),
    scope: "workspace:read",
    title: "Get preferences",
  }),
  tool({
    description:
      "Returns which notifications the caller receives on one channel in this workspace: one boolean per event (assigned, commented, status_changed, mentioned, issue_updates, project_update, initiative_update, agent_draft_review, intake_clarification, project_update_overdue). channel inbox (the default when omitted): events without a stored choice are on. channel telegram: the Telegram-side choices of the same events, independent of the inbox and opt-in per event (events without a stored choice are off); readable even before a chat is linked — the confirmed link is required to deliver, not to choose. Change one with set_notification_preference using the same channel. Personal data: a key reads only the rows of the user who owns it.",
    id: "get_notification_preferences",
    input: z
      .object({
        channel: notificationChannelInput,
      })
      .strict(),
    run: ({ actor, db }, input) =>
      input.channel === "telegram"
        ? getTelegramNotificationPreferences(db, actor)
        : getNotificationPreferences(db, actor),
    scope: "workspace:read",
    title: "Get notification preferences",
  }),
  tool({
    description:
      "Pages the workspace activity feed (the audit trail of every human and agent write), newest first: { items, nextCursor }, one row per event with id, type (such as issue.created, project.update_posted), createdAt, the actor { id, name, kind human, ai_agent, or root for an offline owner recovery (member.recovered) }, the target (targetType, targetId, targetTitle, targetRoute), issueId, the parsed payload (null for AI draft decisions) and runId for draft decisions (see get_agent_run). Filters combine with AND. Pass nextCursor back as `cursor` until it is null. VALIDATION errors.common.unknown: malformed cursor, restart without it. For one project use list_project_activity; for the caller's own, list_my_activity.",
    id: "list_workspace_activity",
    input: z
      .object({
        actorKind: z
          .enum(["human", "ai_agent"])
          .optional()
          .describe(
            "Only events written by a signed-in person (human) or by an api-key agent (ai_agent). Omit for both",
          ),
        actorUserId: z
          .string()
          .optional()
          .describe(
            "Only events by this user id (get_workspace members; an agent acts as its key owner). Omit for everyone",
          ),
        cursor: z
          .string()
          .optional()
          .describe(
            "Opaque nextCursor of the previous page, verbatim. Omit for the newest page",
          ),
        eventId: z
          .string()
          .optional()
          .describe(
            "Only this activity event id (from a notification's event.id or list_activity_link_options): returns zero or one row",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Rows per page, 1-100. Defaults to 50"),
        targetType: z
          .enum(workspaceActivityTargetTypes)
          .optional()
          .describe(
            "Only events about this kind of record (issue, project, initiative, milestone, cycle, team, member, invite, label, artifact, intake, skill, view or workspace). Omit for all",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => listWorkspaceActivity(db, actor, input),
    scope: "workspace:read",
    title: "List workspace activity",
  }),
  tool({
    description:
      "The activity feed of one project, newest first, in one page (no cursor): project and project-update events plus the events of the project's current issues and the draft decisions of its linked documents, each with the actor, the issue reference (id, key, title), the event type and payload and the agent run id for draft decisions. Project ids come from list_projects. NOT_FOUND errors.project.notFound: the id is not in this workspace. For the whole workspace use list_workspace_activity.",
    id: "list_project_activity",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(projectActivityLimitMax)
          .optional()
          .describe(
            `Most recent events to return, 1-${projectActivityLimitMax}. Defaults to ${projectActivityLimitMax}`,
          ),
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      listProjectActivity(db, actor, {
        limit: input.limit,
        projectId: input.projectId,
      }),
    scope: "workspace:read",
    title: "List project activity",
  }),
  tool({
    description:
      "The caller's own issue activity in this workspace, newest first, in one page (no cursor): the created, assigned and commented events plus the issue property changes made by the user who owns the key, each with the UTC day it happened, the event payload and the issue (id, key, title, status). Personal data: events of other members are never returned; use list_workspace_activity with actorUserId for someone else.",
    id: "list_my_activity",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(myActivityLimitMax)
          .optional()
          .describe(
            `Most recent events to return, 1-${myActivityLimitMax}. Defaults to ${myActivityLimitMax}`,
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      listMyActivity(db, actor, { limit: input.limit }),
    scope: "workspace:read",
    title: "List my activity",
  }),
  tool({
    description:
      "Pages every activity event of the workspace as a light picker list, newest first: { items: [{ id, type, createdAt }], nextCursor }. Use the ids as activity_event targets of link_artifact / create_artifact links, or as eventId in list_workspace_activity for the full row. Pass nextCursor back as `cursor` until it is null. VALIDATION errors.common.unknown: malformed cursor, restart without it.",
    id: "list_activity_link_options",
    input: z
      .object({
        cursor: z
          .string()
          .optional()
          .describe(
            "Opaque nextCursor of the previous page, verbatim. Omit for the newest page",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Rows per page, 1-100. Defaults to 50"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      listActivityEventLinkOptions(db, actor, input),
    scope: "workspace:read",
    title: "List activity link options",
  }),
  tool({
    description:
      "The daily progress series of one project from its start date (or creation date when it has none) through today, UTC: { points: [{ date YYYY-MM-DD, scope, started, completed }], successRate, truncated }. scope counts the project's issues that are not canceled, started those that ever reached in_progress or done, completed those done; trashed issues leave the scope. successRate is (done + in_progress x 0.25) / scope on the last elapsed day, null when scope is 0. At most 1,096 days back from today are rendered; truncated is true when the window was cut. Project ids come from list_projects. NOT_FOUND errors.project.notFound. For many projects use project_progress_series_batch.",
    id: "project_progress_series",
    input: z
      .object({
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      projectProgressSeries(db, actor, { projectId: input.projectId }),
    scope: "workspace:read",
    title: "Project progress series",
  }),
  tool({
    description:
      "The daily progress series of many projects in one call, as the projects list needs: an object keyed by project id, each value shaped like project_progress_series ({ points, successRate, truncated }). Duplicate ids are collapsed; unknown ids and ids of another workspace are omitted from the result, not errors; an empty list returns {}. VALIDATION errors.progress.batchTooLarge: send fewer ids per call.",
    id: "project_progress_series_batch",
    input: z
      .object({
        projectIds: z
          .array(
            z
              .string()
              .max(64)
              .describe("Project id from list_projects, at most 64 characters"),
          )
          .max(projectProgressSeriesBatchMax)
          .describe(
            `At most ${projectProgressSeriesBatchMax} project ids from list_projects`,
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      Object.fromEntries(
        await projectProgressSeriesBatch(db, actor, input.projectIds),
      ),
    scope: "workspace:read",
    title: "Project progress series batch",
  }),
  tool({
    description:
      "The burn-up series of one cycle from its start date to its end date (UTC): { points: [{ date YYYY-MM-DD, scope, started, completed }], successRate, truncated }, with the same counting as project_progress_series; the counts of days after today are null. Cycle ids come from list_cycles or get_cycle. NOT_FOUND errors.cycle.notFound: the id is not in this workspace.",
    id: "cycle_burnup",
    input: z
      .object({
        cycleId: z.string().min(1).describe("Cycle id from list_cycles"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      cycleBurnup(db, actor, { cycleId: input.cycleId }),
    scope: "issues:read",
    title: "Cycle burn-up",
  }),
  tool({
    description:
      "Status of the AI copilot for this deployment: { enabled, model, provider } where provider is remote (a real model provider), fake (deterministic local provider) or null when AI is disabled. This is exactly the payload the settings screen reads, so no provider key or base URL is exposed. Check it before relying on AI features such as agent runs.",
    id: "get_ai_status",
    input: emptyInput,
    run: async () => {
      // Lazy, like `chat-http.ts`: the human transport's module graph is not
      // part of the catalog's load-time surface (it needs the worker env and
      // the server-function runtime, which plain node unit suites do not
      // provide).
      const { getEnv } = await import("@/server/env")
      const { aiStatusForTransport } = await import("@/server/fns")
      return aiStatusForTransport(getEnv())
    },
    scope: "workspace:read",
    title: "Get AI status",
  }),
]
