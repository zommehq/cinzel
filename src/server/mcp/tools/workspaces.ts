// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  createWorkspaceWithOwner,
  updateWorkspace,
} from "@/server/commands/workspace"
import type { McpTool } from "../types"
import { tool } from "./shared"

/**
 * The `create_workspace` tool (M7): the user who owns the calling key becomes
 * the owner of the new workspace. The calling key stays bound to its own
 * workspace (the binding lives in the key's metadata), so operating the new
 * workspace takes a fresh `create_api_key` with its `workspaceId`.
 */
export const WORKSPACE_CREATE_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Creates a new workspace with the user who owns the calling key as its owner, plus one initial team, and returns { workspaceId, teamId, teamKey }. The calling key keeps working only inside its own workspace: to operate the new one, call create_api_key with the returned workspaceId and use the returned secret. Errors: VALIDATION errors.workspace.nameRequired, errors.team.nameRequired or errors.common.nameTooLong (fix the name), errors.team.keyFormat (fix teamKey).",
    id: "create_workspace",
    input: z
      .object({
        // Mirrors `createWorkspaceFn`: the command owns the real limits
        // (name trim 1–80, team key [A-Z][A-Z0-9]{1,5} uppercased).
        teamKey: z
          .string()
          .optional()
          .describe(
            "Key of the initial team, used in its issue keys (PLA-12): 2-6 characters A-Z/0-9 starting with a letter, upper-cased by the server. Defaults to PLA",
          ),
        teamName: z
          .string()
          .optional()
          .describe(
            "Name of the initial team, trimmed, 1-80 characters. Defaults to Platform",
          ),
        workspaceName: z
          .string()
          .describe("Name of the new workspace, trimmed, 1-80 characters"),
      })
      .strict(),
    run: async ({ actor, db }, input) => {
      return createWorkspaceWithOwner(db, {
        actorKind: "ai_agent",
        credentialId: actor.credentialId,
        teamKey: input.teamKey,
        teamName: input.teamName,
        userId: actor.userId,
        workspaceName: input.workspaceName,
      })
    },
    scope: "workspaces:write",
    title: "Create a workspace",
  }),
  tool({
    description:
      "Renames the workspace the calling key is bound to and/or replaces its description, and returns the workspace row (id, name, slug, description, timestamps). The slug never changes on rename. A no-change edit returns the workspace unchanged. Owner or admin only: a member gets FORBIDDEN errors.workspace.forbidden. CONFLICT errors.common.conflict means a concurrent edit won: read get_workspace and retry.",
    id: "update_workspace",
    input: z
      .object({
        description: z
          .string()
          .max(500)
          .optional()
          .describe(
            "New workspace description, trimmed, at most 500 characters; an empty string clears it. Omit to keep the current one",
          ),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe(
            "Workspace name, trimmed, 1-80 characters. Required: send the current name to change only the description",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => updateWorkspace(db, { actor, ...input }),
    scope: "workspaces:write",
    title: "Update workspace",
  }),
]
