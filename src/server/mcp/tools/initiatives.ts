// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { initiativeStatuses } from "@/lib/initiative-fields"
import { issuePriorities } from "@/lib/issue-fields"
import {
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"
import {
  createInitiative,
  getInitiative,
  linkInitiativeProject,
  listInitiatives,
  listInitiativeUpdates,
  postInitiativeUpdate,
  unlinkInitiativeProject,
  updateInitiative,
} from "@/server/commands/initiative"
import type { McpTool } from "../types"
import { emptyInput, isoDateInput, tool } from "./shared"
import { urlField } from "./urls"

/** Tools of the `initiatives` area. */
export const INITIATIVE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists every initiative (workspace-level strategic objective grouping projects) with id, name, description, status, priority, owner (ownerUserId, name, e-mail), target date, health copied from the latest update and the derived healthState (none before the first update, missing_update when the latest update is more than 7 days old, not_expected once completed), lastUpdateAt, activeProjectCount (linked projects not completed or canceled) versus totalProjectCount, and the app url. Read-only. Initiative ids feed get_initiative, update_initiative, post_initiative_update and link_initiative_project.",
    id: "list_initiatives",
    input: emptyInput,
    run: async (ctx) => ({
      items: (await listInitiatives(ctx.db, ctx.actor)).map((row) => ({
        ...row,
        ...urlField(ctx.appUrl, "initiative", row.id, ctx.workspaceSlug),
      })),
    }),
    scope: "workspace:read",
    title: "List initiatives",
  }),
  tool({
    description:
      "Returns { initiative } for one initiative: the list_initiatives fields (status, priority, owner, target date, health) plus its linked projects and latestUpdate (body, health, author, createdAt). The initiative includes `descriptionHash`, a lowercase SHA-256 hex hash of the stored description; pass it as expectedDescriptionHash to update_initiative to reject a stale save. Read-only. Initiative ids come from list_initiatives. NOT_FOUND errors.initiative.notFound: the id is not in this workspace.",
    id: "get_initiative",
    input: z
      .object({
        initiativeId: z
          .string()
          .min(1)
          .describe("Initiative id from list_initiatives"),
      })
      .strict(),
    run: async (ctx, input) => {
      const initiative = await getInitiative(ctx.db, {
        actor: ctx.actor,
        initiativeId: input.initiativeId,
      })
      return {
        initiative: {
          ...initiative,
          ...urlField(
            ctx.appUrl,
            "initiative",
            initiative.id,
            ctx.workspaceSlug,
          ),
        },
      }
    },
    scope: "workspace:read",
    title: "Get initiative",
  }),
  tool({
    description:
      "Lists the updates of one initiative, newest first: { items: [{ id, body, health (on_track, at_risk or off_track), author, createdAt }] }. Read-only; post one with post_initiative_update. Initiative ids come from list_initiatives; an id outside the workspace returns an empty list.",
    id: "list_initiative_updates",
    input: z
      .object({
        initiativeId: z
          .string()
          .min(1)
          .describe("Initiative id from list_initiatives"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Most recent updates to return, 1-100. Defaults to 100"),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listInitiativeUpdates(db, {
        actor,
        initiativeId: input.initiativeId,
        limit: input.limit,
      }),
    }),
    scope: "workspace:read",
    title: "List initiative updates",
  }),
  tool({
    description:
      "Creates an initiative (a workspace-level objective that groups projects) and returns the initiative detail object directly (the get_initiative initiative fields, without the { initiative } wrapper) plus its app url, with no projects yet: link them with link_initiative_project. Health is copied from post_initiative_update and cannot be set directly; only the owner may post the first update. Any member may create. Errors: VALIDATION errors.initiative.ownerNotMember, errors.initiative.targetDateInvalid, errors.initiative.nameRequired, errors.common.nameTooLong, errors.initiative.descriptionTooLong.",
    id: "create_initiative",
    input: z
      .object({
        description: z
          .string()
          .max(20_000)
          .optional()
          .describe(
            "Markdown description, at most 20,000 characters. Defaults to empty",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("Initiative name, trimmed, 1-80 characters"),
        ownerUserId: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe(
            "Member user id from get_workspace; defaults to the key owner, null leaves it without owner",
          ),
        priority: z
          .enum(issuePriorities)
          .optional()
          .describe(
            "Priority on the issue scale: urgent, high, medium, low or none. Defaults to none",
          ),
        status: z
          .enum(initiativeStatuses)
          .optional()
          .describe(
            "planned (accepted, not started), active (in progress) or completed (closed to new updates). Defaults to planned",
          ),
        targetDate: isoDateInput
          .nullable()
          .optional()
          .describe(
            "Target date, a real calendar date YYYY-MM-DD. Omit or null for none",
          ),
      })
      .strict(),
    run: (ctx, input) =>
      createInitiative(ctx.db, {
        actor: ctx.actor,
        description: input.description,
        name: input.name,
        ownerUserId: input.ownerUserId,
        priority: input.priority,
        status: input.status,
        targetDate: input.targetDate,
      }).then((initiative) => ({
        ...initiative,
        ...urlField(ctx.appUrl, "initiative", initiative.id, ctx.workspaceSlug),
      })),
    scope: "initiatives:write",
    title: "Create initiative",
  }),
  tool({
    description:
      "Updates the name, description, status, priority, targetDate and/or ownerUserId of one initiative and returns the initiative detail object directly (the get_initiative initiative fields, without the { initiative } wrapper or url); omit a field to keep it unchanged. When changing description, expectedDescriptionHash is the lowercase SHA-256 hex `descriptionHash` from get_initiative; if omitted the check is skipped and a newer save can be overwritten. A stale hash returns CONFLICT errors.common.staleContent and records no change. Health cannot be set here: use post_initiative_update. Project links use link_initiative_project and unlink_initiative_project. Initiative ids come from list_initiatives. Errors: NOT_FOUND errors.initiative.notFound; VALIDATION errors.initiative.ownerNotMember, errors.initiative.targetDateInvalid, CONFLICT errors.common.conflict (a concurrent edit won: retry) or errors.common.staleContent.",
    id: "update_initiative",
    input: z
      .object({
        description: z
          .string()
          .max(20_000)
          .optional()
          .describe(
            "New Markdown description, at most 20,000 characters; an empty string clears it. Omit to keep",
          ),
        expectedDescriptionHash: z
          .string()
          .length(64)
          .optional()
          .describe(
            "Lowercase SHA-256 hex descriptionHash returned by get_initiative for the version being edited; used only when description is supplied, otherwise ignored. When omitted, skips stale-content checking and a newer save can be overwritten; a stale value returns CONFLICT errors.common.staleContent",
          ),
        initiativeId: z
          .string()
          .min(1)
          .describe("Initiative id from list_initiatives"),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe(
            "New initiative name, trimmed, 1-80 characters. Omit to keep",
          ),
        ownerUserId: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe(
            "Member user id from get_workspace; null clears the owner. Omit to keep",
          ),
        priority: z
          .enum(issuePriorities)
          .optional()
          .describe(
            "Priority on the issue scale: urgent, high, medium, low or none. Omit to keep",
          ),
        status: z
          .enum(initiativeStatuses)
          .optional()
          .describe(
            "planned, active or completed (completed closes it to new updates). Omit to keep",
          ),
        targetDate: isoDateInput
          .nullable()
          .optional()
          .describe(
            "Target date, a real calendar date YYYY-MM-DD; null clears it. Omit to keep",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateInitiative(db, {
        actor,
        description: input.description,
        expectedDescriptionHash: input.expectedDescriptionHash,
        initiativeId: input.initiativeId,
        name: input.name,
        ownerUserId: input.ownerUserId,
        priority: input.priority,
        status: input.status,
        targetDate: input.targetDate,
      }),
    scope: "initiatives:write",
    title: "Update initiative",
  }),
  tool({
    description:
      "Links a project to an initiative and returns the initiative detail object directly (the get_initiative initiative fields, without the { initiative } wrapper or url) with the project now counted. A project belongs to at most one initiative: linking a project that is already in this initiative is a no-op, and one in another initiative is refused with VALIDATION errors.initiative.projectAlreadyLinked (unlink_initiative_project it there first). Ids come from list_initiatives and list_projects. NOT_FOUND errors.initiative.notFound or errors.project.notFound: an id is not in this workspace.",
    id: "link_initiative_project",
    input: z
      .object({
        initiativeId: z
          .string()
          .min(1)
          .describe("Initiative id from list_initiatives"),
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      linkInitiativeProject(db, {
        actor,
        initiativeId: input.initiativeId,
        projectId: input.projectId,
      }),
    scope: "initiatives:write",
    title: "Link initiative project",
  }),
  tool({
    description:
      "Removes one project from an initiative and returns the initiative detail object directly (the get_initiative initiative fields, without the { initiative } wrapper or url) with the project no longer counted; the project itself is untouched. Ids come from get_initiative (its projects) or list_projects (initiativeId). Errors: NOT_FOUND errors.initiative.projectNotLinked (the project is not in this initiative), errors.initiative.notFound, errors.project.notFound.",
    id: "unlink_initiative_project",
    input: z
      .object({
        initiativeId: z
          .string()
          .min(1)
          .describe("Initiative id from list_initiatives"),
        projectId: z.string().min(1).describe("Project id from list_projects"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      unlinkInitiativeProject(db, {
        actor,
        initiativeId: input.initiativeId,
        projectId: input.projectId,
      }),
    scope: "initiatives:write",
    title: "Unlink initiative project",
  }),
  tool({
    description:
      "Posts a status update to an initiative and copies its health to the initiative in the same write (the only way to set initiative health); returns the update { id, body, health, author, createdAt }. Append-only; the owner is notified when still a member, not the author, and their initiative_update notifications are on. Initiative ids come from list_initiatives. Errors (VALIDATION): errors.initiativeUpdate.ownerFirst (the first update may only be posted by the owner: ask them, or set ownerUserId with update_initiative), errors.initiativeUpdate.closed (the initiative is completed), errors.initiativeUpdate.bodyRequired, errors.initiativeUpdate.bodyTooLong; NOT_FOUND errors.initiative.notFound.",
    id: "post_initiative_update",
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
            "Health this update reports and copies to the initiative: on_track, at_risk or off_track",
          ),
        initiativeId: z
          .string()
          .min(1)
          .describe("Initiative id from list_initiatives"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      postInitiativeUpdate(db, {
        actor,
        body: input.body,
        health: input.health,
        initiativeId: input.initiativeId,
      }),
    scope: "initiatives:write",
    title: "Post initiative update",
  }),
]
