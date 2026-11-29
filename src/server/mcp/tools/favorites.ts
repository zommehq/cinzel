// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import { favoriteKinds, favoritesMax } from "@/lib/favorite-fields"
import {
  addFavorite,
  listFavorites,
  removeFavorite,
  reorderFavorites,
} from "@/server/commands/favorite"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

const favoriteTarget = z
  .object({
    kind: z
      .enum(favoriteKinds)
      .describe(
        "What to pin: page (an app section), view, project, document, issue, intake, initiative, cycle or agent_run (a record)",
      ),
    targetId: z
      .string()
      .min(1)
      .max(128)
      .describe(
        "For page, a page key such as dashboard, issues, intakes or intakes/new. For view, project, document, issue, intake, initiative, cycle or agent_run, pass that record's id (not an issue key), up to 128 characters",
      ),
  })
  .strict()

/** Tools of the footer favorites bar: the caller's own pinned pages and records. */
export const FAVORITE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the caller's own favorites in this workspace (the footer favorites bar), in bar order, as { items }. Each item has id (the favorite id reorder_favorites takes), kind, targetId and position. Page items have label:null; view/project/document/issue/intake/initiative items have respectively viewId/projectId/artifactId/issueId/intakeId/initiativeId and label (issues also key); cycle items have cycleId, name (nullable), number and label (the name or null); agent_run items have runId and a word-truncated prompt label. Records deleted, trashed, archived or no longer readable by the caller are left out.",
    id: "list_favorites",
    input: emptyInput,
    run: async ({ actor, db }) => ({ items: await listFavorites(db, actor) }),
    scope: "workspace:read",
    title: "List favorites",
  }),
  tool({
    description: `Pins a page or a record at the end of the caller's favorites bar and returns { id, kind, targetId, position }; pinning something already pinned returns it unchanged. Only the caller's own bar changes. errors.favorite.targetInvalid: unknown page key; errors.favorite.notFound: the record does not exist or the caller cannot read it; errors.favorite.limit: the bar already holds ${favoritesMax} favorites. Ids: views from list_views, projects from list_projects, documents from list_artifacts, issues from list_issues, intakes from list_intakes or get_intake, initiatives from list_initiatives, cycles from list_cycles, agent runs from list_agent_runs; page intakes/new is the new-intake screen.`,
    id: "add_favorite",
    input: favoriteTarget,
    run: ({ actor, db }, input) => addFavorite(db, actor, input),
    scope: "preferences:write",
    title: "Add favorite",
  }),
  tool({
    description:
      "Unpins a page or a record from the caller's favorites bar and returns { kind, targetId, removed } (removed is false when it was not pinned, a no-op). Pass the same kind and targetId that list_favorites shows. Only the caller's own bar changes.",
    id: "remove_favorite",
    input: favoriteTarget,
    run: ({ actor, db }, input) => removeFavorite(db, actor, input),
    scope: "preferences:write",
    title: "Remove favorite",
  }),
  tool({
    description:
      "Sets the order of the caller's favorites bar and returns { ids }. ids must be exactly the favorite ids (items[].id, not targetId) that list_favorites returns, every one once, in the new order. Favorites list_favorites hides (a trashed issue, say) keep their place after them. A list that is missing, repeating or adding an id is refused with errors.favorite.staleOrder: call list_favorites again and retry. Only the caller's own bar changes.",
    id: "reorder_favorites",
    input: z
      .object({
        ids: z
          .array(z.string().min(1).max(64))
          .max(favoritesMax)
          .describe(
            "Every favorite id (items[].id) list_favorites returns, each once, in the new order",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => reorderFavorites(db, actor, input),
    scope: "preferences:write",
    title: "Reorder favorites",
  }),
]
