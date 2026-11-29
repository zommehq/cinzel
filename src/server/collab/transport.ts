import type { IncomingMessage } from "node:http"
import type { Server } from "@hocuspocus/server"
import { type WebSocket, WebSocketServer } from "ws"
import {
  assertOrigin,
  type CollabContext,
  type CollabIdentity,
  type createCollabAccess,
} from "./access"

export const COLLAB_MAX_PAYLOAD_BYTES = 1024 * 1024
// A socket whose outbound buffer (the replies and broadcasts the peer is not
// reading) passes this limit is terminated on the next send. The check lives
// on the socket's `send` itself — Hocuspocus routes every message to the
// client through it (the sync replies, the update, awareness and stateless
// broadcasts, the auth answers) — so a peer that stops reading its socket is
// cut before the queued frames grow the process memory without bound (~95 MB
// of RSS in 12 s of the reviewer's step-1 probe, ~85 MB in the awareness
// probe). A paused peer never reads a close frame, and close() would hold
// the queued buffer until the protocol timeout, so the socket is terminated.
export const COLLAB_MAX_OUTBOUND_BYTES = 4 * 1024 * 1024
interface TransportOptions {
  access: ReturnType<typeof createCollabAccess>
  env: Parameters<typeof assertOrigin>[1]
  ipHeader?: string
  logger?: (entry: { type: "failure"; key: string }) => void
  maxConnections?: number
  server: Server<CollabContext>
}
interface Admission {
  documents: Map<string, number>
  identity: CollabIdentity
  socket?: WebSocket
}
function scrub(request: IncomingMessage) {
  for (const key of ["cookie", "authorization", "x-api-key"])
    delete request.headers[key]
  for (let i = request.rawHeaders.length - 2; i >= 0; i -= 2)
    if (
      ["cookie", "authorization", "x-api-key"].includes(
        request.rawHeaders[i].toLowerCase(),
      )
    )
      request.rawHeaders.splice(i, 2)
}

