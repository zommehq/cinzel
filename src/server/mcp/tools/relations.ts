// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { relationTypes } from "@/lib/issue-fields"
import {
  addIssueRelation,
  listIssueRelations,
  removeIssueRelation,
} from "@/server/commands/relation"
import type { McpTool } from "../types"
import { tool } from "./shared"

/** Tools of the `relations` area. */
export const RELATION_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists every relation touching the issue in both directions as { items }, oldest first. Each item has id (the relation id remove_issue_relation takes), type (blocks, related or duplicate), direction (outgoing: this issue blocks/duplicates/relates to the other; incoming: the other one does) and issue { id, key, status, title } for the other end. Relations to an issue in the trash are left out. errors.issue.notFound: unknown issue id.",
    id: "list_issue_relations",
    input: z
      .object({
        issueId: z
          .string()
          .min(1)
          .describe(
            "Issue id (not the DJA-12 key) from list_issues or get_issue",
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) => ({
      items: await listIssueRelations(db, { actor, issueId: input.issueId }),
    }),
    scope: "issues:read",
    title: "List issue relations",
  }),
  tool({
    description:
      "Adds a relation from issueId to relatedIssueId and returns { id, issueId, relatedIssueId, type }. type blocks reads issueId blocks relatedIssueId; duplicate reads issueId is a duplicate of relatedIssueId and also cancels issueId unless it is already done or canceled; related is symmetric. Errors: errors.issue.relationExists (the same type already links the pair in that direction, either direction for related), errors.issue.tooManyRelations (an issue takes part in at most 50 relations), errors.issue.deleted (either issue is in the trash), errors.issue.notFound. Issue ids come from list_issues.",
    id: "add_issue_relation",
    input: z
      .object({
        issueId: z
          .string()
          .min(1)
          .describe(
            "Id (not the DJA-12 key) of the source issue: the one that blocks, duplicates or relates (from list_issues)",
          ),
        relatedIssueId: z
          .string()
          .min(1)
          .describe(
            "Id (not the DJA-12 key) of the target issue, different from issueId (from list_issues)",
          ),
        type: z
          .enum(relationTypes)
          .describe(
            "blocks (issueId blocks relatedIssueId), related (symmetric link) or duplicate (issueId duplicates relatedIssueId; issueId is canceled unless it is already done or canceled)",
          ),
      })
      .strict()
      .refine((value) => value.issueId !== value.relatedIssueId, {
        message: "issueId and relatedIssueId must differ",
      }),
    run: ({ actor, db }, input) =>
      addIssueRelation(db, {
        actor,
        issueId: input.issueId,
        relatedIssueId: input.relatedIssueId,
        type: input.type,
      }),
    scope: "issues:write",
    title: "Add issue relation",
  }),
  tool({
    description:
      "Removes one relation by its id, returns { id } and records the change in the activity feed. errors.common.notFound: unknown relation id; errors.issue.deleted: one end is in the trash (restore it first). Relation ids come from list_issue_relations.",
    id: "remove_issue_relation",
    input: z
      .object({
        relationId: z
          .string()
          .min(1)
          .describe("Relation id from list_issue_relations (its items[].id)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      removeIssueRelation(db, { actor, relationId: input.relationId }),
    scope: "issues:write",
    title: "Remove issue relation",
  }),
]
