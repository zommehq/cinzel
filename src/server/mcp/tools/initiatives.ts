// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { initiativeStatuses } from "@/lib/initiative-fields"
import { issuePriorities } from "@/lib/issue-fields"
import {
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"
import type { LiveRoomInitiativeMetadata } from "@/server/collab/live-room-rpc"
import {
  createInitiative,
  getInitiative,
  linkInitiativeProject,
  listInitiatives,
  listInitiativeUpdates,
  normalizeInitiativeDescription,
  postInitiativeUpdate,
  unlinkInitiativeProject,
  updateInitiative,
} from "@/server/commands/initiative"
import {
  liveRoomReadOverride,
  liveRoomWriteBaseHash,
  liveRoomWriteOverride,
  type McpTool,
} from "../types"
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
      "Returns { initiative } for one initiative: the list_initiatives fields (status, priority, owner, target date, health) plus its linked projects and latestUpdate (body, health, author, createdAt). The initiative includes `descriptionHash`, a lowercase SHA-256 hex hash of the description this response reports; pass it as expectedDescriptionHash to update_initiative to reject a stale save. While the initiative description is open in a collaborative room and the server has the live read enabled, `description` and `descriptionHash` carry the live room content and its hash, not the stored checkpoint (which lags live edits); every other field still comes from the database, and a live read that is refused or times out fails the call with FORBIDDEN errors.workspace.forbidden or TIMEOUT instead of silently answering with the stale checkpoint. Read-only. Initiative ids come from list_initiatives. NOT_FOUND errors.initiative.notFound: the id is not in this workspace.",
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
      // Authorized by the command first; the live room replaces only the
      // description text and its hash, keeping projects and updates intact.
      const live = await liveRoomReadOverride(ctx, "initiative", initiative.id)
      return {
        initiative: {
          ...initiative,
          ...urlField(
            ctx.appUrl,
            "initiative",
            initiative.id,
            ctx.workspaceSlug,
          ),
          ...(live
            ? {
                description: live.content,
                descriptionHash: live.contentHash,
              }
            : {}),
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
      "Updates the name, description, status, priority, targetDate and/or ownerUserId of one initiative and returns the initiative detail object directly (the get_initiative initiative fields, without the { initiative } wrapper or url); omit a field to keep it unchanged. When changing description, expectedDescriptionHash is the lowercase SHA-256 hex `descriptionHash` from get_initiative; if omitted the check is skipped and a newer save can be overwritten. A stale hash returns CONFLICT errors.common.staleContent and records no change. While the description is open in a collaborative room and the server has the live write enabled, the new description, its base and every other accepted field go to the room in one write and the room's applied response comes back: the base is then required (send the descriptionHash get_initiative reports, which carries the live text), an omitted or stale base is refused with CONFLICT errors.common.staleContent, a refused room write fails the call with FORBIDDEN errors.workspace.forbidden and records no database change, and a TIMEOUT fails the call without any further write here but may still have applied in the room (the answer can be lost after the commit): re-read the record with get_initiative before retrying. The hub confirming no live room keeps the database behavior described here. Health cannot be set here: use post_initiative_update. Project links use link_initiative_project and unlink_initiative_project. Initiative ids come from list_initiatives. Errors: NOT_FOUND errors.initiative.notFound; VALIDATION errors.initiative.ownerNotMember, errors.initiative.targetDateInvalid, CONFLICT errors.common.conflict (a concurrent edit won: retry) or errors.common.staleContent.",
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
            "Lowercase SHA-256 hex descriptionHash returned by get_initiative for the version being edited; used only when description is supplied, otherwise ignored. When omitted, skips stale-content checking and a newer save can be overwritten; a stale value returns CONFLICT errors.common.staleContent. While a collaborative room holds the description this base is required: the write goes to the room, and an omitted or malformed hash reaches it as no base and conflicts",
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
    run: async (ctx, input) => {
      const canonical = () =>
        updateInitiative(ctx.db, {
          actor: ctx.actor,
          description: input.description,
          expectedDescriptionHash: input.expectedDescriptionHash,
          initiativeId: input.initiativeId,
          name: input.name,
          ownerUserId: input.ownerUserId,
          priority: input.priority,
          status: input.status,
          targetDate: input.targetDate,
        })
      // Only a text change takes the room path: a metadata-only update
      // follows the existing command, and without a configured writer (or
      // with the hub confirming no room) the command runs as always.
      if (input.description === undefined) return canonical()
      const metadata: LiveRoomInitiativeMetadata = {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.ownerUserId !== undefined
          ? { ownerUserId: input.ownerUserId }
          : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.targetDate !== undefined
          ? { targetDate: input.targetDate }
          : {}),
      }
      return liveRoomWriteOverride(
        ctx,
        "initiative",
        input.initiativeId,
        {
          baseHash: liveRoomWriteBaseHash(input.expectedDescriptionHash),
          content: normalizeInitiativeDescription(input.description),
          metadata,
        },
        canonical,
      )
    },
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
