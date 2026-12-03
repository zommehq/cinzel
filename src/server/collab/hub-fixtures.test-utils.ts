// Shared fixtures for the collab hub tests (hub.test.ts, hub-limits.test.ts).
// Extracted verbatim from hub.test.ts; the behaviour is unchanged.
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider"
import { MessageType } from "@hocuspocus/server"
import { createClient } from "@libsql/client"
import { drizzle } from "drizzle-orm/libsql"
import * as encoding from "lib0/encoding"
import { afterEach, expect } from "vitest"
import { WebSocket } from "ws"
import * as Y from "yjs"
import { createAuth } from "@/server/auth"
import { createArtifact } from "@/server/commands/artifact"
import { createIssue } from "@/server/commands/issue"
import * as schema from "@/server/db/schema"
import { account } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import {
  createFileDb,
  type FileDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { type CollabLog, createCollabHub, shutdownCollabHub } from "./hub"

// The collab hub binds a real 127.0.0.1 port. Each fixture takes a free
// port from the OS, so the hub test files can run in parallel workers and
// beside other local servers (dev servers, e2e runs of other checkouts)
// without sharing a port. PORT and APP_URL are live bindings: read them
// after fixture() resolves.
export let PORT = 0
export let APP_URL = ""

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
const SECRET = "collab-hub-test-secret-012345678901234567890"
export const PASSWORD = "collab-hub-test-password-123"

export interface Fixture {
  /** The document (artifact) of the owner's workspace, for `artifact:<id>` rooms. */
  artifactId: string
  auth: ReturnType<typeof createAuth>
  db: FileDb["db"]
  fileDb: FileDb
  env: AppEnv
  issueId: string
  owner: Awaited<ReturnType<typeof seedOwner>>
  member: Awaited<ReturnType<typeof seedMember>>
  third: Awaited<ReturnType<typeof seedMember>>
  hub: ReturnType<typeof createCollabHub>
  dir: string
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ")
}

export async function login(
  auth: ReturnType<typeof createAuth>,
  email: string,
): Promise<string> {
  const response = await auth.handler(
    new Request(`${APP_URL}/auth/sign-in/email`, {
      body: JSON.stringify({ email, password: PASSWORD }),
      headers: { "content-type": "application/json", origin: APP_URL },
      method: "POST",
    }),
  )
  expect(response.status).toBe(200)
  return cookieHeader(response)
}

export const socketConfig = {
  apiKey: "",
  authorization: "",
  cookie: "",
  origin: APP_URL,
}

export function socketPolyfill() {
  const headers = {
    ...(socketConfig.cookie ? { Cookie: socketConfig.cookie } : {}),
    ...(socketConfig.origin ? { Origin: socketConfig.origin } : {}),
    ...(socketConfig.authorization
      ? { Authorization: socketConfig.authorization }
      : {}),
    ...(socketConfig.apiKey ? { "x-api-key": socketConfig.apiKey } : {}),
  }
  return class ClientWebSocket extends WebSocket {
    constructor(url: string) {
      super(url, { headers })
    }
  }
}

export interface ProviderHandle {
  client: HocuspocusProvider
  document: Y.Doc
  socket: HocuspocusProviderWebsocket
}

export const activeProviders = new Set<ProviderHandle>()

interface ProviderOptions {
  cookie: string
  document?: Y.Doc
  name: string
  onAuthenticationFailed?: (event: { reason: string }) => void
  onClose?: (event: { event: { reason: string } }) => void
  onStateless?: (event: { payload: string }) => void
}
export function provider({
  cookie,
  document = new Y.Doc(),
  name,
  onAuthenticationFailed = () => {},
  onClose = () => {},
  onStateless = () => {},
}: ProviderOptions): ProviderHandle {
  socketConfig.cookie = cookie
  const socket = new HocuspocusProviderWebsocket({
    WebSocketPolyfill: socketPolyfill(),
    autoConnect: true,
    url: `ws://127.0.0.1:${PORT}/collab`,
  })
  const client = new HocuspocusProvider({
    document,
    name,
    onAuthenticationFailed,
    onClose,
    onStateless,
    token: null,
    websocketProvider: socket,
  })
  client.attach()
  const value = { client, document, socket }
  activeProviders.add(value)
  return value
}

export function failedProvider(
  cookie: string,
  name: string,
  document = new Y.Doc(),
) {
  let resolveReason: (reason: string) => void = () => {}
  const reason = new Promise<string>((resolve) => {
    resolveReason = resolve
  })
  const client = provider({
    cookie: cookie,
    name: name,
    document: document,
    onAuthenticationFailed: ({ reason: value }) => {
      resolveReason(value)
    },
  })
  return { ...client, reason }
}

export async function upgradeStatus(
  cookie: string,
  headers: Record<string, string>,
) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/collab`, {
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
    })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error("upgrade timeout"))
    }, 5000)
    ws.on("error", () => {})
    ws.on("message", () => {
      clearTimeout(timer)
      ws.terminate()
      reject(new Error("frame before admission"))
    })
    ws.on("unexpected-response", (_, response) => {
      clearTimeout(timer)
      response.resume()
      ws.terminate()
      resolve(response.statusCode ?? 0)
    })
    ws.on("open", () => {
      clearTimeout(timer)
      ws.close()
      resolve(101)
    })
  })
}

export async function waitSynced(client: HocuspocusProvider): Promise<void> {
  if (client.synced) return
  // A full-document sync (megabyte-class state) can take seconds on a loaded
  // machine; the sync itself is not under test here.
  await waitFor(
    () => client.synced,
    (value) => value,
    30_000,
  )
}

// Polls every millisecond: only for assertions inside a measured window,
// where waitFor's 50ms tick would add up to 50ms of skew.
export function waitFine<T>(
  read: () => T,
  predicate: (value: T) => boolean,
  timeout = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const timer = setInterval(() => {
      try {
        const value = read()
        if (predicate(value)) {
          clearInterval(timer)
          resolve(value)
        }
      } catch {
        // The read is not ready yet; retry on the next tick.
      }
      if (Date.now() - startedAt > timeout) {
        clearInterval(timer)
        reject(new Error("waitFine timed out"))
      }
    }, 1)
  })
}

export function waitForReason(
  reason: Promise<string>,
  timeout = 5000,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    reason,
    new Promise<string>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("collab auth timeout")),
        timeout,
      )
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export function xmlText(document: Y.Doc): string {
  return document.getXmlFragment("default").toString()
}

export function appendText(document: Y.Doc, text: string): void {
  const paragraph = document.getXmlFragment("default").get(0)
  if (!(paragraph instanceof Y.XmlElement))
    throw new Error("Fixture paragraph missing")
  paragraph.insert(paragraph.length, [new Y.XmlText(text)])
}

export function destroyProvider(value: ProviderHandle): void {
  for (const active of activeProviders) {
    if (active.client === value.client) activeProviders.delete(active)
  }
  value.client.destroy()
  value.socket.destroy()
  value.document.destroy()
}

export function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeout = 15000,
) {
  const start = Date.now()
  return new Promise<T>((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await read()
        if (predicate(value)) return resolve(value)
      } catch (error) {
        if (Date.now() - start > timeout) return reject(error)
      }
      if (Date.now() - start > timeout)
        return reject(new Error("collab test timeout"))
      setTimeout(tick, 50)
    }
    void tick()
  })
}

export async function fixture(
  options: {
    idleFinalizeMs?: number
    externalPollMs?: number
    onQuery?: (query: string) => void
    invalidRoomTtlMs?: number
    ipHeader?: string
    maxConnections?: number
    revalidateMs?: number
    storeDebounceMs?: number
    storeMaxDebounceMs?: number
    broadcastBurstBytes?: number
    broadcastBytesPerSecond?: number
    logger?: (entry: CollabLog) => void
  } = {},
): Promise<Fixture> {
  PORT = await freePort()
  APP_URL = `http://127.0.0.1:${PORT}`
  socketConfig.origin = APP_URL
  const dir = mkdtempSync(join(tmpdir(), "cinzel-collab-hub-"))
  const file = join(dir, "collab.db")
  const migrationDb = createFileDb(file)
  const owner = await seedOwner(migrationDb.db, {
    email: `owner-${Date.now()}@cinzel.local`,
  })
  const member = await seedMember(migrationDb.db, {
    role: "member",
    workspaceId: owner.workspaceId,
    email: `member-${Date.now()}@cinzel.local`,
  })
  const third = await seedMember(migrationDb.db, {
    role: "member",
    workspaceId: owner.workspaceId,
    email: `third-${Date.now()}@cinzel.local`,
  })
  const created = await createIssue(migrationDb.db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Collaborative issue",
    description: "base",
    now: new Date(),
  })
  const createdArtifact = await createArtifact(migrationDb.db, owner.actor, {
    bodyMarkdown: "base body",
    kind: "doc",
    title: "Collaborative document",
    now: new Date(),
  })
  const env: AppEnv = {
    APP_URL,
    AUTH_SIGNUP: "open",
    BETTER_AUTH_SECRET: SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "local",
    TRUSTED_ORIGINS: APP_URL,
  }
  const auth = createAuth(env)
  const context = await auth.$context
  const hashed = await context.password.hash(PASSWORD)
  const now = new Date()
  for (const item of [owner, member, third]) {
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
  const db = drizzle(libsqlClient, {
    schema,
    logger: options.onQuery
      ? { logQuery: (query) => options.onQuery?.(query) }
      : undefined,
  })
  const hub = createCollabHub({
    db,
    env,
    host: "127.0.0.1",
    port: PORT,
    revalidateMs: options.revalidateMs ?? 250,
    externalPollMs: options.externalPollMs,
    invalidRoomTtlMs: options.invalidRoomTtlMs,
    ipHeader: options.ipHeader,
    maxConnections: options.maxConnections,
    idleFinalizeMs: options.idleFinalizeMs ?? 300_000,
    logger: options.logger,
    storeDebounceMs: options.storeDebounceMs,
    storeMaxDebounceMs: options.storeMaxDebounceMs,
    broadcastBurstBytes: options.broadcastBurstBytes,
    broadcastBytesPerSecond: options.broadcastBytesPerSecond,
  })
  await hub.listen(PORT)
  return {
    artifactId: createdArtifact.id,
    auth,
    db,
    dir,
    env,
    fileDb: { close: () => libsqlClient.close(), db },
    hub,
    issueId: created.id,
    member,
    owner,
    third,
  }
}

