// CIN-89: the signed live-room read wired onto the hub's own Node listener.
// The contract itself (live-room-rpc.test.ts) is proven in isolation; these
// tests run the real route: a signed POST over HTTP against a hub that holds
// the room open with real human WebSocket sessions.
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider"
import { createClient } from "@libsql/client"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import { afterEach, describe, expect, it } from "vitest"
import { WebSocket } from "ws"
import * as Y from "yjs"
import { createAuth } from "@/server/auth"
import { createArtifact } from "@/server/commands/artifact"
import { requireActor } from "@/server/commands/workspace"
import { contentHash } from "@/server/content-hash"
import * as schema from "@/server/db/schema"
import { account } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import {
  createFileDb,
  type FileDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  type CollabLog,
  createCollabHub,
  type LiveRoomRpcAuthorizer,
  shutdownCollabHub,
} from "./hub"
import {
  LIVE_ROOM_RPC_MAC_HEADER,
  LIVE_ROOM_RPC_MAX_BODY_BYTES,
  LIVE_ROOM_RPC_PATH,
  type LiveRoomRpcRequest,
  type LiveRoomRpcSignInput,
  type LiveRoomTargetKind,
  signLiveRoomRpc,
} from "./live-room-rpc"

const RPC_SECRET = "live-room-rpc-hub-test-secret-0123456789abcdef"
const PASSWORD = "live-room-rpc-test-password-123"
const MARKER = "<<live-marker-89>>"

async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!address || typeof address === "string")
    throw new Error("No free port for the collab hub")
  return address.port
}

interface RpcFixture {
  artifactId: string
  auth: ReturnType<typeof createAuth>
  authorizeCalls: LiveRoomRpcRequest[]
  client: ReturnType<typeof createClient>
  db: FileDb["db"]
  dir: string
  hub: ReturnType<typeof createCollabHub>
  logs: CollabLog[]
  member: Awaited<ReturnType<typeof seedMember>>
  ownerA: Awaited<ReturnType<typeof seedOwner>>
  ownerB: Awaited<ReturnType<typeof seedOwner>>
  port: number
  setAuthorizer: (next: LiveRoomRpcAuthorizer) => void
  url: string
}

type RpcMode = "enabled" | "off" | "secret-empty"

async function cookieFor(f: RpcFixture, email: string): Promise<string> {
  const response = await f.auth.handler(
    new Request(`${f.url}/auth/sign-in/email`, {
      body: JSON.stringify({ email, password: PASSWORD }),
      headers: { "content-type": "application/json", origin: f.url },
      method: "POST",
    }),
  )
  expect(response.status).toBe(200)
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ")
}

