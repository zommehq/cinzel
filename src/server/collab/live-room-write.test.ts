import { and, eq } from "drizzle-orm"
import { beforeEach, describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createArtifact, getArtifact } from "@/server/commands/artifact"
import { createInitiative, getInitiative } from "@/server/commands/initiative"
import { createProject, getProject } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import { contentHash } from "@/server/content-hash"
import { activityEvent, artifactVersion } from "@/server/db/schema"
import { AppError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  createLiveRoomReplayGuard,
  executeLiveRoomRpc,
  isLiveRoomRpcRefusal,
  LIVE_ROOM_RPC_MAX_BODY_BYTES,
  LIVE_ROOM_RPC_MAX_WINDOW_MS,
  type LiveRoomRpcOutcome,
  type LiveRoomRpcRequest,
  type LiveRoomTargetKind,
  type LiveRoomWriteMetadata,
  signLiveRoomRpc,
} from "./live-room-rpc"
import {
  applyLiveRoomWrite,
  normalizeLiveRoomWriteContent,
} from "./live-room-write"

const SECRET = new TextEncoder().encode(
  "live-room-write-test-secret-0123456789abcdef",
)
const T0 = 1_770_000_000_000

let clock = T0
let nonceSeq = 0
function nonce(): string {
  nonceSeq += 1
  return `write-test-nonce-${nonceSeq}-padded`
}

beforeEach(() => {
  clock = T0
})

/** The hub's own pass-through: the command's detail or its AppError. */
type WriteOutput =
  | { ok: false; code: string; key: string; name: string }
  | { ok: true; value: unknown }

interface DeliverInput {
  actor: WorkspaceActor
  baseHash?: string | null
  canonicalBaseHash: string
  content: string
  db: AppDatabase
  id: string
  kind: LiveRoomTargetKind
  metadata?: LiveRoomWriteMetadata
}

/**
 * The full authorized path on the official runner: a real signed envelope
 * over the shared secret, the real executor, and the handler applying the
 * verified write through the adapter. Anything the contract refuses never
 * reaches the domain, and anything the domain refuses comes back as the
 * command's own AppError, never a transport state.
 */
async function deliver(
  input: DeliverInput,
): Promise<{ output?: WriteOutput; reason?: string; status: string }> {
  // Signing validates the envelope under the hub's own schema, so a form the
  // hub would refuse never even becomes an envelope: the signer refuses it
  // with the same slug. Either way nothing reaches the handler.
  let request: Awaited<ReturnType<typeof signLiveRoomRpc>>
  try {
    request = await signLiveRoomRpc({
      action: "write",
      baseHash: input.baseHash ?? null,
      content: input.content,
      credentialId: "cred-live-room",
      expiresAtMs: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS,
      issuedAtMs: clock,
      metadata: input.metadata,
      nonce: nonce(),
      secret: SECRET,
      target: { id: input.id, kind: input.kind },
      userId: input.actor.userId,
      workspaceId: input.actor.workspaceId,
    })
  } catch (thrown: unknown) {
    if (isLiveRoomRpcRefusal(thrown)) {
      return { reason: thrown.reason, status: "rejected" }
    }
    throw thrown
  }
  const handler = async (
    req: LiveRoomRpcRequest,
  ): Promise<LiveRoomRpcOutcome<WriteOutput>> => {
    if (req.action !== "write") return { status: "transport-error" }
    try {
      const value = await applyLiveRoomWrite(input.db, {
        actor: input.actor,
        canonicalBaseHash: input.canonicalBaseHash,
        request: req,
      })
      return { output: { ok: true, value }, status: "ok" }
    } catch (error) {
      if (error instanceof AppError) {
        return {
          output: {
            code: error.code,
            key: error.key,
            name: error.name,
            ok: false,
          },
          status: "ok",
        }
      }
      throw error
    }
  }
  return executeLiveRoomRpc(request, {
    handler,
    nowMs: () => clock,
    replay: createLiveRoomReplayGuard(),
    secret: SECRET,
  })
}

function agentActorOf(actor: WorkspaceActor): WorkspaceActor {
  return {
    ...actor,
    credentialId: "key-mcp-live-room",
    kind: "ai_agent",
  }
}

interface Fixture {
  agent: WorkspaceActor
  db: AppDatabase
  owner: WorkspaceActor
  workspaceId: string
}

async function fixture(): Promise<Fixture> {
  const db = createMemoryDb()
  const { actor, workspaceId } = await seedOwner(db)
  return { agent: agentActorOf(actor), db, owner: actor, workspaceId }
}

async function projectEvents(db: AppDatabase, projectId: string) {
  return db
    .select({
      actorCredentialId: activityEvent.actorCredentialId,
      actorKind: activityEvent.actorKind,
      actorUserId: activityEvent.actorUserId,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, projectId),
        eq(activityEvent.type, "project.updated"),
      ),
    )
}

