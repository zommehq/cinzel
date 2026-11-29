import { and, eq, or, type SQL, sql } from "drizzle-orm"
import { view } from "@/server/db/schema"
import type { WorkspaceActor } from "./actor"

/**
 * What the actor may see: every `team` and `workspace` view of the
 * workspace (teams have no membership of their own in the pilot) plus their
 * own `personal` ones. Someone else's personal view does not exist for them.
 */
export function viewVisibleTo(actor: WorkspaceActor): SQL {
  return and(
    eq(view.workspaceId, actor.workspaceId),
    or(
      sql`${view.visibility} in ('team', 'workspace')`,
      and(eq(view.visibility, "personal"), eq(view.ownerUserId, actor.userId)),
    ),
  ) as SQL
}
