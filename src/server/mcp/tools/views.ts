// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  issueQuerySchema,
  viewDescriptionMax,
  viewNameMax,
  viewVisibilities,
} from "@/lib/issue-query"
import {
  createView,
  deleteView,
  favoriteView,
  listViews,
  unfavoriteView,
  updateView,
} from "@/server/commands/view"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

/** Tools of the `views` area. */
export const VIEW_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the saved views the caller can see, by name, as { items }: every team and workspace view plus the caller's own personal views. Each item has id, name, description, query (the saved issue filter, same shape as list_issues input), visibility, teamId, owner { id, name }, favorite (the caller's flag) and timestamps. Run a view by passing its query to list_issues. View ids feed get_view, update_view, delete_view, favorite_view and unfavorite_view.",
    id: "list_views",
    input: emptyInput,
    run: async ({ actor, db }) => ({ items: await listViews(db, actor) }),
    scope: "workspace:read",
    title: "List views",
  }),
  tool({
    description:
      "Creates a saved view owned by the caller and returns it with the list_views fields. query is the issue filter (the same fields as list_issues: status, assignee, project, team, not, order, layout, group...); visibility personal is seen by the caller only, team and workspace by every member (team also needs teamId). errors.view.queryInvalid: the query does not validate; errors.team.notFound: team view without a valid teamId; errors.view.tooMany: the caller owns 50 views in this workspace; errors.view.tooManyWorkspace: the workspace holds 500.",
    id: "create_view",
    input: z
      .object({
        description: z
          .string()
          .trim()
          .max(viewDescriptionMax)
          .optional()
          .describe(
            `What the view shows, up to ${viewDescriptionMax} characters; omitted means empty`,
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(viewNameMax)
          .describe(`View name, 1-${viewNameMax} characters after trimming`),
        query: issueQuerySchema.describe(
          "Saved issue filter, the same fields as list_issues (without its mine, assigneeUserId and teamId shortcuts); {} saves every live issue",
        ),
        teamId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Team id (from get_workspace) the view belongs to; required for visibility team, ignored otherwise",
          ),
        visibility: z
          .enum(viewVisibilities)
          .describe(
            "Who sees the view: personal (the caller only), team (every member, filed under teamId) or workspace (every member)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      createView(db, {
        actor,
        description: input.description,
        name: input.name,
        query: input.query,
        teamId: input.teamId,
        visibility: input.visibility,
      }),
    scope: "views:write",
    title: "Create view",
  }),
  tool({
    description:
      "Updates a view's name, description, query, visibility or team and returns it with the list_views fields. Every field is optional; omit it to keep it unchanged, and query replaces the whole saved query. Only the owner or a workspace owner/admin may change a view, and only the owner may make it personal (errors.view.forbidden otherwise). errors.team.notFound: a team view without a valid team; errors.view.notFound: unknown or invisible view. View ids come from list_views.",
    id: "update_view",
    input: z
      .object({
        description: z
          .string()
          .trim()
          .max(viewDescriptionMax)
          .optional()
          .describe(
            `New description, up to ${viewDescriptionMax} characters; an empty string clears it, omitted keeps it`,
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(viewNameMax)
          .optional()
          .describe(
            `New name, 1-${viewNameMax} characters after trimming; omitted keeps it`,
          ),
        query: issueQuerySchema
          .optional()
          .describe(
            "New saved issue filter (same fields as list_issues), replacing the whole stored query; omitted keeps it",
          ),
        teamId: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe(
            "Team id (from get_workspace) for a team view; only used when the resulting visibility is team, omitted keeps the current team",
          ),
        viewId: z
          .string()
          .min(1)
          .describe("Id of the view to update (from list_views)"),
        visibility: z
          .enum(viewVisibilities)
          .optional()
          .describe(
            "New visibility: personal (owner only), team (needs a team) or workspace; omitted keeps it",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      updateView(db, {
        actor,
        description: input.description,
        name: input.name,
        query: input.query,
        teamId: input.teamId,
        viewId: input.viewId,
        visibility: input.visibility,
      }),
    scope: "views:write",
    title: "Update view",
  }),
  tool({
    description:
      "Deletes a saved view and returns { id }; favorites pointing to it no longer show in list_favorites, although their stored rows remain. Only the owner or a workspace owner/admin may delete it (errors.view.forbidden otherwise). View ids come from list_views.",
    id: "delete_view",
    input: z
      .object({
        viewId: z
          .string()
          .min(1)
          .describe("Id of the view to delete (from list_views)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      deleteView(db, { actor, viewId: input.viewId }),
    scope: "views:write",
    title: "Delete view",
  }),
  tool({
    description:
      "Marks a saved view as a favorite of the caller and returns { favorite: true, id }; favoriting again changes nothing. The view must be visible to the caller (errors.view.notFound otherwise). The favorite also shows in list_favorites as kind view. View ids come from list_views.",
    id: "favorite_view",
    input: z
      .object({
        viewId: z
          .string()
          .min(1)
          .describe("Id of the view to favorite (from list_views)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      favoriteView(db, { actor, viewId: input.viewId }),
    scope: "views:write",
    title: "Favorite view",
  }),
  tool({
    description:
      "Removes the caller's favorite from a saved view and returns { favorite: false, id }; a view that is not a favorite is left unchanged. View ids come from list_views.",
    id: "unfavorite_view",
    input: z
      .object({
        viewId: z
          .string()
          .min(1)
          .describe("Id of the view to unfavorite (from list_views)"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      unfavoriteView(db, { actor, viewId: input.viewId }),
    scope: "views:write",
    title: "Unfavorite view",
  }),
]