export async function closeFixture(f: Fixture) {
  try {
    await shutdownCollabHub(f.hub)
  } finally {
    if (f.hub.httpServer.listening) {
      for (const document of f.hub.hocuspocus.documents.values())
        document.destroy()
      f.hub.hocuspocus.documents.clear()
      await f.hub.destroy()
    }
    f.fileDb.close()
    rmSync(f.dir, { force: true, recursive: true })
  }
}

export const active = new Set<Fixture>()
afterEach(async () => {
  let cleanupError: unknown
  try {
    for (const providerHandle of [...activeProviders]) {
      try {
        destroyProvider(providerHandle)
      } catch (error) {
        cleanupError ??= error
      }
    }
    for (const f of active) {
      try {
        await closeFixture(f)
      } catch (error) {
        cleanupError ??= error
      }
    }
  } finally {
    active.clear()
    socketConfig.cookie = ""
    socketConfig.origin = APP_URL
    socketConfig.authorization = ""
    socketConfig.apiKey = ""
  }
  if (cleanupError) throw cleanupError
})

export function authFrame(documentName: string): Uint8Array {
  const encoder = encoding.createEncoder()
  encoding.writeVarString(encoder, documentName)
  encoding.writeVarUint(encoder, MessageType.Auth)
  encoding.writeVarUint(encoder, 0) // AuthMessageType.Token
  encoding.writeVarString(encoder, "")
  encoding.writeVarString(encoder, "4.7.1")
  return encoding.toUint8Array(encoder)
}

export function rawCollabSocket(cookie: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/collab`, {
      headers: { Cookie: cookie, Origin: APP_URL },
    })
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error("raw socket timeout"))
    }, 5000)
    ws.on("error", (error) => {
      clearTimeout(timer)
      ws.terminate()
      reject(error)
    })
    ws.on("open", () => {
      clearTimeout(timer)
      resolve(ws)
    })
  })
}
