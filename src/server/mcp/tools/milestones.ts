// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  completeMilestone,
  createMilestone,
  deleteMilestone,
  listMilestones,
  reopenMilestone,
  reorderMilestones,
  updateMilestone,
} from "@/server/commands/milestone"
import type { McpTool } from "../types"
import { isoDateInput, tool } from "./shared"

/** Tools of the `milestones` area. */
export const MILESTONE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the milestones of one project in manual order (position) as { items }, each with id, name, description, targetDate, position, completedAt, status (completed, current = the first open one in order, upcoming = open ones after it), current, doneCount and totalCount (done issues over issues that are not canceled). errors.project.notFound: unknown project. Project ids come from list_projects.",
    id: "list_milestones",
    input: z
      .object({
        projectId: z
          .string()
          .min(1)
          .describe(
            "Id of the project whose milestones to list (from list_projects)",
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listMilestones(db, { actor, projectId: input.projectId }),
    }),
    scope: "workspace:read",
    title: "List milestones",
  }),
  tool({
    description:
      "Creates a milestone at the end of a project's manual order and returns it with the list_milestones fields. Change the order later with reorder_milestones; link issues with set_issue_milestone or create_issue. errors.project.notFound: unknown project. Project ids come from list_projects.",
    id: "create_milestone",
    input: z
      .object({
        description: z
          .string()
          .trim()
          .max(20_000)
          .optional()
          .describe(
            "What the milestone delivers, plain text or Markdown up to 20000 characters; omitted means empty",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("Milestone name, 1-80 characters after trimming"),
        projectId: z
          .string()
          .min(1)
          .describe(
            "Id of the project that owns the milestone (from list_projects)",
          ),
        targetDate: isoDateInput
          .nullable()
          .optional()
          .describe(
            "Date the milestone should be reached, YYYY-MM-DD; omitted or null means no target date",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      createMilestone(db, {
        actor,
        description: input.description,
        name: input.name,
        projectId: input.projectId,
        targetDate: input.targetDate,
      }),
    scope: "projects:write",
    title: "Create milestone",
  }),
  tool({
    description:
      "Updates a milestone's name, description and/or targetDate and returns it with the list_milestones fields. Omit a field to keep it unchanged; the order has reorder_milestones and completion has complete_milestone/reopen_milestone. errors.milestone.notFound: unknown milestone. Milestone ids come from list_milestones.",
    id: "update_milestone",
    input: z
      .object({
        description: z
          .string()
          .trim()
          .max(20_000)
          .optional()
          .describe(
            "New description, up to 20000 characters; an empty string clears it, omitted keeps it",
          ),
        milestoneId: z
          .string()
          .min(1)
          .describe("Id of the milestone to update (from list_milestones)"),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe(
            "New name, 1-80 characters after trimming; omitted keeps it",
          ),
        targetDate: isoDateInput
          .nullable()
          .optional()
          .describe(
            "New target date YYYY-MM-DD, null to clear it, omitted to keep it",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateMilestone(db, {
        actor,
        description: input.description,
        milestoneId: input.milestoneId,
        name: input.name,
        targetDate: input.targetDate,
      }),
    scope: "projects:write",
    title: "Update milestone",
  }),
  tool({
    description:
      "Marks a milestone completed and returns it; open issues stay linked, and completing a completed milestone is a no-op. The next open milestone in order becomes the current one. Undo with reopen_milestone. Milestone ids come from list_milestones.",
    id: "complete_milestone",
    input: z
      .object({
        milestoneId: z
          .string()
          .min(1)
          .describe("Id of the milestone to complete (from list_milestones)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      completeMilestone(db, { actor, milestoneId: input.milestoneId }),
    scope: "projects:write",
    title: "Complete milestone",
  }),
  tool({
    description:
      "Reopens a completed milestone (clears completedAt) and returns it; an open milestone is returned unchanged. Milestone ids come from list_milestones.",
    id: "reopen_milestone",
    input: z
      .object({
        milestoneId: z
          .string()
          .min(1)
          .describe("Id of the milestone to reopen (from list_milestones)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      reopenMilestone(db, { actor, milestoneId: input.milestoneId }),
    scope: "projects:write",
    title: "Reopen milestone",
  }),
  tool({
    description:
      "Deletes a milestone and returns { id }; each issue still linked to it is unlinked (the issue itself stays) with the change recorded in the activity feed. To close a milestone without losing it, use complete_milestone. Milestone ids come from list_milestones.",
    id: "delete_milestone",
    input: z
      .object({
        milestoneId: z
          .string()
          .min(1)
          .describe("Id of the milestone to delete (from list_milestones)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      deleteMilestone(db, { actor, milestoneId: input.milestoneId }),
    scope: "projects:write",
    title: "Delete milestone",
  }),
  tool({
    description:
      "Sets the manual order of a project's milestones and returns them in the new order with the list_milestones fields. milestoneIds must list every milestone of the project exactly once: take the ids from list_milestones and send them rearranged. A missing, repeated or foreign id is refused with errors.milestone.orderInvalid (re-read list_milestones and retry). The first open milestone in the new order becomes the current one.",
    id: "reorder_milestones",
    input: z
      .object({
        milestoneIds: z
          .array(z.string().min(1).max(64))
          .max(500)
          .describe(
            "Every milestone id of the project (from list_milestones), each once, in the new order; at most 500",
          ),
        projectId: z
          .string()
          .min(1)
          .describe(
            "Id of the project whose milestones to reorder (from list_projects)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      reorderMilestones(db, {
        actor,
        milestoneIds: input.milestoneIds,
        projectId: input.projectId,
      }),
    scope: "projects:write",
    title: "Reorder milestones",
  }),
]
