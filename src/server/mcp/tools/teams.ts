import * as z from "zod"
import { teamColors, teamIcons } from "@/lib/team-fields"
import {
  createTeam,
  updateTeam,
  updateTeamAppearance,
} from "@/server/commands/workspace"
import type { McpTool } from "../types"
import { tool } from "./shared"

/**
 * The team key `normalizeTeamKey` accepts: trimmed, upper-cased, a letter
 * followed by 1 to 5 letters or digits. The command does the upper-casing, so
 * a lowercase key must pass the schema too.
 */
const teamKeyInput = z
  .string()
  .trim()
  .refine((value) => /^[A-Z][A-Z0-9]{1,5}$/.test(value.toUpperCase()), {
    message: "key must be 2 to 6 characters (A-Z, 0-9), starting with a letter",
  })

/** `normalizeName` of the team commands: trimmed, non-empty, at most 80. */
const teamNameInput = z.string().trim().min(1).max(80)

/** Tools of the `teams` area (registration order inside the area). */
export const TEAMS_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Creates a team in the caller's workspace and returns the team row: generated id, key, name, description, a deterministic sidebar color and the default icon (change them with update_team_appearance). The new id feeds create_issue, create_project (primaryTeamId), create_cycle and list_cycles. Owner or admin only (FORBIDDEN errors.workspace.forbidden). Errors: VALIDATION errors.team.keyTaken (another team of the workspace has that key: pick another), errors.team.keyFormat, errors.team.nameRequired, errors.common.nameTooLong.",
    id: "create_team",
    input: z
      .object({
        description: z
          .string()
          .optional()
          .describe("Team description, trimmed. Defaults to empty"),
        key: teamKeyInput.describe(
          "Team key used as the prefix of its issue keys (PLA in PLA-12): 2-6 characters A-Z/0-9 starting with a letter, upper-cased by the server, unique in the workspace",
        ),
        name: teamNameInput.describe("Team name, trimmed, 1-80 characters"),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      createTeam(db, {
        actor,
        description: input.description,
        key: input.key,
        name: input.name,
      }),
    scope: "teams:write",
    title: "Create team",
  }),
  tool({
    description:
      "Renames a team and/or replaces its description and returns the resulting team row. The key cannot be changed. A no-change edit returns the team unchanged. Team ids come from get_workspace. Owner or admin only (FORBIDDEN errors.workspace.forbidden). Errors: NOT_FOUND errors.team.notFound (id not in this workspace), VALIDATION errors.team.nameRequired or errors.common.nameTooLong, CONFLICT errors.common.conflict (a concurrent edit won: retry).",
    id: "update_team",
    input: z
      .object({
        description: z
          .string()
          .optional()
          .describe(
            "New team description, trimmed; an empty string clears it. Omit to keep the current one",
          ),
        name: teamNameInput.describe(
          "Team name, trimmed, 1-80 characters. Required: send the current name to change only the description",
        ),
        teamId: z.string().min(1).describe("Team id from get_workspace"),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      updateTeam(db, {
        actor,
        description: input.description,
        name: input.name,
        teamId: input.teamId,
      }),
    scope: "teams:write",
    title: "Update team",
  }),
  tool({
    description:
      "Sets the sidebar color and/or icon of a team and returns { id, color, icon }; omit a field to keep its current value, and a no-change call writes nothing. Team ids come from get_workspace. Owner or admin only (FORBIDDEN errors.workspace.forbidden). NOT_FOUND errors.team.notFound means the id is not in this workspace, or a concurrent appearance edit won: read get_workspace and retry.",
    id: "update_team_appearance",
    input: z
      .object({
        color: z
          .enum(teamColors)
          .optional()
          .describe(
            "Sidebar color token of the team (one of the twelve avatar colors). Omit to keep the current color",
          ),
        icon: z
          .enum(teamIcons)
          .optional()
          .describe(
            "Sidebar icon of the team (one of the eight team icons). Omit to keep the current icon",
          ),
        teamId: z.string().min(1).describe("Team id from get_workspace"),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      updateTeamAppearance(db, {
        actor,
        color: input.color,
        icon: input.icon,
        teamId: input.teamId,
      }),
    scope: "teams:write",
    title: "Update team appearance",
  }),
]
