// CIN-89: the signed live-room WRITE on the real hub. The envelope and its
// MAC belong to live-room-rpc.test.ts and the business authorization to
// live-room-authorization.test.ts; this file proves what only the live hub
// shows: a write whose base must name the room's live canonical text, running
// under the same saveMutex as the client updates and the checkpoints, persisting
// through the injected domain command, publishing to the CRDT only after the
// command confirms, and answering every state through real HTTP on the hub's
// own listener, beside two live WebSocket sessions.
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider"
import { createClient } from "@libsql/client"
import { and, eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import { afterEach, describe, expect, test } from "vitest"
import { WebSocket } from "ws"
import * as Y from "yjs"
import { createAuth } from "@/server/auth"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createArtifact, updateArtifact } from "@/server/commands/artifact"
import { createProject, updateProject } from "@/server/commands/project"
import { contentHash } from "@/server/content-hash"
import * as schema from "@/server/db/schema"
import {
  account,
  activityEvent,
  artifact as artifactTable,
  collabDocument,
  project as projectTable,
} from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import {
  createFileDb,
  type FileDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { collabStateToMarkdown } from "./content"
import {
  type CollabLog,
  createCollabHub,
  type LiveRoomRpcAuthorizer,
  type LiveRoomRpcWriter,
  shutdownCollabHub,
} from "./hub"
import {
  LIVE_ROOM_RPC_PATH,
  type LiveRoomTargetKind,
  signLiveRoomRpc,
} from "./live-room-rpc"

// One fixture per test: a file database with an owner and a member, one
// artifact ("base body") and one project ("base desc"), and the hub with the
// live-room route on a free port. The write hook and the authorizer are
// swappable per test through `hooks`, because each scenario needs a different
// domain answer.
const RPC_SECRET = "live-room-write-test-secret-0123456789"
const PASSWORD = "live-room-write-test-password-1"
const CRED = "cred_live_write_test"

interface Hooks {
  authorize: LiveRoomRpcAuthorizer
  write: LiveRoomRpcWriter | null
}

interface RpcFixture {
  artifactId: string
  auth: ReturnType<typeof createAuth>
  dir: string
  fileDb: FileDb
  hooks: Hooks
  hub: ReturnType<typeof createCollabHub>
  member: Awaited<ReturnType<typeof seedMember>>
  owner: Awaited<ReturnType<typeof seedOwner>>
  port: number
  projectId: string
}

let fixtureSeq = 0

async function freePort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", resolve)
  })
  const address = probe.address()
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  if (!address || typeof address === "string")
    throw new Error("No free port for the live-room hub")
  return address.port
}

