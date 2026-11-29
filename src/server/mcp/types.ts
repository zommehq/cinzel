import type { z } from "zod"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { ApiKeyIssuer } from "@/server/commands/api-key"
import type { AppDatabase } from "@/server/commands/types"

/**
 * Core types of the MCP tool catalog (see `src/server/mcp-tools.ts`, the
 * public entry that re-exports them). Area modules under `tools/` import
 * these types only, so the entry stays the single registration point and
 * no module needs to import the entry back (no import cycles).
 */

/**
 * Actor behind an api key: a workspace member plus the key's scopes.
 * `credentialId` is the id of the key making the call: it is always present
 * (only `resolveApiActor` builds these actors, and it always carries it) and
 * is what ties an accountable agent to its own credential for commands that
 * act on the caller's key itself (M7).
 */
export type McpActor = WorkspaceActor & {
  credentialId: string
  scopes: ReadonlyArray<ApiScope>
}

export interface McpToolContext {
  actor: McpActor
  db: AppDatabase
  /**
   * Public base URL of the app (`APP_URL`), trailing slash removed, filled
   * by `mcp-http.ts`: the card tools build the `url` field of their
   * responses from it. `undefined` means no base (tests), so the `url`
   * field stays out of the payload.
   */
  appUrl?: string
  /**
   * The workspace slug the caller's key is bound to, resolved once per
   * request by `mcp-http.ts`: the card tools put it in the `url` field's
   * path (`/<slug>/<segment>/<id>`). `undefined` means no slug (tests, or
   * a workspace without one), so the `url` field stays out of the payload.
   */
  workspaceSlug?: string
  /**
   * Better Auth api-key surface, filled by `mcp-http.ts` with
   * `createAuth(env)` the way `fns.ts` does. Only tools that mint keys need
   * it; `undefined` means the context was built without an issuer (tests).
   */
  auth?: ApiKeyIssuer
  /**
   * Request deadline from `mcp-http.ts`: `runTool` answers `TIMEOUT` when it
   * aborts, and the same signal cancels the libSQL HTTP calls of `db`.
   * `undefined` means no deadline (tests).
   */
  signal?: AbortSignal
  /** The runtime's `x-request-id`, only for the per-call log line. */
  requestId?: string
  /**
   * Called by `runTool` after a write tool (`*:write` scope) succeeded:
   * `mcp-http.ts` kicks the webhook delivery (fire-and-forget, one run per
   * process). `undefined` means no hook (tests).
   */
  afterWrite?: () => void
}

export interface McpTool<TInput = unknown> {
  id: string
  scope: ApiScope
  title: string
  /** Says what the tool returns and when to use it (more than 40 chars). */
  description: string
  input: z.ZodType<TInput>
  run: (ctx: McpToolContext, input: TInput) => Promise<unknown>
}

/** Error payload returned to the agent; never prose, always `{ code, key }`. */
export interface McpToolError {
  code: string
  key?: string
}

/**
 * Subset of the MCP `CallToolResult` shape the catalog produces. A type alias
 * (not an interface) so it stays assignable to the SDK's indexed result type.
 */
export type McpToolResult = {
  content: Array<{ text: string; type: "text" }>
  isError?: true
  structuredContent?: Record<string, unknown>
}
