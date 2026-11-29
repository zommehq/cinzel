import process from "node:process"
import { fileURLToPath } from "node:url"
import { getDb } from "@/server/db-provider"
import { getEnv } from "@/server/env-provider"
import { createCollabHub, shutdownCollabHub, sweepPendingCollab } from "./hub"

function readPort(): number {
  const raw = process.env.COLLAB_PORT?.trim()
  if (!raw) throw new Error("Missing environment variable: COLLAB_PORT")
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("COLLAB_PORT must be an integer between 1 and 65535")
  return port
}

function readPositiveMilliseconds(name: string): number | undefined {
  const raw = process.env[name]?.trim()
  if (!raw) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${name} must be a positive number`)
  return value
}

export async function startCollab(): Promise<void> {
  const env = getEnv()
  const db = getDb(env)
  const port = readPort()
  const host = process.env.COLLAB_HOST?.trim() || "127.0.0.1"
  const revalidateMs = readPositiveMilliseconds("COLLAB_REVALIDATE_MS")
  const idleFinalizeMs = readPositiveMilliseconds("COLLAB_IDLE_FINALIZE_MS")
  const maxConnections = readPositiveMilliseconds("COLLAB_MAX_CONNECTIONS")
  if (maxConnections !== undefined && !Number.isInteger(maxConnections))
    throw new Error("COLLAB_MAX_CONNECTIONS must be a positive integer")
  await sweepPendingCollab(db)
  const hub = createCollabHub({
    db,
    env,
    host,
    idleFinalizeMs,
    invalidRoomTtlMs: readPositiveMilliseconds("COLLAB_INVALID_ROOM_TTL_MS"),
    ipHeader: process.env.COLLAB_IP_HEADER?.trim() || undefined,
    maxConnections,
    port,
    revalidateMs,
  })

  let shuttingDown: Promise<void> | undefined
  const shutdown = () => {
    if (shuttingDown === undefined) shuttingDown = shutdownCollabHub(hub)
    return shuttingDown
  }
  const handleSignal = () => {
    void shutdown().then(
      () => {
        process.exitCode = 0
        process.exit()
      },
      () => {
        console.error("collab.shutdownFailed")
        process.exitCode = 1
        process.exit()
      },
    )
  }
  process.once("SIGINT", handleSignal)
  process.once("SIGTERM", handleSignal)
  await hub.listen(port)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startCollab().catch(() => {
    console.error("collab.startupFailed")
    process.exitCode = 1
  })
}
