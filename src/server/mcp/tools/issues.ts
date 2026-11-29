// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  isIssueDueDate,
  issueEstimateMax,
  issueKinds,
  issueLabelsMax,
  issuePriorities,
  issueStatuses,
} from "@/lib/issue-fields"
import { setIssueCycle } from "@/server/commands/cycle"
import {
  addComment,
  archiveIssue,
  assignIssue,
  createIssue,
  deleteComment,
  deleteIssue,
  editComment,
  getComment,
  getIssue,
  listActivityPage,
  listCommentsPage,
  listInbox,
  listIssues,
  moveIssuesToTeam,
  resolveIssueIdByKey,
  restoreIssue,
  setIssueMilestone,
  setIssueParent,
  unarchiveIssue,
  updateIssueContent,
  updateIssueDueDate,
  updateIssueEstimate,
  updateIssuePriority,
  updateIssueStatus,
} from "@/server/commands/issue"
import {
  getIssueSubscription,
  unwatchIssue,
  watchIssue,
} from "@/server/commands/issue-subscription"
import { setIssueProject } from "@/server/commands/project"
import { NotFoundError } from "@/server/errors"
import type { McpTool, McpToolContext } from "../types"
import {
  emptyInput,
  issueIdShape,
  listIssuesInput,
  listIssuesQueryFromTool,
  tool,
} from "./shared"
import { urlField } from "./urls"

const issueSelectorInput = z
  .object({
    issueId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Issue id from list_issues or search_issues; wins over key when both are given",
      ),
    key: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Human-facing issue key such as DJA-12 (case-insensitive); used when issueId is absent. A key of a team the issue moved out of (move_issues_to_team) is also accepted through its permanent alias. One of issueId or key is required",
      ),
  })
  .strict()
  .refine((value) => Boolean(value.issueId || value.key), {
    message: "issueId or key is required",
  })

const getIssueInput = issueSelectorInput.safeExtend({
  activityCursor: z
    .string()
    .optional()
    .describe(
      "Opaque string from nextActivityCursor of get_issue for this issue; omit for the newest page, pass verbatim to continue toward older events",
    ),
  activityLimit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Maximum activity events per page, integer 1–100; defaults to 20 newest events when activityCursor is omitted",
    ),
  commentsCursor: z
    .string()
    .optional()
    .describe(
      "Opaque string from nextCommentsCursor of get_issue for this issue; omit for the newest page, pass verbatim to continue toward older comments",
    ),
  commentsLimit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Maximum comments per page, integer 1–100; defaults to 20 newest comments when commentsCursor is omitted",
    ),
  include: z
    .array(z.enum(["comments", "activity"]))
    .max(2)
    .optional()
    .describe(
      "Lists to return: comments and/or activity; defaults to both. An empty array returns only issue. Omitted lists have no data, total or cursor keys",
    ),
})

async function resolveIssueId(
  ctx: McpToolContext,
  input: { issueId?: string; key?: string },
) {
  if (input.issueId) return input.issueId
  if (input.key) return resolveIssueIdByKey(ctx.db, ctx.actor, input.key)
  throw new NotFoundError("errors.issue.notFound")
}

