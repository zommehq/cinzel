import process from "node:process"
import { fileURLToPath } from "node:url"
import { getDb } from "@/server/db-provider"
import { getEnv } from "@/server/env-provider"
import { createCollabHub, shutdownCollabHub, sweepPendingCollab } from "./hub"
import { authorizeLiveRoomRpc } from "./live-room-authorization"
import { applyLiveRoomWrite } from "./live-room-write"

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
  // Fixture-only checkpoint hold (CIN-89 live-RPC e2e): a local proof that
  // must read a room before its checkpoint lands raises the store debounce
  // through this variable. Read only under ENV=local, so an accidental value
  // in a real deployment changes nothing and the hub keeps its defaults.
  const storeHoldMs =
    env.ENV === "local"
      ? readPositiveMilliseconds("CINZEL_E2E_COLLAB_STORE_HOLD_MS")
      : undefined
  await sweepPendingCollab(db)
  const hub = createCollabHub({
    db,
    env,
    host,
    idleFinalizeMs,
    invalidRoomTtlMs: readPositiveMilliseconds("COLLAB_INVALID_ROOM_TTL_MS"),
    ipHeader: process.env.COLLAB_IP_HEADER?.trim() || undefined,
    // The process configuration enables the signed live-room bridge. Each
    // request revalidates its actor in the hub's database before accessing a
    // room. Without the secret, the RPC path keeps answering 404.
    liveRoomRpc: {
      secret: env.COLLAB_LIVE_RPC_SECRET,
      authorize: (request) => authorizeLiveRoomRpc(request, db, Date.now),
      write: ({ actor, canonicalHash, request }) =>
        applyLiveRoomWrite(db, {
          actor,
          canonicalBaseHash: canonicalHash,
          request,
        }),
    },
    maxConnections,
    port,
    revalidateMs,
    ...(storeHoldMs === undefined
      ? {}
      : { storeDebounceMs: storeHoldMs, storeMaxDebounceMs: storeHoldMs }),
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