async function rpcFixture(options: {
  idleFinalizeMs?: number
  invalidRoomTtlMs?: number
  logger?: (entry: CollabLog) => void
  storeDebounceMs?: number
  withWrite?: boolean
}): Promise<RpcFixture> {
  fixtureSeq += 1
  const stamp = `${Date.now()}-${fixtureSeq}`
  const port = await freePort()
  const appUrl = `http://127.0.0.1:${port}`
  const dir = mkdtempSync(join(tmpdir(), "cinzel-live-write-"))
  const file = join(dir, "collab.db")
  const migrationDb = createFileDb(file)
  const owner = await seedOwner(migrationDb.db, {
    email: `owner-${stamp}@cinzel.local`,
  })
  const member = await seedMember(migrationDb.db, {
    email: `member-${stamp}@cinzel.local`,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const createdArtifact = await createArtifact(migrationDb.db, owner.actor, {
    bodyMarkdown: "base body",
    kind: "doc",
    title: "Live write document",
    now: new Date(),
  })
  const createdProject = await createProject(migrationDb.db, {
    actor: owner.actor,
    description: "base desc",
    name: `Live project ${stamp}`,
    now: new Date(),
  })
  const env: AppEnv = {
    APP_URL: appUrl,
    AUTH_SIGNUP: "open",
    BETTER_AUTH_SECRET: RPC_SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "local",
    TRUSTED_ORIGINS: appUrl,
  }
  const auth = createAuth(env)
  const context = await auth.$context
  const hashed = await context.password.hash(PASSWORD)
  const now = new Date()
  for (const item of [owner, member]) {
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
  const hooks: Hooks = {
    authorize: () => agentActorOf(owner.actor),
    write: null,
  }
  const hub = createCollabHub({
    db,
    env,
    host: "127.0.0.1",
    port,
    idleFinalizeMs: options.idleFinalizeMs ?? 300_000,
    invalidRoomTtlMs: options.invalidRoomTtlMs,
    logger: options.logger,
    storeDebounceMs: options.storeDebounceMs ?? 50,
    liveRoomRpc: {
      authorize: (request) => hooks.authorize(request),
      secret: RPC_SECRET,
      ...(options.withWrite === false
        ? {}
        : {
            write: (args) => {
              if (!hooks.write) throw new Error("live-room write hook not set")
              return hooks.write(args)
            },
          }),
    },
  })
  await hub.listen(port)
  return {
    artifactId: createdArtifact.id,
    auth,
    dir,
    fileDb: { close: () => libsqlClient.close(), db },
    hooks,
    hub,
    member,
    owner,
    port,
    projectId: createdProject.id,
  }
}

function agentActorOf(ownerActor: WorkspaceActor): WorkspaceActor {
  return { ...ownerActor, credentialId: CRED, kind: "ai_agent" }
}

const openFixtures: RpcFixture[] = []
const openProviders: ProviderHandle[] = []

afterEach(async () => {
  for (const handle of openProviders.splice(0)) destroyProvider(handle)
  for (const f of openFixtures.splice(0)) {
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
})

async function fixture(
  options: Parameters<typeof rpcFixture>[0] = {},
): Promise<RpcFixture> {
  const f = await rpcFixture(options)
  openFixtures.push(f)
  return f
}

async function login(
  auth: ReturnType<typeof createAuth>,
  appUrl: string,
  email: string,
): Promise<string> {
  const response = await auth.handler(
    new Request(`${appUrl}/auth/sign-in/email`, {
      body: JSON.stringify({ email, password: PASSWORD }),
      headers: { "content-type": "application/json", origin: appUrl },
      method: "POST",
    }),
  )
  expect(response.status).toBe(200)
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ")
}

interface ProviderHandle {
  client: HocuspocusProvider
  document: Y.Doc
  socket: HocuspocusProviderWebsocket
}

async function provider(
  f: RpcFixture,
  cookie: string,
  name: string,
): Promise<ProviderHandle> {
  const headers: Record<string, string> = {
    Cookie: cookie,
    Origin: `http://127.0.0.1:${f.port}`,
  }
  class ClientWebSocket extends WebSocket {
    constructor(url: string) {
      super(url, { headers })
    }
  }
  const document = new Y.Doc()
  const socket = new HocuspocusProviderWebsocket({
    WebSocketPolyfill: ClientWebSocket,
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
  openProviders.push(handle)
  await waitSynced(client)
  return handle
}

function destroyProvider(handle: ProviderHandle): void {
  handle.client.destroy()
  handle.socket.destroy()
  handle.document.destroy()
}

async function waitSynced(client: HocuspocusProvider): Promise<void> {
  if (client.synced) return
  await waitFor(
    () => client.synced,
    (value) => value,
    30_000,
  )
}

function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: Awaited<T>) => boolean,
  timeout = 15_000,
): Promise<Awaited<T>> {
  const start = Date.now()
  return new Promise<Awaited<T>>((resolve, reject) => {
    const tick = () => {
      void (async () => {
        const value = await read()
        if (predicate(value)) return resolve(value)
        if (Date.now() - start > timeout)
          return reject(
            new Error(
              `live-room write timeout after ${timeout} ms; last=${JSON.stringify(value)}`,
            ),
          )
        setTimeout(tick, 50)
      })()
    }
    void tick()
  })
}

let nonceSeq = 0

/** One signed call against the hub's real HTTP listener. */
async function signedRpc(
  f: RpcFixture,
  action: "read" | "write",
  target: { id: string; kind: LiveRoomTargetKind },
  body?: { baseHash: string; content: string },
  ttlMs = 10_000,
): Promise<{ body: Record<string, unknown> | null; status: number }> {
  const iat = Date.now()
  nonceSeq += 1
  const base = {
    credentialId: CRED,
    expiresAtMs: iat + ttlMs,
    issuedAtMs: iat,
    nonce: `nonce-live-write-${nonceSeq}-${fixtureSeq}`,
    secret: RPC_SECRET,
    target,
    userId: f.owner.userId,
    workspaceId: f.owner.workspaceId,
  }
  const request = await signLiveRoomRpc(
    action === "write"
      ? {
          ...base,
          action,
          baseHash: body?.baseHash ?? "0".repeat(64),
          content: body?.content ?? "",
        }
      : { ...base, action },
  )
  const response = await fetch(
    `http://127.0.0.1:${f.port}${LIVE_ROOM_RPC_PATH}`,
    {
      body: await request.arrayBuffer(),
      headers: request.headers,
      method: "POST",
    },
  )
  const text = await response.text()
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    parsed = { raw: text }
  }
  return { body: parsed, status: response.status }
}

function liveMarkdown(handle: ProviderHandle): string {
  return handle.document.getText("markdown").toString()
}

function xmlText(document: Y.Doc): string {
  return document.getXmlFragment("default").toString()
}

/** The room's canonical rich text, normalized as every hub path reads it. */
function richMarkdown(document: Y.Doc): string {
  return collabStateToMarkdown(Y.encodeStateAsUpdate(document)).trim()
}

function appendText(document: Y.Doc, text: string): void {
  const paragraph = document.getXmlFragment("default").get(0)
  if (!(paragraph instanceof Y.XmlElement))
    throw new Error("Fixture paragraph missing")
  paragraph.insert(paragraph.length, [new Y.XmlText(text)])
}

async function artifactBody(f: RpcFixture): Promise<string> {
  const rows = await f.fileDb.db
    .select({ bodyMarkdown: artifactTable.bodyMarkdown })
    .from(artifactTable)
    .where(eq(artifactTable.id, f.artifactId))
  return rows[0]?.bodyMarkdown ?? ""
}

async function projectDescription(f: RpcFixture): Promise<string> {
  const rows = await f.fileDb.db
    .select({ description: projectTable.description })
    .from(projectTable)
    .where(eq(projectTable.id, f.projectId))
  return rows[0]?.description ?? ""
}

async function updatedEvents(f: RpcFixture, targetId: string): Promise<number> {
  return (
    await f.fileDb.db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "artifact.updated"),
          eq(activityEvent.targetId, targetId),
        ),
      )
  ).length
}