export function installCollabTransport({
  access,
  env,
  ipHeader,
  logger,
  maxConnections = 500,
  server,
}: TransportOptions) {
  const sockets = new Map<string, number>()
  const documents = new Map<string, Map<string, number>>()
  const admissions = new WeakMap<Headers, Admission>()
  const rates = new Map<string, { count: number; until: number }>()
  let total = 0
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: COLLAB_MAX_PAYLOAD_BYTES,
  })
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.ping()
  }, 20_000)
  heartbeat.unref()
  server.httpServer.removeAllListeners("upgrade")
  server.httpServer.on("upgrade", async (request, socket, head) => {
    // A peer that aborts mid-upgrade (a proxy RST during authenticateUpgrade
    // or while the refuse is written) would emit an unhandled 'error' on this
    // raw socket and crash the process; destroy the socket on error from now
    // on. ws attaches its own listeners after the upgrade completes.
    socket.on("error", () => socket.destroy())
    let release: (() => void) | undefined
    let retainedHeaders: Headers | undefined
    const refuse = (status: number) => {
      scrub(request)
      socket.end(
        `HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      )
    }
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers))
      if (value)
        headers.set(key, Array.isArray(value) ? value.join(", ") : value)
    try {
      if (request.url?.split("?")[0] !== "/collab") {
        refuse(404)
        return
      }
      const now = Date.now()
      for (const [key, rate] of rates) if (rate.until <= now) rates.delete(key)
      const configuredIp = ipHeader ? headers.get(ipHeader) : null
      const ip = configuredIp || request.socket.remoteAddress || "unknown"
      const rate = rates.get(ip) ?? { count: 0, until: now + 60_000 }
      rates.set(ip, rate)
      if (++rate.count > 30) {
        refuse(429)
        return
      }
      try {
        assertOrigin(headers, env)
      } catch {
        refuse(403)
        return
      }
      let identity: CollabIdentity
      try {
        identity = await access.authenticateUpgrade(headers)
      } catch {
        refuse(401)
        return
      }
      if (socket.destroyed) return
      if (
        total >= maxConnections ||
        (sockets.get(identity.userId) ?? 0) >= 10
      ) {
        refuse(429)
        return
      }
      total++
      sockets.set(identity.userId, (sockets.get(identity.userId) ?? 0) + 1)
      const admission: Admission = { identity, documents: new Map() }
      let released = false
      release = () => {
        if (released) return
        released = true
        total--
        if (retainedHeaders) admissions.delete(retainedHeaders)
        const count = (sockets.get(identity.userId) ?? 1) - 1
        if (count) sockets.set(identity.userId, count)
        else sockets.delete(identity.userId)
        for (const [name, count] of admission.documents)
          releaseDocument(admission, name, count)
      }
      socket.once("close", release)
      scrub(request)
      headers.delete("cookie")
      headers.delete("authorization")
      headers.delete("x-api-key")
      const retained = new Request("http://localhost/collab", { headers })
      retainedHeaders = retained.headers
      admissions.set(retained.headers, admission)
      wss.handleUpgrade(request, socket, head, (ws) => {
        admission.socket = ws
        ws.on("error", () => {})
        // Hocuspocus sends every message to this client (the sync replies,
        // the update, awareness and stateless broadcasts and the auth
        // answers) through the socket's own `send`, so the outbound buffer
        // is checked on every send: past the limit the socket is terminated
        // and the message is not enqueued.
        const originalSend = ws.send.bind(ws)
        ws.send = ((data: Parameters<typeof originalSend>[0]) => {
          if (ws.bufferedAmount > COLLAB_MAX_OUTBOUND_BYTES) {
            logger?.({ type: "failure", key: "collab.outboundBuffer" })
            ws.terminate()
            return
          }
          originalSend(data)
        }) as typeof ws.send
        const client = server.hocuspocus.handleConnection(ws, retained)
        ws.on("message", (data) => {
          client.handleMessage(
            new Uint8Array(
              Buffer.isBuffer(data)
                ? data
                : Buffer.concat(
                    Array.isArray(data) ? data : [Buffer.from(data)],
                  ),
            ),
          )
        })
        ws.on("close", (code, reason) => {
          client.handleClose({ code, reason: reason.toString() })
          release?.()
        })
        ws.on("pong", () => client.touch())
      })
    } catch {
      release?.()
      refuse(401)
    } finally {
      headers.delete("cookie")
      headers.delete("authorization")
      headers.delete("x-api-key")
      scrub(request)
    }
  })
  function releaseDocument(admission: Admission, name: string, amount = 1) {
    const ownCount = admission.documents.get(name) ?? 0
    const removing = Math.min(amount, ownCount)
    if (!removing) return
    if (ownCount === removing) admission.documents.delete(name)
    else admission.documents.set(name, ownCount - removing)
    const userDocs = documents.get(admission.identity.userId)
    const count = (userDocs?.get(name) ?? removing) - removing
    if (count) userDocs?.set(name, count)
    else userDocs?.delete(name)
    if (userDocs?.size === 0) documents.delete(admission.identity.userId)
  }
  return {
    identity(headers: Headers) {
      return admissions.get(headers)?.identity
    },
    admitDocument(headers: Headers, name: string) {
      const admission = admissions.get(headers)
      if (!admission) throw { reason: "collab.forbidden" }
      const userDocs =
        documents.get(admission.identity.userId) ?? new Map<string, number>()
      if ([...userDocs.values()].reduce((sum, count) => sum + count, 0) >= 20)
        throw { reason: "collab.forbidden" }
      userDocs.set(name, (userDocs.get(name) ?? 0) + 1)
      documents.set(admission.identity.userId, userDocs)
      admission.documents.set(name, (admission.documents.get(name) ?? 0) + 1)
    },
    releaseDocument(headers: Headers, name: string) {
      const admission = admissions.get(headers)
      if (admission) releaseDocument(admission, name)
    },
    closeSocket(headers: Headers, code: number, reason: string) {
      admissions.get(headers)?.socket?.close(code, reason)
    },
    close() {
      clearInterval(heartbeat)
      for (const ws of wss.clients) ws.terminate()
      wss.close()
    },
  }
}
