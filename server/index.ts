/**
 * Production runtime for `dist/node` (container and `bun run start`).
 *
 * Migrates libSQL, answers `/health` without touching the database, serves
 * `dist/node/client` (long cache on `/assets/*`), and forwards every other
 * request to the Start `fetch` handler.
 *
 * Bun loads `.env` and `.env.local` before this file and does not override
 * variables already set in the shell or the container.
 */
import { existsSync, realpathSync, statSync } from "node:fs"
import { resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { ensurePrivateSqliteFile } from "../scripts/lib/private-sqlite"
import { redactSecrets } from "../scripts/lib/redact"
import { formatCounts, migrateLibsql } from "../scripts/migrate-libsql"

const clientDir = fileURLToPath(
  new URL("../dist/node/client/", import.meta.url),
)
const serverEntry = new URL("../dist/node/server/server.js", import.meta.url)

type StartFetch = (request: Request) => Response | Promise<Response>

type BunFile = Blob & { readonly size: number; readonly type: string }

type BunRuntime = {
  file(path: string): BunFile
  serve(options: {
    hostname: string
    port: number
    fetch: (request: Request) => Response | Promise<Response>
  }): { port: number }
}

function readGlobalBun(globals: object): unknown {
  if (!("Bun" in globals)) return undefined
  return globals.Bun
}

function isBunRuntime(value: unknown): value is BunRuntime {
  if (typeof value !== "object" || value === null) return false
  if (!("file" in value) || typeof value.file !== "function") return false
  if (!("serve" in value) || typeof value.serve !== "function") return false
  return true
}

function requireBun(): BunRuntime {
  const candidate = readGlobalBun(globalThis)
  if (!isBunRuntime(candidate)) {
    throw new Error("server/index.ts requires the Bun runtime")
  }
  return candidate
}

function readPort(): number {
  const raw = process.env.PORT?.trim()
  if (!raw) return 3000
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error("PORT must be an integer from 1 to 65535")
  }
  const port = Number(raw)
  if (port < 1 || port > 65535) {
    throw new Error("PORT must be an integer from 1 to 65535")
  }
  return port
}

function fail(error: unknown): never {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "startup failed"
  console.error(redactSecrets(message, process.env))
  process.exit(1)
}

function logRedacted(error: unknown): void {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "request failed"
  console.error(redactSecrets(message, process.env))
}

function bundleError(): Response {
  return new Response("Internal Server Error", {
    status: 500,
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

function callBundle(
  startFetch: StartFetch,
  request: Request,
): Response | Promise<Response> {
  try {
    const result = startFetch(request)
    if (result instanceof Promise) {
      return result.catch((error: unknown) => {
        logRedacted(error)
        return bundleError()
      })
    }
    return result
  } catch (error: unknown) {
    logRedacted(error)
    return bundleError()
  }
}

function readStartFetch(value: unknown): StartFetch {
  if (typeof value !== "object" || value === null || !("default" in value)) {
    throw new Error("dist/node/server/server.js has no default export")
  }
  const entry: unknown = value.default
  if (typeof entry !== "object" || entry === null || !("fetch" in entry)) {
    throw new Error("dist/node/server/server.js default export has no fetch")
  }
  const fetchHandler: unknown = entry.fetch
  if (typeof fetchHandler !== "function") {
    throw new Error("dist/node/server/server.js default export has no fetch")
  }
  const call = fetchHandler as (request: Request) => unknown
  return (request) => {
    const result = call(request)
    if (result instanceof Response) return result
    if (result instanceof Promise) {
      return result.then((value: unknown) => {
        if (value instanceof Response) return value
        throw new Error("Start fetch did not return a Response")
      })
    }
    throw new Error("Start fetch did not return a Response")
  }
}

/**
 * CIN-76: the Telegram runtime scheduler, reached only through the compiled
 * entrypoint (the image carries `dist/node`, not `src/`). The bundle exports
 * `startTelegramCron`; a bundle without it (an older build) simply runs
 * without the tick. The handle is kept only to stop the timer: the timer
 * itself is unref'd inside the bundle, so it never keeps the process alive.
 */
type TelegramCronStarter = () => { stop: () => void }

function readTelegramCronStarter(value: unknown): TelegramCronStarter | null {
  if (typeof value !== "object" || value === null) return null
  const candidate: unknown = (value as { startTelegramCron?: unknown })
    .startTelegramCron
  if (typeof candidate !== "function") return null
  return candidate as TelegramCronStarter
}

function resolvePublicFile(pathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes("\0")) return null
  const relative = decoded.replace(/^\/+/, "")
  if (relative.length === 0 || relative.endsWith("/")) return null
  const root = realpathSync(clientDir)
  const target = resolve(root, relative)
  if (target !== root && !target.startsWith(`${root}${sep}`)) return null
  if (!existsSync(target) || !statSync(target).isFile()) return null
  const fileReal = realpathSync(target)
  if (fileReal !== root && !fileReal.startsWith(`${root}${sep}`)) return null
  return fileReal
}

function cacheControl(pathname: string): string {
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable"
  }
  return "public, max-age=3600"
}

async function main(): Promise<void> {
  const port = readPort()
  const serverJs = fileURLToPath(serverEntry)
  if (!existsSync(serverJs)) {
    throw new Error("dist/node/server/server.js is missing; run bun run build")
  }
  if (!existsSync(clientDir)) {
    throw new Error("dist/node/client is missing; run bun run build")
  }

  ensurePrivateSqliteFile(process.env.DATABASE_URL ?? "")
  const counts = await migrateLibsql(process.env)
  console.log(formatCounts(counts))

  const imported: unknown = await import(serverEntry.href)
  const startFetch = readStartFetch(imported)

  // CIN-76: the Telegram tick runs in-process on Node/Docker, right after
  // the migration, with no public route to start it. Unconfigured instances
  // answer `off` without a query. The handle is not kept: the timer is
  // unref'd inside the bundle and ends with the process.
  readTelegramCronStarter(imported)?.()

  const bun = requireBun()

  const server = bun.serve({
    hostname: "0.0.0.0",
    port,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/health") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
          },
        })
      }
      if (request.method === "GET" || request.method === "HEAD") {
        const filePath = resolvePublicFile(url.pathname)
        if (filePath) {
          const file = bun.file(filePath)
          const headers = {
            "cache-control": cacheControl(url.pathname),
            "content-type": file.type || "application/octet-stream",
          }
          if (request.method === "HEAD") {
            return new Response(null, {
              status: 200,
              headers: {
                ...headers,
                "content-length": String(file.size),
              },
            })
          }
          return new Response(file, { status: 200, headers })
        }
      }
      return callBundle(startFetch, request)
    },
  })

  console.log(`listening on 0.0.0.0:${server.port}`)
}

main().catch(fail)
