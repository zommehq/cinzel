import { type CallToolResult, McpServer } from "@modelcontextprotocol/server"
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker"
import type { ApiKeyIssuer } from "@/server/commands/api-key"
import type { AppDatabase } from "@/server/commands/types"
import { MCP_TOOLSET_NAMES } from "./mcp/toolsets"
import type { McpToolContext } from "./mcp/types"
import { type McpActor, runTool, toolsForActor } from "./mcp-tools"

export { toolNamesForActor } from "./mcp-tools"

/**
 * Cinzel MCP server: a thin adapter over the `mcp-tools.ts` catalog.
 *
 * Built per request for one actor. Registration is conditional: a tool only
 * exists when the key carries its scope, so a restricted key gets absence in
 * `tools/list` rather than a 403 on call, and never learns the names of the
 * tools it cannot use.
 *
 * The JSON Schema validator is `@cfworker/json-schema`: the default Ajv
 * generates code with `eval`, which workerd blocks.
 */
const SERVER_NAME = "cinzel"
const SERVER_VERSION = "0.1.0"

/**
 * Sent to the client on `initialize` (DJA-433): what an agent needs before
 * its first call and that no single tool description says. Tool-specific
 * rules stay in the tool and property descriptions.
 */
export const SERVER_INSTRUCTIONS = [
  `Toolsets limit the catalog through ?toolsets=issues,documents in the server URL. core is always included; without the parameter all toolsets are available. Valid names: ${MCP_TOOLSET_NAMES.join(", ")}.`,
  "Cinzel is a project management system for software teams: workspaces, teams, issues, projects, initiatives, milestones, cycles, intakes, artifacts (documents), views and AI runs.",
  "Each API key is bound to one workspace and acts as its owner. Writes that emit activity events record them as agent actions, but not every write is audited: webhook configuration, personal state (favorites, personal views, preferences, notification reads) and writes that change nothing record no activity. tools/list only carries the tools whose scope the key has, and whose toolset the server URL selects.",
  "Start with get_workspace: it returns the workspace, your role, the teams and the members, whose ids the other tools take. Records are addressed by id; an issue key such as DJA-12 is the human-facing name, accepted only where a tool says so (get_issue takes key).",
  "To mention a member in a comment or an issue description, write [@Name](mention:<userId>) with the user id from get_workspace members (field id) and the name, escaping [, ] and \\ in it. Only current workspace members are notified (in their inbox, unless they turned mentions off); the author never is, and a mention inside code is plain text. An edit notifies only the mentions it adds, and there is one notification per person and per comment or description: removing a mention and adding it back, or editing again, never notifies that person again; a new comment does.",
  "An issue's updates reach its followers: the assignee, the creator, the commenters and whoever called watch_issue, minus anyone who called unwatch_issue to silence it (silencing wins, a direct mention still arrives). Assigning or mentioning a member makes them watch the issue unless they silenced it. watch_issue and unwatch_issue act only on your own user, and get_issue returns your subscription.",
  "Agents are workspace members with kind agent, their own name and API keys, and no login. Use list_agents to discover them; only workspace owners and admins with agents:write can manage agents and their keys. Disabled agents remain visible as historical authors but their keys cannot authenticate.",
  "Collaborative issue descriptions checkpoint to the database with a 10-second maxDebounce: get_issue can lag live edits. update_issue_content with a current expectedDescriptionHash writes the database; the hub polls by default every 3 seconds and CRDT-merges that external change with live edits against the last checkpoint.",
  "Dates are calendar dates YYYY-MM-DD. Lists that page return nextCursor: while it is not null, pass it verbatim to the tool's cursor parameter (named in its description); null means there are no more pages. Tools that take expectedVersion refuse a stale version: read the record again and retry with its current version.",
  'Errors come in three forms. A domain error is a tool result with isError and { code, key }: code is a stable name such as VALIDATION, NOT_FOUND, FORBIDDEN, CONFLICT, RATE_LIMITED or TIMEOUT, and key names the reason (for example "errors.issue.notFound"); INTERNAL carries no key. An argument the input schema refuses is a tool result with isError and only a text message naming the field. A missing, expired or rate-limited API key is an HTTP 401 or 429 answer before any tool runs. After a TIMEOUT on a write, read the record before retrying. Records returned with a url field link to the record in the app.',
].join("\n\n")

export function createCinzelMcpServer(
  actor: McpActor,
  db: AppDatabase,
  auth?: ApiKeyIssuer,
  request: {
    afterWrite?: () => void
    appUrl?: string
    readLiveRoom?: McpToolContext["readLiveRoom"]
    requestId?: string
    signal?: AbortSignal
    toolsets?: readonly string[]
    workspaceSlug?: string
    writeLiveRoom?: McpToolContext["writeLiveRoom"]
  } = {},
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: SERVER_INSTRUCTIONS,
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    },
  )

  for (const item of toolsForActor(actor, request.toolsets)) {
    server.registerTool(
      item.id,
      {
        description: `${item.description} (scope: ${item.scope})`,
        inputSchema: item.input,
        title: item.title,
      },
      (input: unknown): Promise<CallToolResult> =>
        runTool(
          item,
          {
            actor,
            afterWrite: request.afterWrite,
            appUrl: request.appUrl,
            auth,
            db,
            readLiveRoom: request.readLiveRoom,
            requestId: request.requestId,
            signal: request.signal,
            workspaceSlug: request.workspaceSlug,
            writeLiveRoom: request.writeLiveRoom,
          },
          input,
        ),
    )
  }

  return server
}