async function topVersion(db: AppDatabase, artifactId: string) {
  const rows = await db
    .select({ version: artifactVersion.version })
    .from(artifactVersion)
    .where(eq(artifactVersion.artifactId, artifactId))
  return rows.length === 0 ? 0 : Math.max(...rows.map((r) => r.version))
}

describe("a project write through the signed envelope", () => {
  test("content and typed metadata apply in one command, with MCP authorship", async () => {
    const f = await fixture()
    const created = await createProject(f.db, {
      actor: f.owner,
      description: "old description",
      name: "Old name",
    })
    const base = await contentHash("old description")

    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: base,
      content: "  # New body  ",
      db: f.db,
      id: created.id,
      kind: "project",
      metadata: { name: "Renamed", status: "in_progress" },
    })

    expect(result.status).toBe("ok")
    const detail = (result.output as Extract<WriteOutput, { ok: true }>).value
    await expect(
      getProject(f.db, { actor: f.owner, projectId: created.id }),
    ).resolves.toEqual(detail)
    expect(detail).toMatchObject({
      description: "# New body",
      id: created.id,
      name: "Renamed",
      status: "in_progress",
    })
    // One command wrote body and fields together: one project.updated trail,
    // recorded under the MCP actor the hub authorized.
    const events = await projectEvents(f.db, created.id)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorCredentialId: "key-mcp-live-room",
      actorKind: "ai_agent",
      actorUserId: f.owner.userId,
    })
  })

  test("a stale canonical version conflicts although the live base is valid", async () => {
    const f = await fixture()
    const created = await createProject(f.db, {
      actor: f.owner,
      description: "old description",
      name: "Old name",
    })
    const liveBase = await contentHash("old description")
    const movedCanonical = await contentHash("canonical of an earlier save")
    const before = await getProject(f.db, {
      actor: f.owner,
      projectId: created.id,
    })

    const result = await deliver({
      actor: f.agent,
      baseHash: liveBase,
      canonicalBaseHash: movedCanonical,
      content: "written from the room",
      db: f.db,
      id: created.id,
      kind: "project",
      metadata: { name: "Renamed too" },
    })

    expect(result.status).toBe("ok")
    expect(result.output).toEqual({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      name: "ConflictError",
      ok: false,
    })
    const after = await getProject(f.db, {
      actor: f.owner,
      projectId: created.id,
    })
    expect(after).toEqual(before)
    expect(await projectEvents(f.db, created.id)).toHaveLength(0)
  })
})

describe("an initiative write through the signed envelope", () => {
  test("content and metadata apply and the detail comes back as the tool's", async () => {
    const f = await fixture()
    const member = await seedMember(f.db, {
      role: "member",
      workspaceId: f.workspaceId,
    })
    const created = await createInitiative(f.db, {
      actor: f.owner,
      description: "old description",
      name: "Old initiative",
    })
    const base = await contentHash("old description")

    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: base,
      content: "initiative body",
      db: f.db,
      id: created.id,
      kind: "initiative",
      metadata: { name: "Renamed initiative", ownerUserId: member.userId },
    })

    expect(result.status).toBe("ok")
    const detail = (result.output as Extract<WriteOutput, { ok: true }>).value
    await expect(
      getInitiative(f.db, { actor: f.owner, initiativeId: created.id }),
    ).resolves.toEqual(detail)
    expect(detail).toMatchObject({
      description: "initiative body",
      name: "Renamed initiative",
      ownerUserId: member.userId,
    })
  })

  test("the command's CAS still guards the canonical version", async () => {
    const f = await fixture()
    const created = await createInitiative(f.db, {
      actor: f.owner,
      description: "old description",
      name: "Old initiative",
    })
    const result = await deliver({
      actor: f.agent,
      baseHash: await contentHash("old description"),
      canonicalBaseHash: await contentHash("moved elsewhere"),
      content: "room text",
      db: f.db,
      id: created.id,
      kind: "initiative",
    })
    expect(result.output).toEqual({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      name: "ConflictError",
      ok: false,
    })
    const after = await getInitiative(f.db, {
      actor: f.owner,
      initiativeId: created.id,
    })
    expect(after.description).toBe("old description")
  })
})