/** Tools of the `issues` area, including comments and the inbox. */
export const ISSUE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists up to 500 issues of the workspace matching the given filters, the same ones as the app's issue list and saved views. Filters are AND-ed with each other; the values inside one filter are OR-ed. Without filters it returns live, unarchived issues of every team, most recently updated first. Each item carries id, key (DJA-12), title, status, priority, kind, assignee, labels, project, milestone, cycle, due date, estimate, parent key, sub-issue counts, open-blocker count and `url` (the link that opens it in the app). At most 30 values in total across assignee, createdBy, cycle, label, milestone, project and subscribed; larger queries are refused (split them). Use search_issues to find issues by text or key, get_issue for comments and history.",
    id: "list_issues",
    input: listIssuesInput,
    run: async (ctx, input) => {
      const items = await listIssues(
        ctx.db,
        ctx.actor,
        listIssuesQueryFromTool(input),
      )
      return {
        items: items.map((row) => ({
          ...row,
          ...urlField(ctx.appUrl, "issue", row.id, ctx.workspaceSlug),
        })),
      }
    },
    scope: "issues:read",
    title: "List issues",
  }),
  tool({
    description:
      "Returns one issue and, by default, its 20 newest comments and 20 newest activity events (limits 1–100). Each included list has commentsTotal/nextCommentsCursor or activityTotal/nextActivityCursor; null cursor means no more. Pass each opaque cursor verbatim to its matching commentsCursor/activityCursor to page toward older records. Pages display oldest first, with insertion-order ties preserved for comments and activity. include selects comments and/or activity, or [] for issue alone; omitted lists have no data, total or cursor keys. The description is read from the database and can lag live collaborative edits by up to the 10-second checkpoint maxDebounce. The issue includes `descriptionHash`, a lowercase SHA-256 hex hash of the stored description; pass it as expectedDescriptionHash to update_issue_content to reject a stale save. errors.issue.historyCursorInvalid: malformed cursor, wrong issue/list/workspace, or missing anchor in that visible list. Returns { issue, comments, activity, commentsTotal, activityTotal, nextCommentsCursor, nextActivityCursor } by default: the issue with its fields, labels, relations, sub-issues, `url` and the caller's own `subscription` ({ state, implicit, effective }: state is watching, ignoring or null for no explicit choice; implicit is true when the caller is the assignee, creator or a commenter; effective is true while the caller is notified of the issue's updates), its comments (ids for update_comment and delete_comment) and its activity history. Pass issueId (from list_issues or search_issues) or key (DJA-12) when only the human-facing key is known; a key of a team a moved issue left (move_issues_to_team) answers through its permanent alias. errors.issue.notFound: the id or key does not exist in this workspace.",
    id: "get_issue",
    input: getIssueInput,
    run: async (ctx, input) => {
      const issueId = await resolveIssueId(ctx, input)
      const { actor, db } = ctx
      const include = input.include ?? ["comments", "activity"]
      const [issue, comments, activity, subscription] = await Promise.all([
        getIssue(db, { actor, issueId }),
        include.includes("comments")
          ? listCommentsPage(db, {
              actor,
              cursor: input.commentsCursor,
              issueId,
              limit: input.commentsLimit,
            })
          : undefined,
        include.includes("activity")
          ? listActivityPage(db, {
              actor,
              cursor: input.activityCursor,
              issueId,
              limit: input.activityLimit,
            })
          : undefined,
        getIssueSubscription(db, actor, { issueId }),
      ])
      return {
        ...activity,
        ...comments,
        issue: {
          ...issue,
          subscription,
          ...urlField(ctx.appUrl, "issue", issue.id, ctx.workspaceSlug),
        },
      }
    },
    scope: "issues:read",
    title: "Get issue",
  }),
  tool({
    description:
      "Returns one live comment with the same item fields as get_issue.comments (id, body, authorUserId, authorName, authorEmail, authorImage, authorKind, createdAt, updatedAt, deletedAt), plus issueId, issueKey and the issue url when available. Use a comment id from get_issue.comments, an inbox notification or a Host pointer to read only that comment. No paging or defaults. errors.comment.notFound: unknown, deleted, outside this workspace or parent issue unavailable; archived and trashed issues follow get_issue visibility.",
    id: "get_comment",
    input: z
      .object({
        commentId: z
          .string()
          .min(1)
          .describe(
            "Required comment id string from get_issue.comments, an inbox notification or a Host pointer; not an issue id or key. Reads one live comment in this workspace",
          ),
      })
      .strict(),
    run: async (ctx, input) => {
      const comment = await getComment(ctx.db, {
        actor: ctx.actor,
        commentId: input.commentId,
      })
      return {
        ...comment,
        ...urlField(ctx.appUrl, "issue", comment.issueId, ctx.workspaceSlug),
      }
    },
    scope: "issues:read",
    title: "Get comment",
  }),
  tool({
    description:
      "Makes the caller follow one issue and returns { issueId, subscription } (subscription as in get_issue). Followers get its updates in their inbox (comments, status, assignment and the other changes, each kind switchable with set_notification_preference) and it matches list_issues subscribed for them. Acts only on the API key's own user; there is no way to subscribe someone else (assigning or mentioning a member subscribes them). Watching again is a no-op that returns the same state; it also undoes unwatch_issue. Records no activity. Pass issueId (from list_issues or search_issues) or key (DJA-12). errors.issue.notFound: the id or key does not exist in this workspace; errors.issue.deleted: the issue is in the trash.",
    id: "watch_issue",
    input: issueSelectorInput,
    run: async (ctx, input) => {
      const issueId = await resolveIssueId(ctx, input)
      return {
        issueId,
        subscription: await watchIssue(ctx.db, ctx.actor, { issueId }),
      }
    },
    scope: "preferences:write",
    title: "Watch issue",
  }),
  tool({
    description:
      "Silences one issue for the caller and returns { issueId, subscription } (subscription as in get_issue, state ignoring). While silenced no update of the issue reaches the caller, even as its assignee, creator or a commenter, and it leaves list_issues subscribed for them; a direct @mention still notifies. Being assigned or mentioned later does not undo it: only watch_issue does. Acts only on the API key's own user. Records no activity. Pass issueId (from list_issues or search_issues) or key (DJA-12). errors.issue.notFound: the id or key does not exist in this workspace; errors.issue.deleted: the issue is in the trash.",
    id: "unwatch_issue",
    input: issueSelectorInput,
    run: async (ctx, input) => {
      const issueId = await resolveIssueId(ctx, input)
      return {
        issueId,
        subscription: await unwatchIssue(ctx.db, ctx.actor, { issueId }),
      }
    },
    scope: "preferences:write",
    title: "Unwatch issue",
  }),
  tool({
    description:
      "Returns the 50 most recent issue activity events of the workspace (issue created, status changed, commented...), newest first, each with id, type, createdAt, actorName, issueId, issueKey and issueTitle (null for an issue in the trash). The same feed the inbox shows; for the caller's own notifications use list_notifications.",
    id: "list_inbox",
    input: emptyInput,
    run: async ({ actor, db }) => ({ items: await listInbox(db, actor) }),
    scope: "issues:read",
    title: "List inbox",
  }),
  tool({
    description:
      "Creates an issue in one atomic call and returns { id, key, number, url }. Besides title and teamId it can place the issue at once: projectId (list_projects), milestoneId (list_milestones, a milestone of that project; needs projectId), cycleId (list_cycles, an open cycle of the same team), parentId (list_issues), labelIds (list_labels, active labels), assigneeUserId (get_workspace members), status, priority, kind, dueDate and estimate. If any guard fails nothing is created and the error names it: errors.project.notFound, errors.milestone.projectRequired, errors.milestone.projectMismatch, errors.cycle.teamMismatch, errors.cycle.alreadyCompleted, errors.label.archived, errors.issue.assigneeNotMember, errors.issue.parentInvalid, errors.team.notFound. It records the same activity events and notifications as the separate set_* calls (an assignee is notified); members mentioned in the description as [@Name](mention:<userId>) (ids from get_workspace members) are notified too, once per person for that description.",
    id: "create_issue",
    input: z
      .object({
        assigneeUserId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "User id of a workspace member (from get_workspace) to assign; omitted leaves the issue unassigned",
          ),
        cycleId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Id of an open cycle of the same team (from list_cycles); omitted leaves the issue outside any cycle. A backlog status becomes todo",
          ),
        description: z
          .string()
          .max(20_000)
          .optional()
          .describe(
            "Issue body in plain text or Markdown, up to 20000 characters; omitted means empty. Mentions: [@Name](mention:<userId>) with a member id from get_workspace (members[].id) notifies that member in the inbox; non-members, the author and mentions inside code are not notified.",
          ),
        dueDate: z
          .string()
          .refine(isIssueDueDate, {
            message: "dueDate must be a valid calendar date YYYY-MM-DD",
          })
          .optional()
          .describe(
            "Date the issue is due, as a calendar date YYYY-MM-DD; omitted means no due date",
          ),
        estimate: z
          .number()
          .int()
          .min(0)
          .max(issueEstimateMax)
          .optional()
          .describe(
            `Estimate size, a whole number 0-${issueEstimateMax}; omitted means no estimate`,
          ),
        kind: z
          .enum(issueKinds)
          .optional()
          .describe(
            "Kind of work: story, task, bug, chore or spike (a time-boxed investigation); defaults to task",
          ),
        labelIds: z
          .array(z.string().min(1))
          .refine((ids) => new Set(ids).size <= issueLabelsMax, {
            message: `at most ${issueLabelsMax} distinct labels per issue`,
          })
          .optional()
          .describe(
            `Ids of active labels (from list_labels), at most ${issueLabelsMax} distinct; archived labels are refused. Omitted means no labels`,
          ),
        milestoneId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Id of a milestone (from list_milestones) of the project given in projectId, which is then required; omitted means no milestone",
          ),
        parentId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Id (not key) of a live issue of the same workspace (from list_issues) that becomes the parent; omitted creates a top-level issue",
          ),
        priority: z
          .enum(issuePriorities)
          .optional()
          .describe(
            "Priority: urgent, high, medium, low or none; defaults to none",
          ),
        projectId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Id of a project of this workspace (from list_projects); omitted leaves the issue outside any project",
          ),
        status: z
          .enum(issueStatuses)
          .optional()
          .describe(
            "Initial status: backlog, todo, in_progress, done or canceled; defaults to todo (backlog becomes todo when cycleId is given)",
          ),
        teamId: z
          .string()
          .min(1)
          .describe(
            "Id of the team that owns the issue (from get_workspace); its key prefixes the issue key",
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Issue title, 1-200 characters after trimming"),
      })
      .strict(),
    run: (ctx, input) =>
      createIssue(ctx.db, {
        actor: ctx.actor,
        assigneeUserId: input.assigneeUserId,
        cycleId: input.cycleId,
        description: input.description,
        dueDate: input.dueDate,
        estimate: input.estimate,
        kind: input.kind,
        labelIds: input.labelIds,
        milestoneId: input.milestoneId,
        parentId: input.parentId,
        priority: input.priority,
        projectId: input.projectId,
        status: input.status,
        teamId: input.teamId,
        title: input.title,
      }).then((created) => ({
        ...created,
        ...urlField(ctx.appUrl, "issue", created.id, ctx.workspaceSlug),
      })),
    scope: "issues:write",
    title: "Create issue",
  }),
  tool({
    description:
      "Updates the title and/or description of an issue and returns { id, title, description } as stored. Omit a field to keep it unchanged; a call that changes nothing records no event. When changing description, expectedDescriptionHash is the lowercase SHA-256 hex `descriptionHash` from get_issue; if omitted the check is skipped and a newer save can be overwritten. A stale hash returns CONFLICT errors.common.staleContent and records no event, notification or mention. In an open collaborative room, a valid-base external description is detected by polling (default 3 seconds) and CRDT-merged against the last checkpoint with uncheckpointed live edits; concurrent changes to the same passage follow CRDT resolution. This call returns its database write, not that later merged result; get_issue can lag live edits by the 10-second checkpoint maxDebounce. Mentions the new description adds ([@Name](mention:<userId>), member ids from get_workspace) notify their members, one notification per person and per description: a member it already notified is not notified again, even after the mention was removed and added back. Refused with errors.issue.deleted on an issue in the trash (restore_issue first).",
    id: "update_issue_content",
    input: z
      .object({
        ...issueIdShape,
        description: z
          .string()
          .max(20_000)
          .optional()
          .describe(
            "New body in plain text or Markdown, up to 20000 characters; an empty string clears it, omitted keeps it. Mentions: [@Name](mention:<userId>) with a member id from get_workspace (members[].id) notifies that member in the inbox; non-members, the author and mentions inside code are not notified. Only mentions the previous description did not have are notified, and each person at most once per description.",
          ),
        expectedDescriptionHash: z
          .string()
          .length(64)
          .optional()
          .describe(
            "Lowercase SHA-256 hex descriptionHash returned by get_issue for the version being edited; used only when description is supplied, otherwise ignored. When omitted, skips stale-content checking and a newer save can be overwritten; a stale value returns CONFLICT errors.common.staleContent",
          ),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "New title, 1-200 characters after trimming; omitted keeps it",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateIssueContent(db, {
        actor,
        description: input.description,
        expectedDescriptionHash: input.expectedDescriptionHash,
        issueId: input.issueId,
        title: input.title,
      }),
    scope: "issues:write",
    title: "Update issue content",
  }),
  tool({
    description:
      "Moves an issue to another status and returns { id, status }; records the change in the activity feed (setting the current status is a no-op). Refused with errors.issue.deleted on an issue in the trash. To mark an issue as a duplicate of another, add_issue_relation with type duplicate links them and cancels the issue unless it is already done or canceled.",
    id: "update_issue_status",
    input: z
      .object({
        ...issueIdShape,
        status: z
          .enum(issueStatuses)
          .describe(
            "New status: backlog (not planned yet), todo, in_progress, done or canceled",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateIssueStatus(db, {
        actor,
        issueId: input.issueId,
        status: input.status,
      }),
    scope: "issues:write",
    title: "Update issue status",
  }),
  tool({
    description:
      "Sets the priority of an issue and returns { id, priority }; records the change in the activity feed (setting the current priority is a no-op). Refused with errors.issue.deleted on an issue in the trash.",
    id: "update_issue_priority",
    input: z
      .object({
        ...issueIdShape,
        priority: z
          .enum(issuePriorities)
          .describe("New priority: urgent, high, medium, low or none"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateIssuePriority(db, {
        actor,
        issueId: input.issueId,
        priority: input.priority,
      }),
    scope: "issues:write",
    title: "Update issue priority",
  }),
  tool({
    description:
      "Assigns an issue to a workspace member, or unassigns it when assigneeUserId is null, and returns { id, assigneeUserId }. A changed assignment is recorded in the activity feed and notifies the issue's audience (its assignee, creator and commenters) except the caller and anyone who turned that notification off; assigning the current assignee again is a no-op. errors.issue.assigneeNotMember: the user is not a member of this workspace (member ids come from get_workspace). Refused with errors.issue.deleted on an issue in the trash.",
    id: "assign_issue",
    input: z
      .object({
        ...issueIdShape,
        assigneeUserId: z
          .string()
          .min(1)
          .nullable()
          .describe(
            "User id of a workspace member (from get_workspace), or null to unassign",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      assignIssue(db, {
        actor,
        assigneeUserId: input.assigneeUserId,
        issueId: input.issueId,
      }),
    scope: "issues:write",
    title: "Assign issue",
  }),
  tool({
    description:
      "Links an issue to a project, or unlinks it when projectId is null, and returns { id, projectId }. Changing the project clears the issue's milestone (a milestone belongs to one project). errors.project.notFound: the project is not in this workspace (project ids come from list_projects). Refused with errors.issue.deleted on an issue in the trash.",
    id: "set_issue_project",
    input: z
      .object({
        ...issueIdShape,
        projectId: z
          .string()
          .min(1)
          .nullable()
          .describe(
            "Project id (from list_projects), or null to remove the issue from its project",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setIssueProject(db, {
        actor,
        issueId: input.issueId,
        projectId: input.projectId,
      }),
    scope: "issues:write",
    title: "Set issue project",
  }),
  tool({
    description:
      "Moves one to 200 issues into another team of this workspace, all-or-nothing, and returns { items: [{ id, previousKey, key, number, url }] } with one entry per moved issue in the order of issueIds (url omitted when the deployment has no canonical base). Each moved issue takes the next number(s) of the destination team's sequence, gets the key <TEAMKEY>-<number>, loses its cycle (cycles belong to one team; re-set it with set_issue_cycle if wanted) and keeps everything else: project, milestone, labels, relations, parent, sub-issues, comments, attachments and subscriptions. The old key (previousKey) becomes a permanent alias: get_issue, search_issues and the assistant context keep resolving it to the issue with its current key, so old links and references stay valid. Issues already in the destination team are ignored (no write, no event for them), and a move that leaves nothing to move writes nothing. One issue.team_changed activity event is recorded per moved issue, through the issue's usual audience and the issue_updates preference. issueIds: 1–200 issue ids (from list_issues or search_issues), distinct. teamId: the destination team id of this workspace, from the teams of get_workspace. errors.issue.notFound: an issueId is not in this workspace. errors.issue.deleted: an issue is in the trash. errors.team.notFound: teamId is not a team of this workspace. errors.issue.tooManyIssues: more than 200 distinct ids. errors.issue.tooManyTeamMoves: an issue already holds 20 aliases of previous team moves; the batch is refused before any write, and its old keys keep answering through the aliases.",
    id: "move_issues_to_team",
    input: z
      .object({
        issueIds: z
          .array(z.string().min(1).max(128))
          .min(1)
          .max(200)
          .describe(
            "1–200 issue ids (from list_issues or search_issues); duplicates are counted once",
          ),
        teamId: z
          .string()
          .min(1)
          .max(128)
          .describe(
            "Destination team id of this workspace (from the teams of get_workspace)",
          ),
      })
      .strict(),
    run: async ({ actor, appUrl, db, workspaceSlug }, input) => {
      const result = await moveIssuesToTeam(db, {
        actor,
        issueIds: input.issueIds,
        teamId: input.teamId,
      })
      return {
        items: result.items.map((item) => ({
          ...item,
          ...urlField(appUrl, "issue", item.id, workspaceSlug),
        })),
      }
    },
    scope: "issues:write",
    title: "Move issues to team",
  }),
  tool({
    description:
      "Links an issue to a milestone of its own project, or clears the link when milestoneId is null, and returns { id, milestoneId }. Set the project first with set_issue_project: errors.milestone.projectRequired means the issue has no project, errors.milestone.projectMismatch that the milestone belongs to another project, errors.milestone.notFound that the id is unknown. Milestone ids come from list_milestones.",
    id: "set_issue_milestone",
    input: z
      .object({
        ...issueIdShape,
        milestoneId: z
          .string()
          .min(1)
          .nullable()
          .describe(
            "Id of a milestone of the issue's project (from list_milestones), or null to clear it",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setIssueMilestone(db, {
        actor,
        issueId: input.issueId,
        milestoneId: input.milestoneId,
      }),
    scope: "issues:write",
    title: "Set issue milestone",
  }),
  tool({
    description:
      "Moves an issue into a cycle of its own team, or out of any cycle when cycleId is null, and returns { id, cycleId, status }. Entering a cycle promotes a backlog issue to todo; leaving one never touches the status. errors.cycle.teamMismatch: the cycle belongs to another team; errors.cycle.alreadyCompleted: the cycle is completed. Cycle ids come from list_cycles (the issue's team id is in get_issue).",
    id: "set_issue_cycle",
    input: z
      .object({
        ...issueIdShape,
        cycleId: z
          .string()
          .min(1)
          .nullable()
          .describe(
            "Id of an open cycle of the issue's team (from list_cycles), or null to take the issue out of its cycle",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setIssueCycle(db, {
        actor,
        cycleId: input.cycleId,
        issueId: input.issueId,
      }),
    scope: "issues:write",
    title: "Set issue cycle",
  }),
  tool({
    description:
      "Sets the due date of an issue or clears it when dueDate is null, returns { id, dueDate } and records the change in the activity feed. Refused with errors.issue.deleted on an issue in the trash.",
    id: "update_issue_due_date",
    input: z
      .object({
        ...issueIdShape,
        dueDate: z
          .string()
          .refine(isIssueDueDate, {
            message: "dueDate must be a valid calendar date YYYY-MM-DD",
          })
          .nullable()
          .describe(
            "Date the issue is due, as a calendar date YYYY-MM-DD, or null to clear it",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateIssueDueDate(db, {
        actor,
        dueDate: input.dueDate,
        issueId: input.issueId,
      }),
    scope: "issues:write",
    title: "Update issue due date",
  }),
  tool({
    description: `Sets the estimate of an issue (whole number 0-${issueEstimateMax}) or clears it when estimate is null, returns { id, estimate } and records the change in the activity feed. Refused with errors.issue.deleted on an issue in the trash.`,
    id: "update_issue_estimate",
    input: z
      .object({
        ...issueIdShape,
        estimate: z
          .number()
          .int()
          .min(0)
          .max(issueEstimateMax)
          .nullable()
          .describe(
            `Estimate size, a whole number 0-${issueEstimateMax}, or null to clear it`,
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateIssueEstimate(db, {
        actor,
        estimate: input.estimate,
        issueId: input.issueId,
      }),
    scope: "issues:write",
    title: "Update issue estimate",
  }),
  tool({
    description:
      "Makes the issue a sub-issue of parentId (any team of the same workspace), or clears the parent when parentId is null, and returns { id, parentId }. errors.issue.parentSelf: the issue cannot be its own parent; errors.issue.parentCycle: the parent is already below the issue; errors.issue.parentInvalid: the parent is not in this workspace; errors.issue.deleted: one of them is in the trash. Issue ids come from list_issues or get_issue.",
    id: "set_issue_parent",
    input: z
      .object({
        ...issueIdShape,
        parentId: z
          .string()
          .min(1)
          .nullable()
          .describe(
            "Id (not key) of the new parent issue (from list_issues), or null to make the issue top-level",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setIssueParent(db, {
        actor,
        issueId: input.issueId,
        parentId: input.parentId,
      }),
    scope: "issues:write",
    title: "Set issue parent",
  }),
  tool({
    description:
      "Adds a comment to an issue as the key's owner and returns { id } (the comment id, also listed by get_issue). The body is plain text or Markdown; a mention [@Name](mention:<userId>) of a workspace member (ids from get_workspace members) notifies that member with an issue.mentioned inbox entry instead of the comment notification, one notification per person and per comment (edits never notify that person again; a new comment is a new source). Refused with errors.issue.deleted on an issue in the trash. To change or remove it later use update_comment or delete_comment.",
    id: "add_comment",
    // `.trim()` first so the ceiling is measured like `normalizeCommentBody`
    // in the command: whitespace around a 20k body does not tip it over.
    input: z
      .object({
        ...issueIdShape,
        body: z
          .string()
          .trim()
          .min(1)
          .max(20_000)
          .describe(
            "Comment text in plain text or Markdown, 1-20000 characters after trimming. Mentions: [@Name](mention:<userId>) with a member id from get_workspace (members[].id) notifies that member in the inbox; non-members, the author and mentions inside code are not notified.",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      addComment(db, { actor, body: input.body, issueId: input.issueId }),
    scope: "issues:write",
    title: "Add comment",
  }),
  tool({
    description:
      "Replaces the body of a comment and returns { id, edited } (edited is false when the body is identical, a no-op). Only the comment's author, still a workspace member, may edit: anyone else gets errors.comment.notAuthor, and a deleted comment gets errors.comment.deleted. Records a comment.updated activity event without the body; mentions the edit adds (see add_comment) notify their members unless this comment already notified them (one notification per person and per comment), the audience is not notified. Comment ids come from get_issue.",
    id: "update_comment",
    input: z
      .object({
        body: z
          .string()
          .trim()
          .min(1)
          .max(20_000)
          .describe(
            "New comment text in plain text or Markdown, 1-20000 characters after trimming. Mentions: [@Name](mention:<userId>) with a member id from get_workspace (members[].id) notifies that member in the inbox; non-members, the author and mentions inside code are not notified. Only mentions the previous body did not have are notified, and each person at most once per comment.",
          ),
        commentId: z
          .string()
          .min(1)
          .describe("Comment id from get_issue (its comments list)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      editComment(db, {
        actor,
        body: input.body,
        commentId: input.commentId,
      }),
    scope: "issues:write",
    title: "Update comment",
  }),
  tool({
    description:
      "Deletes a comment and returns { id, deleted } (deleted is false when it was already deleted, a no-op). Allowed for the comment's author or a workspace owner/admin (the key acts as its owning user); anyone else gets errors.workspace.forbidden. The body is emptied, the row keeps its place in the thread and a comment.deleted event is recorded without the body. Comment ids come from get_issue.",
    id: "delete_comment",
    input: z
      .object({
        commentId: z
          .string()
          .min(1)
          .describe("Comment id from get_issue (its comments list)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      deleteComment(db, { actor, commentId: input.commentId }),
    scope: "issues:write",
    title: "Delete comment",
  }),
  tool({
    description:
      "Moves an issue to the trash and returns { id }: it leaves every list, the cycle, project and milestone counts, the progress and the search; its events stay in the activity history and the inbox hides its title. Idempotent (trashing a trashed issue is a no-op without a second event). There is no permanent delete: restore_issue brings it back, and other writes on a trashed issue fail with errors.issue.deleted until then. To hide an issue but keep it counted, use archive_issue. Issue ids come from list_issues.",
    id: "delete_issue",
    input: z.object(issueIdShape).strict(),
    run: ({ actor, db }, input) =>
      deleteIssue(db, { actor, issueId: input.issueId }),
    scope: "issues:write",
    title: "Delete issue (trash)",
  }),
  tool({
    description:
      "Restores an issue from the trash and returns { id }; an issue that is not in the trash is left unchanged. A trashed issue that was archived comes back archived, hidden from the default views until unarchive_issue. Trashed issue ids come from list_issues with deleted=true.",
    id: "restore_issue",
    input: z.object(issueIdShape).strict(),
    run: ({ actor, db }, input) =>
      restoreIssue(db, { actor, issueId: input.issueId }),
    scope: "issues:write",
    title: "Restore issue",
  }),
  tool({
    description:
      "Archives an issue and returns { id }: it leaves the default lists and views (list_issues shows it with archived=true) but keeps counting in the project, milestone and cycle counts and the progress. Idempotent. errors.issue.deleted: the issue is in the trash (restore_issue first). Use delete_issue to remove an issue instead. Issue ids come from list_issues.",
    id: "archive_issue",
    input: z.object(issueIdShape).strict(),
    run: ({ actor, db }, input) =>
      archiveIssue(db, { actor, issueId: input.issueId }),
    scope: "issues:write",
    title: "Archive issue",
  }),
  tool({
    description:
      "Unarchives an issue and returns { id }: it comes back to the default lists and views. Idempotent. errors.issue.deleted: the issue is in the trash (restore_issue first). Archived issue ids come from list_issues with archived=true.",
    id: "unarchive_issue",
    input: z.object(issueIdShape).strict(),
    run: ({ actor, db }, input) =>
      unarchiveIssue(db, { actor, issueId: input.issueId }),
    scope: "issues:write",
    title: "Unarchive issue",
  }),
]