async function makeFixture(rpc: RpcMode): Promise<RpcFixture> {
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const dir = mkdtempSync(join(tmpdir(), "cinzel-live-room-rpc-"))
  const file = join(dir, "hub.db")
  const migrationDb = createFileDb(file)
  const ownerA = await seedOwner(migrationDb.db, {
    email: `live-owner-a-${Date.now()}-${nonceSeq}@cinzel.local`,
  })
  const member = await seedMember(migrationDb.db, {
    email: `live-member-${Date.now()}-${nonceSeq}@cinzel.local`,
    role: "member",
    workspaceId: ownerA.workspaceId,
  })
  const ownerB = await seedOwner(migrationDb.db, {
    email: `live-owner-b-${Date.now()}-${nonceSeq}@cinzel.local`,
  })
  const createdArtifact = await createArtifact(migrationDb.db, ownerA.actor, {
    bodyMarkdown: "base body",
    kind: "doc",
    title: "Live room RPC document",
    now: new Date(),
  })
  const env: AppEnv = {
    APP_URL: url,
    AUTH_SIGNUP: "open",
    BETTER_AUTH_SECRET: RPC_SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "local",
    TRUSTED_ORIGINS: url,
  }
  const auth = createAuth(env)
  const context = await auth.$context
  const hashed = await context.password.hash(PASSWORD)
  const now = new Date()
  for (const item of [ownerA, member]) {
    await migrationDb.db.insert(account).values({
      accountId: item.userId,
      createdAt: now,
      id: `${item.userId}-account`,
      password: hashed,
      providerId: "credential",
      updatedAt: now,
      userId: item.userId,
    })
  }
  migrationDb.close()
  const libsqlClient = createClient({ url: `file:${file}` })
  const db = drizzle(libsqlClient, { schema })
  const logs: CollabLog[] = []
  const authorizeCalls: LiveRoomRpcRequest[] = []
  // The fixture's domain hook proves the signed human exists and belongs to
  // the signed workspace, then answers with the shape the real
  // `authorizeLiveRoomRpc` returns for MCP readers: the accountable
  // `ai_agent` actor carrying the credential that signed. The definitive
  // target authorization is a later slice, so the hub's own room/workspace
  // boundary is what the workspace test exercises on top of this hook.
  const defaultAuthorize: LiveRoomRpcAuthorizer = async (request) => {
    const [identity] = await db
      .select({ banned: schema.user.banned, kind: schema.user.kind })
      .from(schema.user)
      .where(eq(schema.user.id, request.userId))
    if (identity?.kind !== "human" || identity.banned) return null
    const actor = await requireActor(db, {
      userId: request.userId,
      workspaceId: request.workspaceId,
    }).catch(() => null)
    if (!actor) return null
    return {
      ...actor,
      credentialId: request.credentialId,
      kind: "ai_agent",
    }
  }
  let authorizer: LiveRoomRpcAuthorizer = defaultAuthorize
  const hub = createCollabHub({
    db,
    env,
    host: "127.0.0.1",
    invalidRoomTtlMs: 600_000,
    idleFinalizeMs: 300_000,
    ...(rpc === "off"
      ? {}
      : {
          liveRoomRpc: {
            authorize: (request: LiveRoomRpcRequest) => {
              authorizeCalls.push(request)
              return authorizer(request)
            },
            secret: rpc === "secret-empty" ? "" : RPC_SECRET,
          },
        }),
    logger: (entry) => logs.push(entry),
    port,
    revalidateMs: 250,
    storeDebounceMs: 600_000,
    storeMaxDebounceMs: 1_200_000,
  })
  await hub.listen(port)
  return {
    artifactId: createdArtifact.id,
    auth,
    authorizeCalls,
    client: libsqlClient,
    db,
    dir,
    hub,
    logs,
    member,
    ownerA,
    ownerB,
    port,
    setAuthorizer: (next) => {
      authorizer = next
    },
    url,
  }
}

interface ClientHandle {
  client: HocuspocusProvider
  document: Y.Doc
  socket: HocuspocusProviderWebsocket
}

const openClients = new Set<ClientHandle>()
const openFixtures = new Set<RpcFixture>()

async function startedFixture(rpc: RpcMode = "enabled"): Promise<RpcFixture> {
  const f = await makeFixture(rpc)
  openFixtures.add(f)
  return f
}

function connect(f: RpcFixture, cookie: string, name: string): ClientHandle {
  const document = new Y.Doc()
  const socket = new HocuspocusProviderWebsocket({
    WebSocketPolyfill: class ClientWebSocket extends WebSocket {
      constructor(url: string) {
        super(url, { headers: { Cookie: cookie, Origin: f.url } })
      }
    },
    autoConnect: true,
    url: `ws://127.0.0.1:${f.port}/collab`,
  })
  const client = new HocuspocusProvider({
    document,
    name,
    token: null,
    websocketProvider: socket,
  })
  client.attach()
  const handle = { client, document, socket }
  openClients.add(handle)
  return handle
}

function destroy(handle: ClientHandle): void {
  openClients.delete(handle)
  handle.client.destroy()
  handle.socket.destroy()
  handle.document.destroy()
}

function waitFor<T>(
  read: () => T,
  predicate: (value: T) => boolean,
  timeout = 10_000,
): Promise<T> {
  const startedAt = Date.now()
  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      try {
        const value = read()
        if (predicate(value)) return resolve(value)
      } catch {
        // The read is not ready yet; retry on the next tick.
      }
      if (Date.now() - startedAt > timeout)
        return reject(new Error("live-room RPC test timeout"))
      setTimeout(tick, 20)
    }
    void tick()
  })
}

async function openRoom(f: RpcFixture, email: string): Promise<ClientHandle> {
  const client = connect(
    f,
    await cookieFor(f, email),
    `artifact:${f.artifactId}`,
  )
  await waitFor(
    () => client.client.synced,
    (synced) => synced,
  )
  return client
}

let nonceSeq = 0
function nextNonce(): string {
  nonceSeq += 1
  return `hub-live-nonce-${nonceSeq}-padded00`
}

