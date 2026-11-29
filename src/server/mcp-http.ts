import { createMcpHandler } from "@modelcontextprotocol/server"
import { eq } from "drizzle-orm"
import { isTrustedOrigin, resolveTrustedOrigins } from "@/lib/trusted-origins"
import { resolveApiActor } from "./api-actor"
import { apiErrorResponse } from "./api-response"
import { type AuthEnv, createAuth } from "./auth"
import { kickWebhookDelivery } from "./commands/webhook-delivery"
import { workspace } from "./db/schema"
import { getDb } from "./db-provider"
import { type AppEnv, getEnv } from "./env"
import { RateLimitedError } from "./errors"
import { appUrlBase } from "./mcp/tools/urls"
import { MCP_TOOLSET_NAMES, parseToolsets } from "./mcp/toolsets"
import { describeMcpRequest, peekMcpBody } from "./mcp-request-log"
import { createCinzelMcpServer } from "./mcp-server"

/**
 * Wall-clock budget of one MCP request once the caller is authenticated.
 * Every tool answers well under it (the slowest, attachment chunks and
 * paged reads, take seconds); past it the tool answers `TIMEOUT` and the
 * libSQL HTTP calls sharing the signal are cancelled. It stays below
 * EdgeR's per-frame worker timeout (30 s when the manifest sets no
 * `timeout`), so the app answers first and the process is reused instead
 * of recycled.
 */
export const MCP_REQUEST_DEADLINE_MS = 25_000

/**
 * HTTP boundary of the MCP server.
 *
 * Order matters: `Origin` first (a browser-based client must come from a
 * trusted origin; non-browser clients send none), then the api key
 * (`resolveApiActor`), and only then the protocol. `createMcpHandler` never
 * derives credentials from headers, so the actor is resolved here and handed
 * over through `authInfo`. Stateless mode: one server per request, GET and
 * DELETE answered with 405 by the SDK.
 */
export async function handleMcpRequest(
  request: Request,
  env: AuthEnv = getEnv(),
): Promise<Response> {
  const origin = request.headers.get("origin")
  if (origin && !isTrustedOrigin(origin, resolveTrustedOrigins(env))) {
    return Response.json({ code: "FORBIDDEN" }, { status: 403 })
  }

  let actor: Awaited<ReturnType<typeof resolveApiActor>>
  try {
    actor = await resolveApiActor(request, env)
  } catch (error) {
    // A denied fixed window is the same `{ code, key }` body as the 401,
    // plus the `Retry-After` seconds the caller backs off on; a bad
    // credential stays exactly the 401 `apiErrorResponse` builds.
    if (error instanceof RateLimitedError) {
      return Response.json(
        { code: error.code, key: error.key },
        {
          headers: { "Retry-After": String(error.retryAfterSeconds) },
          status: error.status,
        },
      )
    }
    return apiErrorResponse(error)
  }

  const selection = parseToolsets(new URL(request.url).searchParams)
  if ("error" in selection) {
    return Response.json(
      {
        code: "VALIDATION",
        key: "errors.mcp.toolsetUnknown",
        toolsets: MCP_TOOLSET_NAMES,
      },
      { status: 400 },
    )
  }

  // No response may stay open past the request. `subscriptions/listen`
  // (protocol 2026-07-28) is an SSE stream that only ends when the client
  // goes away; with the SDK's 15 s keepalive it held both process slots of
  // production on 2026-10-10, and without keepalive EdgeR recycles the
  // process after 30 s of silence. Each request builds its own handler and
  // nothing publishes change events, so a listen stream could never deliver
  // anything: `maxSubscriptions: 0` refuses it in-band (`-32603`, a finite
  // JSON answer). A tool that never settles is bounded too: the deadline ends
  // the call with `TIMEOUT` and cancels its database requests, and the
  // keepalive stays off so a silent stream still meets EdgeR's per-frame
  // timeout.
  const signal = AbortSignal.timeout(MCP_REQUEST_DEADLINE_MS)
  const requestId = request.headers.get("x-request-id") ?? undefined
  // Which key sent which method, so an agent holding a slot is findable.
  console.info(
    describeMcpRequest({
      body: await peekMcpBody(request),
      credentialId: actor.credentialId,
      credentialName: actor.credentialName,
      headers: request.headers,
      requestId,
      toolsets: selection.toolsets,
    }),
  )
  const db = getDb(env, { signal })
  // One Better Auth instance per request, the same shape `fns.ts` uses when
  // it mints keys: only tools that need the issuer read it from the context.
  const auth = createAuth(env)
  // The card tools build the `url` field of their responses from the public
  // base; without `APP_URL` there is no canonical host, so no `url` field.
  const appUrl = appUrlBase(env.APP_URL)
  // The `url` field points at the workspace in the path
  // (`/<slug>/<segment>/<id>`): the key's workspace slug is resolved once
  // per request; a workspace without a slug (pre-migration row) yields no
  // `url` field, never an invented one.
  const actorWorkspace = await db.query.workspace.findFirst({
    where: eq(workspace.id, actor.workspaceId),
  })
  // After a write tool, deliver any webhook it queued without waiting for
  // the cron tick. The kick gets its own client: the request's carries the
  // deadline signal, and the kick outlives the response.
  const webhookEnv = env as AuthEnv & Pick<AppEnv, "WEBHOOK_ALLOWED_HOSTS">
  const afterWrite = () => {
    void kickWebhookDelivery(getDb(webhookEnv), {
      APP_URL: webhookEnv.APP_URL ?? "",
      BETTER_AUTH_SECRET: webhookEnv.BETTER_AUTH_SECRET ?? "",
      ENV: webhookEnv.ENV ?? "",
      WEBHOOK_ALLOWED_HOSTS: webhookEnv.WEBHOOK_ALLOWED_HOSTS,
    })
  }
  const handler = createMcpHandler(
    () =>
      createCinzelMcpServer(actor, db, auth, {
        afterWrite,
        appUrl,
        requestId,
        signal,
        toolsets: selection.toolsets,
        workspaceSlug: actorWorkspace?.slug ?? undefined,
      }),
    { keepAliveMs: 0, maxSubscriptions: 0 },
  )
  return handler.fetch(request, {
    authInfo: {
      clientId: actor.credentialId,
      scopes: [...actor.scopes],
      // The raw key is never forwarded: the SDK only needs an identity, and
      // propagating it would expose the key in tool logs.
      token: "",
    },
  })
}
