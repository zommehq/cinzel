import {
  listTeams,
  listWorkspaceMembers,
  listWorkspacesForUser,
} from "@/server/commands/workspace"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

/** Tools of the `workspace` area (registration order inside the area). */
export const WORKSPACE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Start here. Returns the workspace the api key is bound to ({ id, name, slug }; the slug is the workspace segment of app URLs), the caller's role (owner, admin or member), its teams (id, key such as PLA used in issue keys like PLA-12, name, description, sidebar color and icon) and its members (user id, name, e-mail, image, kind human or agent, banned, role, joinedAt). Team ids feed create_project, update_team, create_cycle and the issue tools; member user ids feed assign_issue, update_member_role, remove_member and owner/lead fields. Labels are not included: use list_labels.",
    id: "get_workspace",
    input: emptyInput,
    run: async ({ actor, db }) => {
      const [workspaces, teams, members] = await Promise.all([
        listWorkspacesForUser(db, actor.userId),
        listTeams(db, actor),
        listWorkspaceMembers(db, actor),
      ])
      const current = workspaces.find((row) => row.id === actor.workspaceId)
      return {
        members,
        role: actor.role,
        teams,
        workspace: {
          id: actor.workspaceId,
          name: current?.name ?? "",
          slug: current?.slug ?? undefined,
        },
      }
    },
    scope: "workspace:read",
    title: "Get workspace",
  }),
]
