import { AppError, TimeoutError } from "@/server/errors"
import { AGENT_TOOLS } from "./mcp/tools/agent"
import { AGENT_MEMBER_TOOLS } from "./mcp/tools/agent-members"
import { API_KEY_TOOLS } from "./mcp/tools/api-keys"
import { ARTIFACT_TOOLS } from "./mcp/tools/artifacts"
import { ATTACHMENT_TOOLS } from "./mcp/tools/attachments"
import { CYCLE_TOOLS } from "./mcp/tools/cycles"
import { FAVORITE_TOOLS } from "./mcp/tools/favorites"
import { INITIATIVE_TOOLS } from "./mcp/tools/initiatives"
import { INTAKE_TOOLS } from "./mcp/tools/intakes"
import { ISSUE_TOOLS } from "./mcp/tools/issues"
import { LABEL_TOOLS } from "./mcp/tools/labels"
import { MEMBERS_TOOLS } from "./mcp/tools/members"
import { MILESTONE_TOOLS } from "./mcp/tools/milestones"
import { PERSONAL_TOOLS } from "./mcp/tools/personal"
import { PROJECT_TOOLS } from "./mcp/tools/projects"
import { READS_TOOLS } from "./mcp/tools/reads"
import { RELATION_TOOLS } from "./mcp/tools/relations"
import { SKILLS_TOOLS } from "./mcp/tools/skills"
import { TEAMS_TOOLS } from "./mcp/tools/teams"
import { VIEW_TOOLS } from "./mcp/tools/views"
import { WEBHOOK_TOOLS } from "./mcp/tools/webhooks"
import { WORKSPACE_TOOLS } from "./mcp/tools/workspace"
import { WORKSPACE_CREATE_TOOLS } from "./mcp/tools/workspaces"
import { toolIdsForToolsets } from "./mcp/toolsets"
import type {
  McpActor,
  McpTool,
  McpToolContext,
  McpToolError,
  McpToolResult,
} from "./mcp/types"

// New tool? Add it to the area module it belongs to
// (`src/server/mcp/tools/<area>.ts`), or create a new area module and append
// its array to `MCP_TOOLS` below. Shared inputs and the `tool()` helper live
// in `src/server/mcp/tools/shared.ts`; the catalog types in
// `src/server/mcp/types.ts`.
export type {
  McpActor,
  McpTool,
  McpToolContext,
  McpToolError,
  McpToolResult,
} from "./mcp/types"

/**
 * Catalog of tools the MCP server exposes to agents.
 *
 * One tool = one domain command (reads may compose a few). No tool touches the
 * database on its own: every read and write goes through `commands/**`, so an
 * agent holding an api key has exactly the permission, validation and audit
 * path of the human who issued it (AGENTS.md: "AI must not have a privileged
 * write path").
 *
 * Registration is conditional on `scope`: `mcp-server.ts` only registers the
 * tools the actor's key carries, so a restricted key never sees the rest in
 * `tools/list`.
 *
 * The areas are concatenated in the order they first appear in the historical
 * single-array catalog; within each area the tools keep their historical
 * order.
 */
export const MCP_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  ...WORKSPACE_TOOLS,
  ...PROJECT_TOOLS,
  ...ARTIFACT_TOOLS,
  ...INITIATIVE_TOOLS,
  ...MILESTONE_TOOLS,
  ...CYCLE_TOOLS,
  ...ISSUE_TOOLS,
  ...LABEL_TOOLS,
  ...RELATION_TOOLS,
  ...VIEW_TOOLS,
  ...TEAMS_TOOLS,
  ...MEMBERS_TOOLS,
  ...AGENT_MEMBER_TOOLS,
  ...AGENT_TOOLS,
  ...PERSONAL_TOOLS,
  ...READS_TOOLS,
  ...SKILLS_TOOLS,
  ...INTAKE_TOOLS,
  ...API_KEY_TOOLS,
  ...WORKSPACE_CREATE_TOOLS,
  ...ATTACHMENT_TOOLS,
  ...WEBHOOK_TOOLS,
  ...FAVORITE_TOOLS,
]