interface RpcCall {
  kind?: LiveRoomTargetKind
  targetId?: string
  userId?: string
  workspaceId?: string
  write?: { baseHash: string; content: string }
}

async function sign(
  f: RpcFixture,
  call: RpcCall = {},
  overrides: Partial<LiveRoomRpcSignInput> = {},
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mac: string }> {
  const issuedAtMs = Date.now()
  const shared = {
    credentialId: "cred-hub-test",
    expiresAtMs: issuedAtMs + 15_000,
    issuedAtMs,
    nonce: nextNonce(),
    secret: RPC_SECRET,
    target: {
      id: call.targetId ?? f.artifactId,
      kind: call.kind ?? ("artifact" as LiveRoomTargetKind),
    },
    userId: call.userId ?? f.ownerA.userId,
    workspaceId: call.workspaceId ?? f.ownerA.workspaceId,
    ...overrides,
  }
  const input: LiveRoomRpcSignInput = call.write
    ? {
        ...shared,
        action: "write" as const,
        baseHash: call.write.baseHash,
        content: call.write.content,
      }
    : { ...shared, action: "read" as const }
  const signed = await signLiveRoomRpc(input)
  return {
    bytes: new Uint8Array(await signed.arrayBuffer()),
    mac: signed.headers.get(LIVE_ROOM_RPC_MAC_HEADER) ?? "",
  }
}

interface RpcAnswer {
  body: Record<string, string>
  status: number
}

async function post(
  f: RpcFixture,
  signed: { bytes: Uint8Array<ArrayBuffer>; mac: string },
  path = LIVE_ROOM_RPC_PATH,
): Promise<RpcAnswer> {
  const response = await fetch(`${f.url}${path}`, {
    body: signed.bytes,
    headers: {
      "content-type": "application/json",
      [LIVE_ROOM_RPC_MAC_HEADER]: signed.mac,
    },
    method: "POST",
  })
  const text = await response.text()
  return {
    body: text.startsWith("{")
      ? (JSON.parse(text) as Record<string, string>)
      : {},
    status: response.status,
  }
}

async function readRpc(
  f: RpcFixture,
  call: RpcCall = {},
  overrides: Partial<LiveRoomRpcSignInput> = {},
): Promise<RpcAnswer> {
  return post(f, await sign(f, call, overrides))
}

async function artifactBody(f: RpcFixture): Promise<string> {
  const [row] = await f.db
    .select({ bodyMarkdown: schema.artifact.bodyMarkdown })
    .from(schema.artifact)
    .where(eq(schema.artifact.id, f.artifactId))
  return row.bodyMarkdown
}

afterEach(async () => {
  let cleanupError: unknown
  for (const handle of [...openClients]) {
    try {
      destroy(handle)
    } catch (error) {
      cleanupError ??= error
    }
  }
  for (const f of [...openFixtures]) {
    openFixtures.delete(f)
    try {
      await shutdownCollabHub(f.hub)
    } catch (error) {
      cleanupError ??= error
    } finally {
      if (f.hub.httpServer.listening) {
        for (const document of f.hub.hocuspocus.documents.values())
          document.destroy()
        f.hub.hocuspocus.documents.clear()
        await f.hub.destroy()
      }
      f.client.close()
      rmSync(f.dir, { force: true, recursive: true })
    }
  }
  if (cleanupError) throw cleanupError
})

