// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  issueLabelsMax,
  labelColors,
  workspaceLabelsMax,
} from "@/lib/issue-fields"
import {
  archiveLabel,
  createLabel,
  listLabels,
  setIssueLabels,
  updateLabel,
} from "@/server/commands/label"
import type { McpTool } from "../types"
import { issueIdShape, tool } from "./shared"

/** Tools of the `labels` area. */
export const LABEL_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the workspace labels sorted by name as { items }, each with id, name, color, description and archivedAt (null when active). Archived labels are left out unless includeArchived is true. Use it to find label ids for set_issue_labels, create_issue and the label filter of list_issues, and to check a name before create_label.",
    id: "list_labels",
    input: z
      .object({
        includeArchived: z
          .boolean()
          .optional()
          .describe(
            "true also lists archived labels; omitted or false lists active labels only",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(workspaceLabelsMax)
          .optional()
          .describe(
            `Maximum labels to return, 1-${workspaceLabelsMax}; defaults to ${workspaceLabelsMax} (the whole catalog)`,
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listLabels(db, actor, {
        includeArchived: input.includeArchived,
        limit: input.limit,
      }),
    }),
    scope: "issues:read",
    title: "List labels",
  }),
  tool({
    description:
      "Creates a workspace label and returns { id, name, color, description, archivedAt }. errors.label.nameTaken: a label with that name already exists, ignoring case (archived ones included; find it with list_labels includeArchived=true); errors.label.tooMany: the workspace already holds 200 labels.",
    id: "create_label",
    input: z
      .object({
        color: z
          .enum(labelColors)
          .optional()
          .describe(
            "Color token: gray, red, orange, yellow, green, blue, purple or pink; defaults to gray",
          ),
        description: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe(
            "What the label is for, up to 500 characters; omitted means empty",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .describe(
            "Label name, 1-40 characters after trimming, unique in the workspace ignoring case",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      createLabel(db, {
        actor,
        color: input.color,
        description: input.description,
        name: input.name,
      }),
    scope: "issues:write",
    title: "Create label",
  }),
  tool({
    description:
      "Updates the name, color and/or description of a label and returns the stored label. Omit a field to keep it unchanged. errors.label.nameTaken: another label of the workspace already has that name, ignoring case; errors.label.notFound: unknown label id. Label ids come from list_labels.",
    id: "update_label",
    input: z
      .object({
        color: z
          .enum(labelColors)
          .optional()
          .describe(
            "New color token: gray, red, orange, yellow, green, blue, purple or pink; omitted keeps it",
          ),
        description: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe(
            "New description, up to 500 characters; an empty string clears it, omitted keeps it",
          ),
        labelId: z.string().min(1).describe("Label id from list_labels"),
        name: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .optional()
          .describe(
            "New name, 1-40 characters after trimming, unique in the workspace ignoring case; omitted keeps it",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateLabel(db, {
        actor,
        color: input.color,
        description: input.description,
        labelId: input.labelId,
        name: input.name,
      }),
    scope: "issues:write",
    title: "Update label",
  }),
  tool({
    description:
      "Archives a label and returns { id, archivedAt }: the pickers stop offering it and it can no longer be added to issues, but the issues that carry it keep it. Archiving twice is a no-op. There is no delete and no unarchive tool. Label ids come from list_labels.",
    id: "archive_label",
    input: z
      .object({
        labelId: z.string().min(1).describe("Label id from list_labels"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      archiveLabel(db, { actor, labelId: input.labelId }),
    scope: "issues:write",
    title: "Archive label",
  }),
  tool({
    description:
      "Replaces the whole label set of an issue with labelIds, returns { id, labelIds } and records the diff in the activity feed; pass an empty array to clear. To add one label, send the current ids (from get_issue) plus the new one. Archived labels already on the issue may stay, but adding one is refused (errors.label.archived); errors.label.notFound: an id is not a label of this workspace; errors.issue.deleted: the issue is in the trash.",
    id: "set_issue_labels",
    input: z
      .object({
        ...issueIdShape,
        labelIds: z
          .array(z.string().min(1))
          .refine((ids) => new Set(ids).size <= issueLabelsMax, {
            message: `at most ${issueLabelsMax} distinct labels per issue`,
          })
          .describe(
            `The complete new set of label ids (from list_labels), at most ${issueLabelsMax} distinct; [] removes every label`,
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      setIssueLabels(db, {
        actor,
        issueId: input.issueId,
        labelIds: input.labelIds,
      }),
    scope: "issues:write",
    title: "Set issue labels",
  }),
]