/** The authorships the session's checkpoints have already made durable,
 * read straight from the target's cache row (the same pending effects a
 * finalize owes to convert into events). */
async function pendingContributors(
  f: RpcFixture,
  targetType: string,
  targetId: string,
): Promise<string[]> {
  const row = await f.fileDb.db.query.collabDocument.findFirst({
    where: and(
      eq(collabDocument.targetType, targetType),
      eq(collabDocument.targetId, targetId),
    ),
  })
  const parsed = JSON.parse(row?.pending ?? '{"contributors":[]}') as {
    contributors: string[]
  }
  return parsed.contributors
}

/** Every `project.updated` trail of the target, with its actor kind: the
 * agent's own write and the session's human trails stay distinguishable. */
async function projectTrail(
  f: RpcFixture,
): Promise<{ actorKind: string; actorUserId: string | null }[]> {
  return await f.fileDb.db
    .select({
      actorKind: activityEvent.actorKind,
      actorUserId: activityEvent.actorUserId,
    })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.type, "project.updated"),
        eq(activityEvent.targetId, f.projectId),
      ),
    )
}

describe("signed live-room writes on the real hub", () => {
  test("a live-base document write persists, answers the command's return, and shows in the other session", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `artifact:${f.artifactId}`)
    const member = await provider(f, memberCookie, `artifact:${f.artifactId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    expect(read.status).toBe(200)
    const baseHash = String(read.body?.contentHash)
    const calls: Parameters<LiveRoomRpcWriter>[0][] = []
    f.hooks.write = async ({ actor, canonicalHash, request }) => {
      calls.push({ actor, canonicalHash, request })
      return await updateArtifact(f.fileDb.db, actor, {
        artifactId: f.artifactId,
        bodyMarkdown: request.content,
        expectedBodyMarkdownHash: canonicalHash,
        now: new Date(),
      })
    }
    const response = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "agent body AG" },
    )
    expect(response.status).toBe(200)
    // The success shape: {status:"ok", result} with the command's return.
    expect(response.body?.status).toBe("ok")
    expect((response.body?.result as { id?: string } | undefined)?.id).toBe(
      f.artifactId,
    )
    // One call, with the accountable identity, the persisted base and the
    // normalized envelope untouched (the contract deep-freezes it; the hub
    // must hand over that same object).
    expect(calls).toHaveLength(1)
    const args = calls[0]
    expect(args.actor.kind).toBe("ai_agent")
    expect(args.actor.credentialId).toBe(CRED)
    expect(args.actor.userId).toBe(f.owner.userId)
    expect(args.actor.workspaceId).toBe(f.owner.workspaceId)
    // The room was clean: its persisted text is exactly what the read served.
    expect(args.canonicalHash).toBe(baseHash)
    const sent = args.request
    expect(Object.isFrozen(sent)).toBe(true)
    expect(sent.action).toBe("write")
    expect(sent.baseHash).toBe(baseHash)
    expect(sent.content).toBe("agent body AG")
    expect(sent.target).toEqual({ id: f.artifactId, kind: "artifact" })
    expect(sent.credentialId).toBe(CRED)
    expect(sent.userId).toBe(f.owner.userId)
    expect(sent.workspaceId).toBe(f.owner.workspaceId)
    expect(typeof sent.nonce).toBe("string")
    // The raw codec carried the agent body into the room and both sessions
    // (the publish crosses the WebSocket, so wait for the replica).
    await waitFor(
      () => liveMarkdown(owner),
      (value) => value === "agent body AG",
    )
    await waitFor(
      () => liveMarkdown(member),
      (value) => value === "agent body AG",
    )
    // And the base for the next write moved under it: a second write reading
    // the old base now conflicts (raw codec proven on both sides).
    const stale = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "late agent" },
    )
    expect(stale.status).toBe(409)
    expect(stale.body).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
      status: "error",
    })
    expect(await artifactBody(f)).toBe("agent body AG")
  }, 30_000)

  test("a stale project base conflicts with staleContent and writes nothing", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `project:${f.projectId}`)
    const member = await provider(f, memberCookie, `project:${f.projectId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    expect(read.status).toBe(200)
    const baseHash = String(read.body?.contentHash)
    // A human edit checkpoints: the room's live text and its persisted base
    // both move past what the agent holds.
    appendText(owner.document, " human")
    await waitFor(
      () => projectDescription(f),
      (value) => value.includes("human"),
    )
    let called = 0
    f.hooks.write = async () => {
      called += 1
      return null
    }
    const response = await signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash, content: "agent body AG" },
    )
    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: "error",
    })
    // The refusal is before the command: no callback, no room change, no
    // persistence, and the live room keeps serving the human text.
    expect(called).toBe(0)
    expect(await projectDescription(f)).toContain("human")
    expect(xmlText(member.document)).not.toContain("agent body AG")
    const after = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    expect(after.status).toBe(200)
    expect(after.body?.content).not.toBe("agent body AG")
    expect(String(after.body?.contentHash)).not.toBe(baseHash)
  }, 30_000)

  test("a stale document base conflicts with the version error and writes nothing", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `artifact:${f.artifactId}`)
    const member = await provider(f, memberCookie, `artifact:${f.artifactId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    const baseHash = String(read.body?.contentHash)
    owner.document.getText("markdown").insert(0, "early ")
    await waitFor(
      () => artifactBody(f),
      (value) => value === "early base body",
    )
    let called = 0
    f.hooks.write = async () => {
      called += 1
      return null
    }
    const response = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "agent body AG" },
    )
    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
      status: "error",
    })
    expect(called).toBe(0)
    expect(await artifactBody(f)).toBe("early base body")
    expect(liveMarkdown(member)).toBe("early base body")
  }, 30_000)

  test("a paused write holds the saveMutex: the concurrent human update lands after the commit and both survive", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `project:${f.projectId}`)
    const member = await provider(f, memberCookie, `project:${f.projectId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    const baseHash = String(read.body?.contentHash)
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let callbackStarted = false
    let writeResolved = false
    f.hooks.write = async ({ actor, canonicalHash, request }) => {
      callbackStarted = true
      await gate
      return await updateProject(f.fileDb.db, {
        actor,
        description: request.content,
        expectedDescriptionHash: canonicalHash,
        projectId: f.projectId,
        now: new Date(),
      })
    }
    const pending = signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash, content: "agent body AG" },
    )
    await waitFor(
      () => callbackStarted,
      (value) => value,
    )
    // Mid-callback (the mutex held across base, commit and publish) a human
    // edit arrives on the second session: it must queue behind the mutex,
    // not land on top of the write in progress.
    appendText(member.document, " human MM")
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(xmlText(owner.document)).not.toContain("human MM")
    expect(xmlText(owner.document)).not.toContain("agent body AG")
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(settled).toBe(false)
    releaseGate()
    const response = await pending
    expect(response.status).toBe(200)
    expect(response.body?.status).toBe("ok")
    writeResolved = true
    expect(writeResolved).toBe(true)
    // After the release both changes are in the room, on both replicas, in
    // any order: the human update was only refused entry, never dropped.
    await waitFor(
      () => xmlText(owner.document),
      (value) => value.includes("agent body AG") && value.includes("human MM"),
    )
    await waitFor(
      () => xmlText(member.document),
      (value) => value.includes("agent body AG") && value.includes("human MM"),
    )
    // The later human checkpoint keeps the agent body as its base.
    await waitFor(
      () => projectDescription(f),
      (value) => value.includes("agent body AG") && value.includes("human MM"),
    )
  }, 30_000)

  test("a domain refusal answers typed, leaves the CRDT untouched, and the room stays writable", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `artifact:${f.artifactId}`)
    const member = await provider(f, memberCookie, `artifact:${f.artifactId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    const baseHash = String(read.body?.contentHash)
    // The command rejects on its own CAS: the hub must answer the AppError's
    // status and identifiers without publishing anything.
    f.hooks.write = ({ actor, request }) =>
      updateArtifact(f.fileDb.db, actor, {
        artifactId: f.artifactId,
        bodyMarkdown: request.content,
        expectedBodyMarkdownHash: "f".repeat(64),
        now: new Date(),
      })
    const refused = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "agent body AG" },
    )
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
      status: "error",
    })
    expect(liveMarkdown(owner)).toBe("base body")
    expect(liveMarkdown(member)).toBe("base body")
    expect(await artifactBody(f)).toBe("base body")
    const after = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    expect(after.body?.content).toBe("base body")
    expect(after.body?.contentHash).toBe(baseHash)
    // And the room is neither closed nor absent: the next write with the
    // base the read just served still commits.
    f.hooks.write = ({ actor, canonicalHash, request }) =>
      updateArtifact(f.fileDb.db, actor, {
        artifactId: f.artifactId,
        bodyMarkdown: request.content,
        expectedBodyMarkdownHash: canonicalHash,
        now: new Date(),
      })
    const ok = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "agent body AG" },
    )
    expect(ok.status).toBe(200)
    expect(await artifactBody(f)).toBe("agent body AG")
  }, 30_000)

  test("absence, forbidden and a persistence failure are three different authenticated answers", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const cookie = await login(f.auth, appUrl, f.owner.actor.email)
    const owner = await provider(f, cookie, `artifact:${f.artifactId}`)
    let called = 0
    f.hooks.write = async () => {
      called += 1
      return "recorded"
    }
    // The project room was never opened here: an authenticated absence is
    // its own answer, before and distinct from any refusal.
    const absent = await signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash: "0".repeat(64), content: "x" },
    )
    expect(absent.status).toBe(404)
    expect(absent.body).toEqual({ status: "room-absent" })
    expect(called).toBe(0)
    // No actor from the authorizer forbids even for the open room.
    const keepAuthorizer = f.hooks.authorize
    f.hooks.authorize = () => null
    const forbidden = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash: "0".repeat(64), content: "x" },
    )
    expect(forbidden.status).toBe(403)
    expect(forbidden.body).toEqual({ status: "forbidden" })
    expect(called).toBe(0)
    f.hooks.authorize = keepAuthorizer
    // A persistence failure beyond the domain's types is the transport
    // failure: a bare state, no message, and the room survives it open.
    f.hooks.write = async () => {
      called += 1
      throw new Error("boom-secret")
    }
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    const failed = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash: String(read.body?.contentHash), content: "agent body AG" },
    )
    expect(failed.status).toBe(500)
    expect(failed.body).toEqual({ status: "transport-error" })
    expect(JSON.stringify(failed.body)).not.toContain("boom-secret")
    expect(called).toBe(1)
    expect(liveMarkdown(owner)).toBe("base body")
    expect(await artifactBody(f)).toBe("base body")
    const alive = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    expect(alive.status).toBe(200)
    expect(alive.body?.content).toBe("base body")
  }, 30_000)

  test("without the write hook a signed write keeps the unsupported answer and reads are untouched", async () => {
    const f = await fixture({ withWrite: false })
    const appUrl = `http://127.0.0.1:${f.port}`
    const cookie = await login(f.auth, appUrl, f.owner.actor.email)
    await provider(f, cookie, `artifact:${f.artifactId}`)
    const write = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash: "0".repeat(64), content: "agent body AG" },
    )
    expect(write.status).toBe(405)
    expect(write.body).toEqual({ status: "unsupported-action" })
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    expect(read.status).toBe(200)
    expect(read.body?.content).toBe("base body")
    expect(String(read.body?.contentHash)).toBe(await contentHash("base body"))
  }, 30_000)

  test("a room exit mid-write does not report the committed callback as absence", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({
      idleFinalizeMs: 300,
      invalidRoomTtlMs: 300,
      logger: (entry) => entries.push(entry),
    })
    const appUrl = `http://127.0.0.1:${f.port}`
    const cookie = await login(f.auth, appUrl, f.owner.actor.email)
    const owner = await provider(f, cookie, `artifact:${f.artifactId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    const baseHash = String(read.body?.contentHash)
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let started = false
    f.hooks.write = async ({ actor, canonicalHash, request }) => {
      started = true
      await gate
      return await updateArtifact(f.fileDb.db, actor, {
        artifactId: f.artifactId,
        bodyMarkdown: request.content,
        expectedBodyMarkdownHash: canonicalHash,
        now: new Date(),
      })
    }
    const pending = signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "agent body AG" },
    )
    await waitFor(
      () => started,
      (value) => value,
    )
    // The last session leaves while the command is in flight: every close
    // path waits on the mutex, so the write is not disturbed and its
    // committed answer is not downgraded to an absence.
    destroyProvider(owner)
    const index = openProviders.findIndex((h) => h.client === owner.client)
    if (index >= 0) openProviders.splice(index, 1)
    releaseGate()
    const response = await pending
    expect(response.status).toBe(200)
    expect(response.body?.status).toBe("ok")
    // The exit still runs the normal close: the store finds the agent body
    // as the room's base and finalizes without a store failure.
    await waitFor(
      () => entries.some((entry) => entry.type === "finalize"),
      (value) => value,
    )
    expect(await artifactBody(f)).toBe("agent body AG")
    expect(await updatedEvents(f, f.artifactId)).toBeGreaterThanOrEqual(1)
    expect(entries.filter((entry) => entry.type === "storeFailed")).toEqual([])
    expect(
      entries.filter(
        (entry) => entry.type === "external" || entry.type === "discard",
      ),
    ).toEqual([])
  }, 30_000)

  test("a proposal carrying the human marker from the live read keeps it exactly once, by exact output", async () => {
    // The store is held back on purpose: the human marker reaches the live
    // text (and the signed read) while the room's checkpoint still holds the
    // old description — the exact base confusion this write must survive.
    const f = await fixture({ storeDebounceMs: 10_000 })
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `project:${f.projectId}`)
    const member = await provider(f, memberCookie, `project:${f.projectId}`)
    // A human edit lands in the room: the live text the agent is about to
    // read already carries the marker. Plain words only — the rich codec
    // escapes bracket syntax in its Markdown projection.
    appendText(owner.document, " HMARK")
    await waitFor(
      () => richMarkdown(member.document),
      (value) => value.includes("HMARK"),
    )
    const read = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    expect(read.status).toBe(200)
    const live = String(read.body?.content)
    expect(live).toBe("base desc HMARK")
    const baseHash = String(read.body?.contentHash)
    // The proposal is built on that live read: it already contains the human
    // marker. Applying it must never add the marker a second time.
    const proposal = `${live} AGENT`
    f.hooks.write = async ({ actor, canonicalHash, request }) =>
      await updateProject(f.fileDb.db, {
        actor,
        description: request.content,
        expectedDescriptionHash: canonicalHash,
        projectId: f.projectId,
        now: new Date(),
      })
    const response = await signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash, content: proposal },
    )
    expect(response.status).toBe(200)
    expect(response.body?.status).toBe("ok")
    // Once the agent marker reaches the replica, the room's exact text —
    // not a marker-presence check — must be the proposal on both sessions
    // and in the database. A delta prepared on the checkpoint would show the
    // human marker twice here, as a value mismatch, not a timeout.
    await waitFor(
      () => richMarkdown(member.document),
      (value) => value.includes("AGENT"),
    )
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(richMarkdown(owner.document)).toBe(proposal)
    expect(richMarkdown(member.document)).toBe(proposal)
    expect(await projectDescription(f)).toBe(proposal)
  }, 30_000)

  test("a browser delta after the committed write neither reverts nor duplicates the agent body", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `artifact:${f.artifactId}`)
    const member = await provider(f, memberCookie, `artifact:${f.artifactId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.artifactId, kind: "artifact" },
      undefined,
    )
    const baseHash = String(read.body?.contentHash)
    f.hooks.write = async ({ actor, canonicalHash, request }) =>
      await updateArtifact(f.fileDb.db, actor, {
        artifactId: f.artifactId,
        bodyMarkdown: request.content,
        expectedBodyMarkdownHash: canonicalHash,
        now: new Date(),
      })
    const response = await signedRpc(
      f,
      "write",
      { id: f.artifactId, kind: "artifact" },
      { baseHash, content: "agent body AG" },
    )
    expect(response.status).toBe(200)
    await waitFor(
      () => liveMarkdown(owner),
      (value) => value === "agent body AG",
    )
    // A fresh human delta goes in after the command, on the browser side:
    // the prepared checkpoint the write left behind must carry the agent
    // body, so this checkpoint neither reverts it nor applies it twice.
    member.document
      .getText("markdown")
      .insert(liveMarkdown(member).length, " browser edit")
    await waitFor(
      () => artifactBody(f),
      (value) => value.includes("browser edit"),
    )
    expect(await artifactBody(f)).toBe("agent body AG browser edit")
    expect(liveMarkdown(owner)).toBe("agent body AG browser edit")
    expect(liveMarkdown(member)).toBe("agent body AG browser edit")
  }, 30_000)

  test("a queued write rechecks the actor when the room mutex becomes available", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const cookie = await login(f.auth, appUrl, f.owner.actor.email)
    await provider(f, cookie, `project:${f.projectId}`)
    const target = { id: f.projectId, kind: "project" } as const
    const baseHash = await contentHash("base desc")
    const marker = "queued edit"
    let admitted = false
    let revoked = false
    const authorize = f.hooks.authorize
    f.hooks.authorize = (request) => {
      if (request.action === "write" && request.content === marker) {
        if (revoked) return null
        admitted = true
      }
      return authorize(request)
    }
    let started = false
    let calls = 0
    let releaseGate = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    f.hooks.write = async ({ actor, canonicalHash, request }) => {
      calls += 1
      if (request.content === "base desc") {
        started = true
        await gate
      }
      return updateProject(f.fileDb.db, {
        actor,
        description: request.content,
        expectedDescriptionHash: canonicalHash,
        projectId: f.projectId,
      })
    }
    const held = signedRpc(f, "write", target, {
      baseHash,
      content: "base desc",
    })
    try {
      await waitFor(() => started, Boolean)
      const queued = signedRpc(f, "write", target, {
        baseHash,
        content: marker,
      })
      await waitFor(() => admitted, Boolean)
      revoked = true
      releaseGate()
      expect((await held).status).toBe(200)
      const result = await queued
      expect(result.status).toBe(403)
      expect(result.body).toEqual({ status: "forbidden" })
      expect(calls).toBe(1)
      expect(await projectDescription(f)).toBe("base desc")
    } finally {
      releaseGate()
      await held
    }
  }, 30_000)

  test("an envelope that expires while queued on the mutex answers expired before the callback", async () => {
    const f = await fixture()
    const appUrl = `http://127.0.0.1:${f.port}`
    const cookie = await login(f.auth, appUrl, f.owner.actor.email)
    await provider(f, cookie, `project:${f.projectId}`)
    const read = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    const baseHash = String(read.body?.contentHash)
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let started = false
    let calls = 0
    f.hooks.write = async ({ actor, canonicalHash, request }) => {
      calls += 1
      started = true
      await gate
      return await updateProject(f.fileDb.db, {
        actor,
        description: request.content,
        expectedDescriptionHash: canonicalHash,
        projectId: f.projectId,
        now: new Date(),
      })
    }
    // The first write holds the mutex inside its callback.
    const heldPromise = signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash, content: "agent body AG" },
    )
    await waitFor(
      () => started,
      (value) => value,
    )
    // Queued behind it: valid when it arrives, already lapsed when the
    // mutex finally comes to it.
    const queuedPromise = signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash, content: "queued agent" },
      300,
    )
    // Let the queued envelope reach the hub and block on the mutex, long
    // past its 300 ms window, while the first callback still holds the lock.
    await new Promise((resolve) => setTimeout(resolve, 600))
    releaseGate()
    const held = await heldPromise
    const queued = await queuedPromise
    expect(held.status).toBe(200)
    expect(held.body?.status).toBe("ok")
    // The lapsed envelope is refused as expired — the client's own distinct
    // answer — never as an absence, and never reaching the callback.
    expect(queued.status).toBe(401)
    expect(queued.body).toEqual({ status: "expired" })
    expect(calls).toBe(1)
    // The room is intact and its text is only the first write's.
    const after = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    expect(after.status).toBe(200)
    expect(String(after.body?.content)).toContain("agent body AG")
    expect(String(after.body?.content)).not.toContain("queued agent")
  }, 30_000)

  test("the last exit after a committed write finalizes at close, not at the idle hook", async () => {
    // The live audit of CIN-89: with the room's two contributions already
    // checkpointed, the signed write committed and left the room dirty with
    // no store scheduled behind it (its delta carries SERVER_ORIGIN, which
    // skips the server's own store scheduling). Closing both tabs then met a
    // dirty room, `beforeUnloadDocument` refused the unload — and the human
    // trail waited for the idle hook or the invalid-room TTL. Both timers
    // sit far outside this window: only the close itself may finalize.
    const entries: CollabLog[] = []
    const f = await fixture({
      idleFinalizeMs: 300_000,
      invalidRoomTtlMs: 300_000,
      logger: (entry) => entries.push(entry),
    })
    const appUrl = `http://127.0.0.1:${f.port}`
    const ownerCookie = await login(f.auth, appUrl, f.owner.actor.email)
    const memberCookie = await login(f.auth, appUrl, f.member.email)
    const owner = await provider(f, ownerCookie, `project:${f.projectId}`)
    const member = await provider(f, memberCookie, `project:${f.projectId}`)
    appendText(owner.document, " H1")
    appendText(member.document, " M1")
    // Both contributions are durable and sit in the session's pending cache:
    // the exact pre-write state the live audit found.
    await waitFor(
      () => projectDescription(f),
      (value) => value.includes("H1") && value.includes("M1"),
    )
    await waitFor(
      () => pendingContributors(f, "project", f.projectId),
      (value) =>
        [...value].sort().join(",") ===
        [f.member.userId, f.owner.userId].sort().join(","),
    )
    const read = await signedRpc(
      f,
      "read",
      { id: f.projectId, kind: "project" },
      undefined,
    )
    expect(read.status).toBe(200)
    const live = String(read.body?.content)
    const baseHash = String(read.body?.contentHash)
    f.hooks.write = async ({ actor, canonicalHash, request }) =>
      await updateProject(f.fileDb.db, {
        actor,
        description: request.content,
        expectedDescriptionHash: canonicalHash,
        projectId: f.projectId,
        now: new Date(),
      })
    const response = await signedRpc(
      f,
      "write",
      { id: f.projectId, kind: "project" },
      { baseHash, content: `${live} AGENT` },
    )
    expect(response.status).toBe(200)
    expect(response.body?.status).toBe("ok")
    // The agent's own trail is already in the history from the command.
    const beforeExit = await projectTrail(f)
    expect(
      beforeExit.filter((row) => row.actorKind === "ai_agent"),
    ).toHaveLength(1)
    // Both sessions close now, before the idle hook could ever run.
    for (const handle of [owner, member]) {
      destroyProvider(handle)
      const index = openProviders.findIndex((h) => h.client === handle.client)
      if (index >= 0) openProviders.splice(index, 1)
    }
    // The close carries the session to the end: the pending cache empties —
    // on the baseline it holds both contributors until the timers — and the
    // human trails land with it in the same finalize batch.
    await waitFor(
      () => pendingContributors(f, "project", f.projectId),
      (value) => value.length === 0,
      10_000,
    )
    const trail = await projectTrail(f)
    expect(
      new Set(
        trail
          .filter((row) => row.actorKind === "human")
          .map((row) => row.actorUserId ?? ""),
      ),
    ).toEqual(new Set([f.owner.userId, f.member.userId]))
    // One session, one finalize: the store's own unload carries the trail,
    // and no second timer path records the same session again.
    expect(entries.filter((entry) => entry.type === "finalize")).toHaveLength(1)
    // The text of both authorships survives the close unchanged.
    const final = await projectDescription(f)
    expect(final).toContain("H1")
    expect(final).toContain("M1")
    expect(final).toContain("AGENT")
    expect(entries.filter((entry) => entry.type === "storeFailed")).toEqual([])
  }, 30_000)
})