/** Tools the actor's scopes allow, in catalog order. */
export function toolsForActor(
  actor: McpActor,
  toolsets?: readonly string[],
): ReadonlyArray<McpTool<unknown>> {
  const selected =
    toolsets === undefined ? undefined : toolIdsForToolsets(toolsets)
  return MCP_TOOLS.filter(
    (item) =>
      actor.scopes.includes(item.scope) &&
      (selected === undefined || selected.has(item.id)),
  )
}

/** Sorted tool names the actor would see in `tools/list`. */
export function toolNamesForActor(actor: McpActor): string[] {
  return toolsForActor(actor)
    .map((item) => item.id)
    .sort()
}

/**
 * Serializes a command result into the MCP tool result shape: JSON text for
 * models that only read `content`, plus `structuredContent` for clients that
 * consume it. Commands return `Date` values, so the payload is round-tripped
 * through JSON to keep `structuredContent` plain.
 */
export function toolResult(payload: unknown): McpToolResult {
  const text = JSON.stringify(payload ?? null, null, 2)
  const structuredContent: unknown = JSON.parse(text)
  return {
    content: [{ text, type: "text" }],
    ...(structuredContent && typeof structuredContent === "object"
      ? { structuredContent: structuredContent as Record<string, unknown> }
      : {}),
  }
}

/**
 * Maps a failure to an `isError` tool result. `AppError` keeps `{ code, key }`
 * so the agent can react (not found, forbidden, validation); anything else is
 * `INTERNAL` without a message, since the consumer is external.
 */
export function toolErrorResult(error: unknown): McpToolResult {
  const body: McpToolError =
    error instanceof AppError
      ? { code: error.code, key: error.key }
      : { code: "INTERNAL" }
  return {
    content: [{ text: JSON.stringify(body), type: "text" }],
    isError: true,
    structuredContent: { ...body },
  }
}

/**
 * Runs a tool with the catalog error contract applied.
 *
 * The run races `ctx.signal`: when the request deadline aborts, the call
 * answers `TIMEOUT` instead of staying pending. A pending call kept its SSE
 * response open (the SDK writes a keepalive frame while it waits), which
 * held an EdgeR process slot until the client gave up; two such calls took
 * both slots of production on 2026-10-10. One log line per call records the
 * tool, outcome and duration (never the input) so a slow tool is findable.
 */
export async function runTool(
  item: McpTool<unknown>,
  ctx: McpToolContext,
  input: unknown,
): Promise<McpToolResult> {
  const started = Date.now()
  let outcome = "ok"
  try {
    const payload = await raceDeadline(item.run(ctx, input), ctx.signal)
    if (item.scope.endsWith(":write")) {
      // A write may have queued webhook deliveries; the hook never throws
      // into the tool result.
      try {
        ctx.afterWrite?.()
      } catch {
        // Best effort: the delivery cron drains what a kick misses.
      }
    }
    return toolResult(payload)
  } catch (error) {
    outcome = error instanceof TimeoutError ? "timeout" : "error"
    if (!(error instanceof AppError)) {
      console.error(`mcp tool ${item.id} failed`, error)
    }
    return toolErrorResult(error)
  } finally {
    console.info(
      `mcp tool ${item.id} ${outcome} ${Date.now() - started}ms request=${ctx.requestId ?? "-"}`,
    )
  }
}

/**
 * Settles with `work`, or rejects with `TimeoutError` as soon as `signal`
 * aborts. The listener is registered before the tool's own database calls
 * subscribe to the same signal, so the deadline wins over their abort
 * errors and the caller always sees `TIMEOUT`.
 */
function raceDeadline<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) {
    work.catch(() => undefined)
    return Promise.reject(new TimeoutError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new TimeoutError())
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}
