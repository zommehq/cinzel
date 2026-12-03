// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { issuePriorities } from "@/lib/issue-fields"
import {
  projectStatuses,
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"
import type { LiveRoomProjectMetadata } from "@/server/collab/live-room-rpc"
import {
  archiveProject,
  createProject,
  getProject,
  listProjectIssues,
  listProjects,
  normalizeProjectDescription,
  restoreProject,
  trashProject,
  unarchiveProject,
  updateProject,
} from "@/server/commands/project"
import {
  listProjectUpdates,
  postProjectUpdate,
} from "@/server/commands/project-update"
import {
  liveRoomReadOverride,
  liveRoomWriteBaseHash,
  liveRoomWriteOverride,
  type McpTool,
} from "../types"
import { projectPlanningDateInput, tool } from "./shared"
import { urlField } from "./urls"

/** Tools of the `projects` area, including project updates. */
export const PROJECT_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    id: "archive_project",
    title: "Archive project",
    description:
      "Archives the project independently of its status; it stays editable and accessible by direct link. Owner and admin only, using the persisted membership (API keys follow their owner). FORBIDDEN errors.workspace.forbidden means the owner is not admin; NOT_FOUND errors.project.notFound is an unknown or foreign project. VALIDATION errors.project.deleted refuses archive/unarchive while trashed. Idempotent repeated calls return { id } without another event.",
    input: z
      .object({
        projectId: z
          .string()
          .min(1)
          .describe("Project id returned by list_projects or get_project"),
      })
      .strict(),
    scope: "projects:write",
    run: ({ actor, db }, input) => archiveProject(db, { actor, ...input }),
  }),
  tool({
    id: "unarchive_project",
    title: "Unarchive project",
    description:
      "Unarchives a live project and returns it to default lists. Owner and admin only, using the persisted membership (API keys follow their owner). FORBIDDEN errors.workspace.forbidden means the owner is not admin; NOT_FOUND errors.project.notFound is an unknown or foreign project. VALIDATION errors.project.deleted refuses archive/unarchive while trashed. Idempotent repeated calls return { id } without another event.",
    input: z
      .object({
        projectId: z
          .string()
          .min(1)
          .describe("Project id returned by list_projects or get_project"),
      })
      .strict(),
    scope: "projects:write",
    run: ({ actor, db }, input) => unarchiveProject(db, { actor, ...input }),
  }),
  tool({
    id: "trash_project",
    title: "Trash project",
    description:
      "Moves an archived project and all its live issues, including archived issues, to the trash atomically. Read expectedIssueCount from get_project.project.liveIssueCount and confirm it before calling. VALIDATION errors.project.notArchived means archive first; CONFLICT errors.project.issueCountChanged means refresh get_project and confirm the new count. No permanent deletion and no per-issue inbox notifications. Owner and admin only, using the persisted membership (API keys follow their owner). FORBIDDEN errors.workspace.forbidden means the owner is not admin; NOT_FOUND errors.project.notFound is an unknown or foreign project. VALIDATION errors.project.deleted refuses archive/unarchive while trashed. Idempotent repeated calls return { id } without another event.",
    input: z
      .object({
        projectId: z
          .string()
          .min(1)
          .describe("Project id returned by list_projects or get_project"),
        expectedIssueCount: z
          .number()
          .int()
          .nonnegative()
          .describe(
            "Confirmed liveIssueCount from get_project.project, including archived issues",
          ),
      })
      .strict(),
    scope: "projects:write",
    run: ({ actor, db }, input) => trashProject(db, { actor, ...input }),
  }),
  tool({
    id: "restore_project",
    title: "Restore project",
    description:
      "Restores a project, still archived, and only the issues trashed along with it; older issue trash is preserved. Owner and admin only, using the persisted membership (API keys follow their owner). FORBIDDEN errors.workspace.forbidden means the owner is not admin; NOT_FOUND errors.project.notFound is an unknown or foreign project. VALIDATION errors.project.deleted refuses archive/unarchive while trashed. Idempotent repeated calls return { id } without another event.",
    input: z
      .object({
        projectId: z
          .string()
          .min(1)
          .describe("Project id returned by list_projects or get_project"),
      })
      .strict(),
    scope: "projects:write",
    run: ({ actor, db }, input) => restoreProject(db, { actor, ...input }),
  }),
  tool({
    description:
      "Lists live, unarchived projects of the workspace by default; includeArchived includes archived projects and deleted lists only trash. Lists projects, most recently updated first: { items } with id, name, description, status, priority, health (copied from the latest update) and healthState (none before the first update, missing_update when the latest update is more than 7 days old, not_expected once completed or canceled), lead (leadUserId, name, e-mail), primary team (id, key, name), start date, target date, lastUpdateAt, issue counts (totalIssues and completedIssues, trashed issues excluded), initiativeId, initiativeName and the app url. Project ids feed get_project, update_project, post_project_update, create_issue and the progress tools.",
    id: "list_projects",
    input: z
      .object({
        includeArchived: z
          .boolean()
          .optional()
          .describe(
            "Include archived projects in the live list; defaults to false",
          ),
        deleted: z
          .boolean()
          .optional()
          .describe("List only trashed projects; defaults to false"),
      })
      .strict(),
    run: async (ctx, input) => ({
      items: (await listProjects(ctx.db, ctx.actor, input)).map((row) => ({
        ...row,
        ...urlField(ctx.appUrl, "project", row.id, ctx.workspaceSlug),
      })),
    }),
    scope: "workspace:read",
    title: "List projects",
  }),
  tool({
    description:
      "Returns { project, issues? } for one project: the same fields as a list_projects row (priority, start date, target date, health, initiativeId, initiativeName, issue counts) plus archivedAt, deletedAt, deletedByUserId, liveIssueCount (all issues with no deletedAt, including archived issues; use it as expectedIssueCount for trash_project) and latestUpdate (body, health, author, createdAt). The project includes `descriptionHash`, a lowercase SHA-256 hex hash of the description this response reports; pass it as expectedDescriptionHash to update_project to reject a stale save. While the project description is open in a collaborative room and the server has the live read enabled, `description` and `descriptionHash` carry the live room content and its hash, not the stored checkpoint (which lags live edits); every other field still comes from the database, and a live read that is refused or times out fails the call with FORBIDDEN errors.workspace.forbidden or TIMEOUT instead of silently answering with the stale checkpoint. The `issues` field (issues linked to the project) is only present when the key also has issues:read; otherwise it is omitted. Project ids come from list_projects. NOT_FOUND errors.project.notFound: the id is not in this workspace.",
    id: "get_project",
    input: z
      .object({
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: async (ctx, input) => {
      const { actor, db } = ctx
      const project = await getProject(db, {
        actor,
        projectId: input.projectId,
      })
      // The live-room read runs only after the command authorized the
      // target (a foreign or unknown id never reaches the hub): it replaces
      // the description text and its hash together, and nothing else.
      const live = await liveRoomReadOverride(ctx, "project", project.id)
      const detail = {
        ...project,
        ...urlField(ctx.appUrl, "project", project.id, ctx.workspaceSlug),
        ...(live
          ? { description: live.content, descriptionHash: live.contentHash }
          : {}),
      }
      // The tool lives under workspace:read; issue data stays behind
      // issues:read, the same boundary that hides get_issue/list_issues.
      if (!actor.scopes.includes("issues:read")) return { project: detail }
      const issues = (
        await listProjectIssues(db, { actor, projectId: input.projectId })
      ).map((row) => ({
        ...row,
        ...urlField(ctx.appUrl, "issue", row.id, ctx.workspaceSlug),
      }))
      return { issues, project: detail }
    },
    scope: "workspace:read",
    title: "Get project",
  }),
  tool({
    description:
      "Lists the updates of one project, newest first: { items: [{ id, body, health (on_track, at_risk or off_track), author, createdAt }] }. Read-only; post one with post_project_update. Project ids come from list_projects; an id outside the workspace returns an empty list.",
    id: "list_project_updates",
    input: z
      .object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Most recent updates to return, 1-100. Defaults to 100"),
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listProjectUpdates(db, {
        actor,
        limit: input.limit,
        projectId: input.projectId,
      }),
    }),
    scope: "workspace:read",
    title: "List project updates",
  }),
  tool({
    description:
      "Creates a project in the workspace with status planned and no health, and returns it in the list_projects row shape plus latestUpdate and url. Set the lead, status or initiative afterwards with update_project and link_initiative_project. Dates are YYYY-MM-DD in the planning window (2000-01-01 up to today (UTC) + 20 years) and start must fall on or before target. Any member may create. Errors (VALIDATION): errors.project.startDateAfterTarget, errors.project.startDateInvalid, errors.project.targetDateInvalid, errors.project.nameRequired, errors.common.nameTooLong, errors.project.descriptionTooLong; NOT_FOUND errors.team.notFound.",
    id: "create_project",
    input: z
      .object({
        description: z
          .string()
          .max(20_000)
          .optional()
          .describe(
            "Markdown description, trimmed, at most 20,000 characters. Defaults to empty",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("Project name, trimmed, 1-80 characters"),
        primaryTeamId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Team id from get_workspace that owns the project. Omit for no primary team",
          ),
        priority: z
          .enum(issuePriorities)
          .optional()
          .describe(
            "Project priority, the same scale as issues: urgent, high, medium, low or none. Defaults to none",
          ),
        startDate: projectPlanningDateInput
          .nullable()
          .optional()
          .describe(
            "Planned start, YYYY-MM-DD within 2000-01-01 and today (UTC) + 20 years, on or before targetDate. Omit or null for none; the progress series starts here (else at creation)",
          ),
        targetDate: projectPlanningDateInput
          .nullable()
          .optional()
          .describe(
            "Planned delivery date, YYYY-MM-DD within 2000-01-01 and today (UTC) + 20 years, on or after startDate. Omit or null for none",
          ),
      })
      .strict(),
    run: (ctx, input) =>
      createProject(ctx.db, {
        actor: ctx.actor,
        description: input.description,
        name: input.name,
        primaryTeamId: input.primaryTeamId,
        priority: input.priority,
        startDate: input.startDate,
        targetDate: input.targetDate,
      }).then((project) => ({
        ...project,
        ...urlField(ctx.appUrl, "project", project.id, ctx.workspaceSlug),
      })),
    scope: "projects:write",
    title: "Create project",
  }),
  tool({
    description:
      "Posts a status update to a project and copies its health to the project in the same write (the only way to set project health); returns the update { id, body, health, author, createdAt }. Updates are append-only; the project lead (when a member other than the author) is notified. Post one at least every 7 days, or the project reads healthState missing_update. Project ids come from list_projects. Errors: VALIDATION errors.projectUpdate.projectClosed (the project is completed or canceled), errors.projectUpdate.bodyRequired, errors.projectUpdate.bodyTooLong; NOT_FOUND errors.project.notFound.",
    id: "post_project_update",
    input: z
      .object({
        body: z
          .string()
          .trim()
          .min(1)
          .max(projectUpdateBodyMax)
          .describe(
            "Markdown text of the update (progress, risks, next steps), trimmed, 1-20,000 characters",
          ),
        health: z
          .enum(projectUpdateHealths)
          .describe(
            "Health this update reports and copies to the project: on_track, at_risk or off_track",
          ),
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      postProjectUpdate(db, {
        actor,
        body: input.body,
        health: input.health,
        projectId: input.projectId,
      }),
    scope: "projects:write",
    title: "Post project update",
  }),
  tool({
    description:
      "Updates a project's status, lead, primary team, name, description, priority or dates and returns the project detail object directly (the get_project project fields: id, name, status, lead, primary team, dates, health, latestUpdate and the rest), without the { project } wrapper, issues or url. Every field but projectId is optional: omit it to keep it unchanged, or send null to clear leadUserId, primaryTeamId, startDate or targetDate. When changing description, expectedDescriptionHash is the lowercase SHA-256 hex `descriptionHash` from get_project; if omitted the check is skipped and a newer save can be overwritten. A stale hash returns CONFLICT errors.common.staleContent and records no change. While the description is open in a collaborative room and the server has the live write enabled, the new description, its base and every other accepted field go to the room in one write and the room's applied response comes back: the base is then required (send the descriptionHash get_project reports, which carries the live text), an omitted or stale base is refused with CONFLICT errors.common.staleContent, a refused room write fails the call with FORBIDDEN errors.workspace.forbidden and records no database change, and a TIMEOUT fails the call without any further write here but may still have applied in the room (the answer can be lost after the commit): re-read the record with get_project before retrying. The hub confirming no live room keeps the database behavior described here. Dates are YYYY-MM-DD (2000-01-01 up to today (UTC) + 20 years) and the resulting start must fall on or before the resulting target. health is never settable here: use post_project_update. Initiative links use link_initiative_project. Project ids come from list_projects. Errors: VALIDATION errors.project.startDateAfterTarget, errors.project.leadNotMember, errors.project.statusInvalid, CONFLICT errors.common.conflict (a concurrent edit won: retry) or errors.common.staleContent; NOT_FOUND errors.project.notFound, errors.team.notFound.",
    id: "update_project",
    input: z
      .object({
        description: z
          .string()
          .trim()
          .max(20_000)
          .optional()
          .describe(
            "New Markdown description, trimmed, at most 20,000 characters; an empty string clears it. Omit to keep",
          ),
        expectedDescriptionHash: z
          .string()
          .length(64)
          .optional()
          .describe(
            "Lowercase SHA-256 hex descriptionHash returned by get_project for the version being edited; used only when description is supplied, otherwise ignored. When omitted, skips stale-content checking and a newer save can be overwritten; a stale value returns CONFLICT errors.common.staleContent. While a collaborative room holds the description this base is required: the write goes to the room, and an omitted or malformed hash reaches it as no base and conflicts",
          ),
        leadUserId: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe(
            "Lead's user id from get_workspace members (must be a member); null clears the lead. Omit to keep",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe("New project name, trimmed, 1-80 characters. Omit to keep"),
        primaryTeamId: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe(
            "Primary team id from get_workspace; null clears it. Omit to keep",
          ),
        projectId: z.string().min(1).describe("Project id from list_projects"),
        priority: z
          .enum(issuePriorities)
          .optional()
          .describe(
            "Priority on the issue scale: urgent, high, medium, low or none. Omit to keep",
          ),
        startDate: projectPlanningDateInput
          .nullable()
          .optional()
          .describe(
            "Planned start, YYYY-MM-DD within 2000-01-01 and today (UTC) + 20 years; null clears it. Omit to keep",
          ),
        status: z
          .enum(projectStatuses)
          .optional()
          .describe(
            "Lifecycle status: planned, in_progress, paused, completed or canceled (completed and canceled close the project to new updates). Omit to keep",
          ),
        targetDate: projectPlanningDateInput
          .nullable()
          .optional()
          .describe(
            "Planned delivery date, YYYY-MM-DD within 2000-01-01 and today (UTC) + 20 years; null clears it. Omit to keep",
          ),
      })
      .strict(),
    run: async (ctx, input) => {
      const canonical = () =>
        updateProject(ctx.db, {
          actor: ctx.actor,
          description: input.description,
          expectedDescriptionHash: input.expectedDescriptionHash,
          leadUserId: input.leadUserId,
          name: input.name,
          primaryTeamId: input.primaryTeamId,
          projectId: input.projectId,
          priority: input.priority,
          startDate: input.startDate,
          status: input.status,
          targetDate: input.targetDate,
        })
      // Only a text change takes the room path: a metadata-only update
      // follows the existing command, and without a configured writer (or
      // with the hub confirming no room) the command runs as always.
      if (input.description === undefined) return canonical()
      const metadata: LiveRoomProjectMetadata = {
        ...(input.leadUserId !== undefined
          ? { leadUserId: input.leadUserId }
          : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.primaryTeamId !== undefined
          ? { primaryTeamId: input.primaryTeamId }
          : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.startDate !== undefined
          ? { startDate: input.startDate }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.targetDate !== undefined
          ? { targetDate: input.targetDate }
          : {}),
      }
      return liveRoomWriteOverride(
        ctx,
        "project",
        input.projectId,
        {
          baseHash: liveRoomWriteBaseHash(input.expectedDescriptionHash),
          content: normalizeProjectDescription(input.description),
          metadata,
        },
        canonical,
      )
    },
    scope: "projects:write",
    title: "Update project",
  }),
]
