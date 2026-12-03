import type { Register } from "@tanstack/react-router"
import type { RequestHandler } from "@tanstack/react-start/server"
import {
  createServerEntry as createCoreServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server"
import { warnIfRootTokenDisabled } from "@/server/env-provider"

warnIfRootTokenDisabled()

// Node/Docker starts these schedulers from the compiled server entry.
// EdgeR invokes the same ticks through its internal cron routes.
export { startGithubPrCron } from "@/server/github-pr-cron"
export { startTelegramCron } from "@/server/telegram-cron"

const fetch = createStartHandler(defaultStreamHandler)

// Providing `RequestHandler` from `@tanstack/react-start/server` is required so that the output types don't import it from `@tanstack/start-server-core`.
export type ServerEntry = { fetch: RequestHandler<Register> }

// Bind the shared request context and fallback error handling to React's Register.
export const createServerEntry: (entry: ServerEntry) => ServerEntry =
  createCoreServerEntry<Register>

export default createServerEntry({ fetch })
