// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  createAgent,
  createAgentApiKey,
  listAgentApiKeys,
  listAgents,
  revokeAgentApiKey,
  updateAgent,
} from "@/server/commands/agent-member"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

const agentId = z
  .string()
  .min(1)
  .describe(
    "Agent user id from list_agents or create_agent, in the current workspace",
  )
const name = z.string().describe("Agent display name, trimmed, 1-80 characters")
const image = z
  .string()
  .describe(
    "Agent avatar HTTP(S) URL, at most 2048 characters, without URL credentials; omit or pass an empty string to use the robot avatar",
  )

export const AGENT_MEMBER_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the current workspace's agent members, including disabled agents, their owner, creation date and disabled state. Returns an array of agents with user ids for update_agent and agent API-key tools. Any workspace member can list; agents have no login and belong to one workspace.",
    id: "list_agents",
    input: emptyInput,
    run: ({ actor, db }) => listAgents(db, actor),
    scope: "workspace:read",
    title: "List agents",
  }),
  tool({
    description:
      "Creates an agent user and its member membership in the current workspace, records workspace activity and returns the agent. The caller becomes its owner; it has no login and no API key until create_agent_api_key is called. Only workspace owners and admins may create agents. FORBIDDEN errors.workspace.forbidden for other roles; VALIDATION for an invalid name or image.",
    id: "create_agent",
    input: z.object({ image: image.optional(), name }).strict(),
    run: ({ actor, db }, input) => createAgent(db, { actor, ...input }),
    scope: "agents:write",
    title: "Create an agent",
  }),
  tool({
    description:
      "Updates an agent's display name, avatar or disabled state and returns the agent. Set banned true to disable all authentication with its keys and hide it from assignment and mention selectors; false reactivates it. Historical authorship stays visible. Only workspace owners and admins may update agents. FORBIDDEN errors.workspace.forbidden; NOT_FOUND for an unknown agent or an agent of another workspace; VALIDATION for invalid fields.",
    id: "update_agent",
    input: z
      .object({
        agentId,
        banned: z
          .boolean()
          .optional()
          .describe(
            "true disables the agent and its API-key authentication; false reactivates it; omission keeps the current state",
          ),
        image: image
          .nullable()
          .optional()
          .describe(
            "Avatar HTTP(S) URL, at most 2048 characters, without URL credentials; null or an empty string restores the robot avatar; omission keeps the current image",
          ),
        name: name
          .optional()
          .describe(
            "Agent display name, trimmed, 1-80 characters; omission keeps the current name",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => updateAgent(db, { actor, ...input }),
    scope: "agents:write",
    title: "Update an agent",
  }),
  tool({
    description:
      "Issues an API key owned by an agent in this workspace and returns { id, key, name, scopes, start, expiresAt, workspaceId, createdAt }. The secret key is returned once; store it as a secret and send it as Authorization: Bearer. Actions use the agent's identity and member role. Requested scopes must be held by the caller, and the mandatory expiry cannot exceed the calling key's deadline. Only workspace owners and admins may issue keys. FORBIDDEN errors.workspace.forbidden or errors.apiKey.scopeEscalation; NOT_FOUND for a foreign or unknown agent; VALIDATION for invalid name, scopes or expiry.",
    id: "create_agent_api_key",
    input: z
      .object({
        agentId,
        expiresInDays: z
          .number()
          .describe(
            "Required lifetime in whole days, 1-365, limited to the whole days remaining on the calling key",
          ),
        name: z.string().describe("API-key label, trimmed, 1-80 characters"),
        scopes: z
          .array(
            z
              .string()
              .describe(
                "Scope from list_api_keys.scopes, held by the calling key",
              ),
          )
          .describe(
            "At least one catalog scope held by the calling key; unknown scopes, api_keys:write and workspaces:write are refused. agents:write is allowed only when the caller already holds it",
          ),
      })
      .strict(),
    run: ({ actor, auth, db }, input) => {
      if (!auth) throw new Error("no api-key issuer in the tool context")
      return createAgentApiKey(db, auth, {
        actor,
        callerScopes: actor.scopes,
        ...input,
      })
    },
    scope: "agents:write",
    title: "Create an agent API key",
  }),
  tool({
    description:
      "Lists an agent's active (not revoked) API keys and expiry/status summaries in this workspace, without secrets or hashes. Returns an array whose ids feed revoke_agent_api_key. Only workspace owners and admins may read this list. FORBIDDEN errors.workspace.forbidden; NOT_FOUND for a foreign or unknown agent.",
    id: "list_agent_api_keys",
    input: z.object({ agentId }).strict(),
    run: ({ actor, db }, input) => listAgentApiKeys(db, { actor, ...input }),
    scope: "agents:write",
    title: "List an agent's API keys",
  }),
  tool({
    description:
      "Revokes one API key owned by the named agent in this workspace and returns { id }. Future authentication with it is refused; the key remains in audit history. Only workspace owners and admins may revoke agent keys. FORBIDDEN errors.workspace.forbidden; NOT_FOUND for a foreign or unknown agent, or a key that does not belong to it.",
    id: "revoke_agent_api_key",
    input: z
      .object({
        agentId,
        keyId: z
          .string()
          .min(1)
          .describe(
            "API-key id from list_agent_api_keys or create_agent_api_key for this agent",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) => revokeAgentApiKey(db, { actor, ...input }),
    scope: "agents:write",
    title: "Revoke an agent API key",
  }),
]