describe("live-room RPC read on the hub listener", () => {
  it("reads the live text and its hash from the room over the real route", async () => {
    const f = await startedFixture()
    const clientA = await openRoom(f, f.ownerA.actor.email)
    const clientB = await openRoom(f, f.member.email)
    const rawText = clientA.document.getText("markdown")
    rawText.insert(rawText.length, MARKER)
    // The marker is a real collaborative edit: it shows on the other replica.
    await waitFor(
      () => clientB.document.getText("markdown").toString(),
      (text) => text.includes(MARKER),
    )
    // …and it is absent from the canonical database field.
    expect(await artifactBody(f)).toBe("base body")

    const logsBefore = f.logs.length
    const answer = await readRpc(f)
    expect([answer.status, answer.body.status]).toEqual([200, "ok"])
    expect(Object.keys(answer.body).sort()).toEqual([
      "content",
      "contentHash",
      "status",
    ])
    expect(answer.body.content).toBe(`base body${MARKER}`)
    expect(answer.body.contentHash).toBe(await contentHash(answer.body.content))

    // The read did not checkpoint: the marker stays out of the database and
    // no log entry appeared after the request.
    expect(await artifactBody(f)).toBe("base body")
    expect(
      f.logs.slice(logsBefore).some((entry) => entry.type === "checkpoint"),
    ).toBe(false)
    expect(JSON.stringify(f.logs)).not.toContain(RPC_SECRET)

    // Health and the WebSocket path are untouched by the new route.
    const health = await fetch(`${f.url}/collab/health`)
    expect(health.status).toBe(200)
    expect(await health.text()).toBe("ok")
    const clientC = await openRoom(f, f.member.email)
    expect(clientC.document.getText("markdown").toString()).toContain(MARKER)
  }, 30_000)

  it("answers room-absent when no room is loaded", async () => {
    const f = await startedFixture()
    const answer = await readRpc(f)
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual({ status: "room-absent" })
  })

  it("a room loaded without any session answers room-absent", async () => {
    const f = await startedFixture()
    const client = await openRoom(f, f.ownerA.actor.email)
    destroy(client)
    // The document is still loaded in this process; the read must not answer
    // from it (nor fall back to the database) without a live session.
    expect(f.hub.hocuspocus.documents.has(`artifact:${f.artifactId}`)).toBe(
      true,
    )
    const answer = await readRpc(f)
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual({ status: "room-absent" })
    expect(await artifactBody(f)).toBe("base body")
  })

  it("an actor of another workspace does not reach the room", async () => {
    const f = await startedFixture()
    await openRoom(f, f.ownerA.actor.email)
    // ownerB is a real actor in its own workspace B; the room is loaded
    // under workspace A, so the actor's workspace boundary answers absent.
    const answer = await readRpc(f, {
      userId: f.ownerB.userId,
      workspaceId: f.ownerB.workspaceId,
    })
    expect(f.authorizeCalls.length).toBe(1)
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual({ status: "room-absent" })
    expect(JSON.stringify(answer.body)).not.toContain("base body")
  })

  it("the same id of another kind does not fall back to another room", async () => {
    const f = await startedFixture()
    await openRoom(f, f.ownerA.actor.email)
    const answer = await readRpc(f, { kind: "project" })
    expect(answer.status).toBe(404)
    expect(answer.body).toEqual({ status: "room-absent" })
    expect(JSON.stringify(answer.body)).not.toContain("base body")
  })

  it("a refused actor shape answers forbidden without exposing room, text or user", async () => {
    const f = await startedFixture()
    await openRoom(f, f.ownerA.actor.email)
    const realistic = {
      ...f.ownerA.actor,
      credentialId: "cred-hub-test",
      kind: "ai_agent" as const,
    }
    f.setAuthorizer(async () => null)
    const revoked = await readRpc(f)
    expect(revoked.status).toBe(403)
    expect(revoked.body).toEqual({ status: "forbidden" })
    const leaked = JSON.stringify(revoked.body)
    expect(leaked).not.toContain(f.artifactId)
    expect(leaked).not.toContain(f.ownerA.userId)
    expect(leaked).not.toContain("base body")
    expect(leaked).not.toContain(RPC_SECRET)
    // The authorized reader must be the MCP identity that signed: a human
    // session actor (the WebSocket shape) does not read through the seam.
    f.setAuthorizer(async () => f.ownerA.actor)
    const human = await readRpc(f)
    expect(human.status).toBe(403)
    expect(human.body).toEqual({ status: "forbidden" })
    // …and neither does an agent actor carrying another credential than the
    // envelope signed.
    f.setAuthorizer(async () => ({ ...realistic, credentialId: "other-key" }))
    const otherCredential = await readRpc(f)
    expect(otherCredential.status).toBe(403)
    expect(otherCredential.body).toEqual({ status: "forbidden" })
    // An agent actor without a credential id is not accountable for the read.
    f.setAuthorizer(async () => ({ ...realistic, credentialId: undefined }))
    const credentialless = await readRpc(f)
    expect(credentialless.status).toBe(403)
    expect(credentialless.body).toEqual({ status: "forbidden" })
    // Control: the realistic MCP identity passes (same room, same envelope).
    f.setAuthorizer(async () => realistic)
    const allowed = await readRpc(f)
    expect(allowed.status).toBe(200)
    expect(allowed.body.status).toBe("ok")
  })

  it("refuses a write before any authorization and without touching the room", async () => {
    const f = await startedFixture()
    await openRoom(f, f.ownerA.actor.email)
    const answer = await readRpc(f, {
      write: { baseHash: "0".repeat(64), content: "injected write" },
    })
    expect(answer.status).toBe(405)
    expect(answer.body).toEqual({ status: "unsupported-action" })
    expect(f.authorizeCalls.length).toBe(0)
    expect(JSON.stringify(answer.body)).not.toContain("injected write")
    expect(await artifactBody(f)).toBe("base body")
  })

  it("keeps the contract states on the route", async () => {
    const f = await startedFixture()
    const good = await sign(f)
    const tampered = {
      bytes: good.bytes,
      mac: `${good.mac.slice(0, 62)}${good.mac[62] === "0" ? "1" : "0"}${good.mac.slice(63)}`,
    }
    const badMac = await post(f, tampered)
    expect(badMac.status).toBe(401)
    expect(badMac.body).toEqual({ reason: "mac", status: "rejected" })

    const first = await post(f, good)
    expect(first.status).toBe(404) // no room loaded, but the nonce is claimed
    const replayed = await post(f, good)
    expect(replayed.status).toBe(401)
    expect(replayed.body).toEqual({ reason: "replayed", status: "rejected" })

    const expiring = await sign(
      f,
      {},
      {
        expiresAtMs: Date.now() + 30,
        issuedAtMs: Date.now(),
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 150))
    const tooLate = await post(f, expiring)
    expect(tooLate.status).toBe(401)
    expect(tooLate.body).toEqual({ status: "expired" })

    // Only the exact path and method reach the contract.
    const get = await fetch(`${f.url}${LIVE_ROOM_RPC_PATH}`)
    expect(get.status).toBe(404)
    expect(get.headers.get("content-type")).toContain("text/plain")
    const wrongPath = await post(f, await sign(f), `${LIVE_ROOM_RPC_PATH}x`)
    expect(wrongPath.status).toBe(404)
    expect(wrongPath.body.status).toBeUndefined()

    // A declared oversize body is refused before anything is decoded.
    const oversized = await post(f, {
      bytes: new Uint8Array(LIVE_ROOM_RPC_MAX_BODY_BYTES + 1024),
      mac: "0".repeat(64),
    })
    expect(oversized.status).toBe(401)
    expect(oversized.body).toEqual({ reason: "size", status: "rejected" })
  })

  it("bounds a chunked body through the stream bridge", async () => {
    const f = await startedFixture()
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(f.port, "127.0.0.1")
      let text = ""
      const settle = () => {
        clearTimeout(timer)
        socket.destroy()
        resolve(text)
      }
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error("chunked request timeout"))
      }, 5_000)
      socket.on("data", (chunk) => {
        text += chunk.toString()
        if (text.includes("}")) settle()
      })
      socket.on("error", () => {
        if (text.includes("401")) settle()
        else {
          clearTimeout(timer)
          reject(new Error("chunked request failed"))
        }
      })
      socket.write(
        `POST ${LIVE_ROOM_RPC_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${f.port}\r\nConnection: close\r\ncontent-type: application/json\r\n${LIVE_ROOM_RPC_MAC_HEADER}: ${"0".repeat(64)}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      )
      const chunk = Buffer.alloc(128 * 1024, 0x61)
      for (
        let sent = 0;
        sent <= LIVE_ROOM_RPC_MAX_BODY_BYTES;
        sent += chunk.length
      ) {
        socket.write(`${chunk.length.toString(16)}\r\n`)
        socket.write(chunk)
        socket.write("\r\n")
      }
      socket.write("0\r\n\r\n")
    })
    expect(answer).toContain("401")
    expect(answer).toContain('"reason":"size"')
  })

  it("leaves the route a plain 404 when the option is off", async () => {
    const off = await startedFixture("off")
    const answer = await post(off, await sign(off))
    expect(answer.status).toBe(404)
    expect(JSON.stringify(answer.body)).not.toContain("room-absent")
    const health = await fetch(`${off.url}/collab/health`)
    expect(health.status).toBe(200)
    const client = await openRoom(off, off.ownerA.actor.email)
    expect(client.client.synced).toBe(true)

    // A configured authorizer without a usable secret also stays disabled.
    const empty = await startedFixture("secret-empty")
    const disabled = await post(empty, await sign(empty))
    expect(disabled.status).toBe(404)
  })
})