describe("a document write through the signed envelope", () => {
  async function seededArtifact(f: Fixture) {
    const created = await createArtifact(f.db, f.owner, {
      bodyMarkdown: "old body",
      fields: { a: 1 },
      kind: "doc",
      title: "Old title",
    })
    return { base: await contentHash("old body"), created }
  }

  test("body and metadata land together and the version rule is the command's", async () => {
    const f = await fixture()
    const { base, created } = await seededArtifact(f)

    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: base,
      content: "new body",
      db: f.db,
      id: created.id,
      kind: "artifact",
      metadata: {
        expectedVersion: 1,
        fields: { plan: [1, 2] },
        title: "New title",
      },
    })

    expect(result.status).toBe("ok")
    const detail = (result.output as Extract<WriteOutput, { ok: true }>)
      .value as Record<string, unknown>
    await expect(getArtifact(f.db, f.owner, created.id)).resolves.toEqual(
      detail,
    )
    expect(detail).toMatchObject({
      bodyMarkdown: "new body",
      currentVersion: 2,
      fields: { plan: [1, 2] },
      title: "New title",
    })
    expect(detail.bodyMarkdownHash).toBe(await contentHash("new body"))
    expect(await topVersion(f.db, created.id)).toBe(2)
  })

  test("a title change versions the document even when the body stands", async () => {
    const f = await fixture()
    const { base, created } = await seededArtifact(f)

    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: base,
      content: "old body",
      db: f.db,
      id: created.id,
      kind: "artifact",
      metadata: { title: "Retitled" },
    })

    expect(result.status).toBe("ok")
    const after = await getArtifact(f.db, f.owner, created.id)
    expect(after.currentVersion).toBe(2)
    expect(after.title).toBe("Retitled")
    expect(after.bodyMarkdown).toBe("old body")
  })

  test("expectedVersion is preserved: a stale one conflicts and records nothing", async () => {
    const f = await fixture()
    const { base, created } = await seededArtifact(f)

    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: base,
      content: "new body",
      db: f.db,
      id: created.id,
      kind: "artifact",
      metadata: { expectedVersion: 2 },
    })

    expect(result.output).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
      name: "AppError",
      ok: false,
    })
    expect(await topVersion(f.db, created.id)).toBe(1)
  })

  test("a stale canonical body conflicts even when the envelope base is the live one", async () => {
    const f = await fixture()
    const { base, created } = await seededArtifact(f)

    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: await contentHash("body of an earlier checkpoint"),
      content: "new body",
      db: f.db,
      id: created.id,
      kind: "artifact",
    })

    expect(result.output).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
      name: "AppError",
      ok: false,
    })
    const after = await getArtifact(f.db, f.owner, created.id)
    expect(after.bodyMarkdown).toBe("old body")
    expect(after.currentVersion).toBe(1)
  })

  test("a valid large file fits the wire budget and stores byte-exact", async () => {
    const f = await fixture()
    const { base, created } = await seededArtifact(f)
    const content = "\u0001".repeat(200_000)

    const signed = await signLiveRoomRpc({
      action: "write",
      baseHash: base,
      content,
      credentialId: "cred-live-room",
      expiresAtMs: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS,
      issuedAtMs: clock,
      metadata: { fields: { blob: "x".repeat(16_300) }, title: "Big doc" },
      nonce: nonce(),
      secret: SECRET,
      target: { id: created.id, kind: "artifact" },
      userId: f.owner.userId,
      workspaceId: f.workspaceId,
    })
    const bytes = await signed.clone().arrayBuffer()
    expect(bytes.byteLength).toBeLessThanOrEqual(LIVE_ROOM_RPC_MAX_BODY_BYTES)

    const handler = async (
      req: LiveRoomRpcRequest,
    ): Promise<LiveRoomRpcOutcome<WriteOutput>> => {
      if (req.action !== "write") return { status: "transport-error" }
      const value = await applyLiveRoomWrite(f.db, {
        actor: f.agent,
        canonicalBaseHash: base,
        request: req,
      })
      return { output: { ok: true, value }, status: "ok" }
    }
    const result = await executeLiveRoomRpc(signed, {
      handler,
      nowMs: () => clock,
      replay: createLiveRoomReplayGuard(),
      secret: SECRET,
    })

    expect(result.status).toBe("ok")
    const after = await getArtifact(f.db, f.owner, created.id)
    expect(after.bodyMarkdown).toBe(content)
    expect(after.bodyMarkdown.length).toBe(200_000)
    expect(after.fields).toEqual({ blob: "x".repeat(16_300) })
  })
})

describe("metadata cannot smuggle identity, body or base", () => {
  const hostile: { kind: LiveRoomTargetKind; metadata: unknown }[] = [
    { kind: "project", metadata: { projectId: "p-1" } },
    { kind: "project", metadata: { id: "p-1" } },
    { kind: "project", metadata: { kind: "artifact" } },
    { kind: "project", metadata: { description: "redefined" } },
    { kind: "project", metadata: { content: "redefined" } },
    { kind: "project", metadata: { baseHash: "ab".repeat(32) } },
    { kind: "project", metadata: { expectedVersion: 1 } },
    { kind: "project", metadata: { expectedDescriptionHash: "ab".repeat(32) } },
    { kind: "project", metadata: { name: "x".repeat(81) } },
    { kind: "project", metadata: { status: "active" } },
    { kind: "project", metadata: { startDate: "2026-02-31" } },
    { kind: "project", metadata: { leadUserId: "" } },
    { kind: "initiative", metadata: { initiativeId: "i-1" } },
    { kind: "initiative", metadata: { title: "t" } },
    { kind: "initiative", metadata: { status: "paused" } },
    { kind: "initiative", metadata: { targetDate: "2026-13-01" } },
    { kind: "initiative", metadata: { ownerUserId: "" } },
    { kind: "artifact", metadata: { artifactId: "a-1" } },
    { kind: "artifact", metadata: { name: "n" } },
    { kind: "artifact", metadata: { bodyMarkdown: "b" } },
    {
      kind: "artifact",
      metadata: { expectedBodyMarkdownHash: "ab".repeat(32) },
    },
    { kind: "artifact", metadata: { expectedVersion: 1.5 } },
    { kind: "artifact", metadata: { kind: "release" } },
    { kind: "artifact", metadata: { title: "" } },
    { kind: "artifact", metadata: { fields: [1, 2] } },
    { kind: "artifact", metadata: { fields: { b: "x".repeat(16_377) } } },
  ]

  test.each(hostile)(
    "a $kind write with metadata %j is refused before the handler",
    async ({ kind, metadata }) => {
      const f = await fixture()
      const target =
        kind === "project"
          ? await createProject(f.db, { actor: f.owner, name: "Target" })
          : kind === "initiative"
            ? await createInitiative(f.db, { actor: f.owner, name: "Target" })
            : await createArtifact(f.db, f.owner, {
                kind: "doc",
                title: "Target",
              })
      const base = await contentHash(
        kind === "artifact"
          ? (await getArtifact(f.db, f.owner, target.id)).bodyMarkdown
          : "",
      )
      const result = await deliver({
        actor: f.agent,
        baseHash: base,
        canonicalBaseHash: base,
        content: "text",
        db: f.db,
        id: target.id,
        kind,
        metadata: metadata as LiveRoomWriteMetadata,
      })
      expect(result).toEqual({ reason: "shape", status: "rejected" })
    },
  )

  test("fields exactly at the 16 KiB domain cap are accepted", async () => {
    const f = await fixture()
    const created = await createArtifact(f.db, f.owner, {
      kind: "doc",
      title: "Target",
    })
    const base = await contentHash("")
    const result = await deliver({
      actor: f.agent,
      baseHash: base,
      canonicalBaseHash: base,
      content: "body",
      db: f.db,
      id: created.id,
      kind: "artifact",
      metadata: { fields: { b: "x".repeat(16_376) } },
    })
    expect(result.status).toBe("ok")
  })
})

describe("the normalizer mirrors each target's own command", () => {
  test("descriptions trim through the project and initiative rules", () => {
    expect(normalizeLiveRoomWriteContent("project", "  keep me  ")).toBe(
      "keep me",
    )
    expect(normalizeLiveRoomWriteContent("initiative", " keep  me ")).toBe(
      "keep  me",
    )
  })

  test("a document body crosses byte-exact, spaces included", () => {
    expect(normalizeLiveRoomWriteContent("artifact", " x \n")).toBe(" x \n")
  })

  test("over-cap content throws the command's own ValidationError", () => {
    const thrown: AppError[] = []
    for (const kind of ["project", "initiative"] as const) {
      try {
        normalizeLiveRoomWriteContent(kind, "x".repeat(20_001))
      } catch (error) {
        thrown.push(error as AppError)
      }
    }
    expect(thrown.map((error) => error.key)).toEqual([
      "errors.project.descriptionTooLong",
      "errors.initiative.descriptionTooLong",
    ])
    try {
      normalizeLiveRoomWriteContent("artifact", "x".repeat(200_001))
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).key).toBe("errors.artifact.bodyTooLong")
    }
  })
})

describe("the envelope carries an explicit null base", () => {
  test("a write signed with baseHash null still applies under the canonical hash", async () => {
    const f = await fixture()
    const created = await createProject(f.db, {
      actor: f.owner,
      description: "old description",
      name: "Old name",
    })
    const base = await contentHash("old description")

    const result = await deliver({
      actor: f.agent,
      baseHash: null,
      canonicalBaseHash: base,
      content: "re-applied canonical text",
      db: f.db,
      id: created.id,
      kind: "project",
    })

    expect(result.status).toBe("ok")
    const after = await getProject(f.db, {
      actor: f.owner,
      projectId: created.id,
    })
    expect(after.description).toBe("re-applied canonical text")
  })
})
