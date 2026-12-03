import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { createArtifact, getArtifact } from "@/server/commands/artifact"
import { createInitiative, getInitiative } from "@/server/commands/initiative"
import { createProject, getProject } from "@/server/commands/project"
import { contentHash } from "@/server/content-hash"
import { ConflictError } from "@/server/errors"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolsForActor } from "../mcp-tools"
import { ARTIFACT_TOOLS } from "./tools/artifacts"
import { INITIATIVE_TOOLS } from "./tools/initiatives"
import { PROJECT_TOOLS } from "./tools/projects"
import type {
  McpLiveRoomTargetKind,
  McpLiveRoomWriteRequest,
  McpLiveRoomWriteResult,
  McpTool,
} from "./types"

/**
 * CIN-89: the live-room write wired into `update_project`, `update_initiative`
 * and `update_artifact` through the optional `McpToolContext.writeLiveRoom`.
 * Proof runs on the real `runTool` over the in-memory database with an
 * injected writer (no network): a text change ships the target, the text, the
 * base and every accepted metadata field in the one request; the room's
 * applied response comes back unwrapped and no canonical mutation runs; an
 * authenticated absence or a context without a writer keeps the canonical
 * command whole; and any failure (conflict, refusal, transport, timeout)
 * records no canonical change. A metadata-only update never reaches the room.
 */

const STORED = "stored checkpoint text"
/** The room's own command output the writer hands back as `ok`. */
const APPLIED = { appliedBy: "room", marker: "live-write" } as const

interface WriteCase {
  /** Creates the fixture and returns its id. */
  make: (
    actor: McpActor,
    db: ReturnType<typeof createMemoryDb>,
  ) => Promise<string>
  kind: McpLiveRoomTargetKind
  toolId: string
  toolScope: ApiScope
  scopes: ApiScope[]
  inputKey: "artifactId" | "initiativeId" | "projectId"
  /** Text change plus every accepted metadata field and a still-valid base. */
  fullInput: (id: string, base: string) => Record<string, unknown>
  /** The text the writer must receive: the domain normalizer's output. */
  expectedContent: string
  /** Every metadata field, in the wire shapes the old tools already took. */
  expectedMetadata: Record<string, unknown>
  /** The metadata-only input: no text, so the canonical command owns it. */
  metadataOnly: (id: string) => Record<string, unknown>
  /** The field a text change moves, for the canonical-shape comparison. */
  textField: "bodyMarkdown" | "description"
  /** Reads the stored text back through the canonical command. */
  storedText: (
    db: ReturnType<typeof createMemoryDb>,
    actor: McpActor,
    id: string,
  ) => Promise<string>
}

const CASES: WriteCase[] = [
  {
    expectedContent: "live room text",
    expectedMetadata: {
      leadUserId: null,
      name: "Renamed live",
      primaryTeamId: null,
      priority: "high",
      startDate: null,
      status: "in_progress",
      targetDate: null,
    },
    fullInput: (id, base) => ({
      description: "  live room text  ",
      expectedDescriptionHash: base,
      leadUserId: null,
      name: "Renamed live",
      primaryTeamId: null,
      priority: "high",
      projectId: id,
      startDate: null,
      status: "in_progress",
      targetDate: null,
    }),
    inputKey: "projectId",
    kind: "project",
    make: async (actor, db) => {
      const project = await createProject(db, {
        actor,
        description: STORED,
        name: "Live write project",
      })
      return project.id
    },
    metadataOnly: (id) => ({ name: "Renamed offline", projectId: id }),
    scopes: ["projects:write", "workspace:read"],
    storedText: async (db, actor, id) =>
      (await getProject(db, { actor, projectId: id })).description,
    textField: "description",
    toolId: "update_project",
    toolScope: "projects:write",
  },
  {
    // The initiative schema does not trim: the domain normalizer must.
    expectedContent: "live room text",
    expectedMetadata: {
      name: "Renamed live",
      ownerUserId: null,
      priority: "low",
      status: "active",
      targetDate: null,
    },
    fullInput: (id, base) => ({
      description: "  live room text ",
      expectedDescriptionHash: base,
      initiativeId: id,
      name: "Renamed live",
      ownerUserId: null,
      priority: "low",
      status: "active",
      targetDate: null,
    }),
    inputKey: "initiativeId",
    kind: "initiative",
    make: async (actor, db) => {
      const initiative = await createInitiative(db, {
        actor,
        description: STORED,
        name: "Live write initiative",
      })
      return initiative.id
    },
    metadataOnly: (id) => ({ initiativeId: id, name: "Renamed offline" }),
    scopes: ["initiatives:write", "workspace:read"],
    storedText: async (db, actor, id) =>
      (await getInitiative(db, { actor, initiativeId: id })).description,
    textField: "description",
    toolId: "update_initiative",
    toolScope: "initiatives:write",
  },
  {
    // The document body is stored exactly as written: no trim on the way.
    expectedContent: "  live room body, bytes kept  ",
    expectedMetadata: {
      expectedVersion: 1,
      fields: { tag: "room" },
      kind: "spec",
      ownerUserId: null,
      status: "published",
      // The tool trims through the domain's normalizeTitle before the room
      // sees it: the writer gets the title the command would have stored.
      title: "Retitled",
    },
    fullInput: (id, base) => ({
      artifactId: id,
      bodyMarkdown: "  live room body, bytes kept  ",
      expectedBodyMarkdownHash: base,
      expectedVersion: 1,
      fields: { tag: "room" },
      kind: "spec",
      ownerUserId: null,
      status: "published",
      title: "  Retitled  ",
    }),
    inputKey: "artifactId",
    kind: "artifact",
    make: async (actor, db) => {
      const created = await createArtifact(db, actor, {
        bodyMarkdown: STORED,
        kind: "doc",
        title: "Live write document",
      })
      return created.id
    },
    // A status-only update: a title change would store a new version and
    // stale the expectedVersion the room-path cases carry.
    metadataOnly: (id) => ({ artifactId: id, status: "published" }),
    scopes: ["artifacts:write", "artifacts:read"],
    storedText: async (db, actor, id) =>
      (await getArtifact(db, actor, id)).bodyMarkdown,
    textField: "bodyMarkdown",
    toolId: "update_artifact",
    toolScope: "artifacts:write",
  },
]

function toolById(tools: ReadonlyArray<McpTool<unknown>>, id: string) {
  const item = tools.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

async function seed(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return { actor, db }
}

/** A writer that records every request it was handed. */
function recorder(
  respond: (
    request: McpLiveRoomWriteRequest,
  ) => McpLiveRoomWriteResult | Promise<McpLiveRoomWriteResult>,
) {
  const calls: McpLiveRoomWriteRequest[] = []
  return {
    calls,
    writeLiveRoom: async (request: McpLiveRoomWriteRequest) => {
      calls.push(request)
      return respond(request)
    },
  }
}

const okWriter = () => ({ result: APPLIED, status: "ok" as const })

for (const testCase of CASES) {
  describe(`${testCase.toolId} live-room write (${testCase.kind})`, () => {
    const tool = toolById(
      testCase.kind === "project"
        ? PROJECT_TOOLS
        : testCase.kind === "initiative"
          ? INITIATIVE_TOOLS
          : ARTIFACT_TOOLS,
      testCase.toolId,
    )

    async function fixture() {
      const seeded = await seed(testCase.scopes)
      const id = await testCase.make(seeded.actor, seeded.db)
      const base = await contentHash(STORED)
      // The canonical reading the tool must keep when the room is absent.
      const canonical = await runTool(
        tool,
        { actor: seeded.actor, db: seeded.db },
        testCase.metadataOnly(id),
      )
      if (canonical.isError || !canonical.structuredContent) {
        throw new Error(
          `canonical update failed: ${canonical.content[0]?.text}`,
        )
      }
      return { base, canonical: canonical.structuredContent, id, seeded }
    }

    test("a text change ships target, normalized text, base and every metadata field in one request; the applied response is returned unwrapped and no canonical mutation runs", async () => {
      const { base, id, seeded } = await fixture()
      const writer = recorder(okWriter)
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        testCase.fullInput(id, base),
      )
      expect(result.isError).toBeUndefined()
      // The room's own command output is the tool payload, not re-wrapped.
      expect(result.structuredContent).toEqual(APPLIED)
      // One request carrying the whole write for the authorized target.
      expect(writer.calls).toEqual([
        {
          baseHash: base,
          content: testCase.expectedContent,
          metadata: testCase.expectedMetadata,
          target: { id, kind: testCase.kind },
        },
      ])
      // The canonical command did not run: the column still holds the old text.
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test("an empty text change is deliberate: the writer gets the empty content and the canonical command does not run", async () => {
      const { id, seeded } = await fixture()
      const writer = recorder(okWriter)
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        { [testCase.inputKey]: id, [testCase.textField]: "" },
      )
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toEqual(APPLIED)
      expect(writer.calls).toHaveLength(1)
      expect(writer.calls[0]?.content).toBe("")
      // No base was named: an explicit absence rides as null, not a guess.
      expect(writer.calls[0]?.baseHash).toBeNull()
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test("an omitted or malformed base rides as null so the present room names the conflict", async () => {
      const { id, seeded } = await fixture()
      const writer = recorder(okWriter)
      const omitted = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        { [testCase.inputKey]: id, [testCase.textField]: "new text" },
      )
      expect(omitted.isError).toBeUndefined()
      expect(writer.calls[0]?.baseHash).toBeNull()
      // 64 characters of the wrong alphabet pass the tool schema but are
      // malformed for the wire: they must not ship as a string base.
      const malformed = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        {
          [testCase.inputKey]: id,
          [testCase.textField]: "new text",
          [testCase.kind === "artifact"
            ? "expectedBodyMarkdownHash"
            : "expectedDescriptionHash"]: "Z".repeat(64),
        },
      )
      expect(malformed.isError).toBeUndefined()
      expect(writer.calls[1]?.baseHash).toBeNull()
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test("a metadata-only update never reaches the writer and keeps the canonical command whole", async () => {
      const { canonical, id, seeded } = await fixture()
      const writer = recorder(okWriter)
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        testCase.metadataOnly(id),
      )
      expect(result.isError).toBeUndefined()
      expect(writer.calls).toEqual([])
      // Same shape and content as the same update run with no writer at all.
      expect(result.structuredContent).toEqual(canonical)
      // The text was not touched by the room path.
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test("room-absent runs the canonical command and keeps its response shape", async () => {
      const { base, canonical, id, seeded } = await fixture()
      const writer = recorder(() => ({ status: "room-absent" as const }))
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        testCase.fullInput(id, base),
      )
      expect(result.isError).toBeUndefined()
      expect(writer.calls).toEqual([
        {
          baseHash: base,
          content: testCase.expectedContent,
          metadata: testCase.expectedMetadata,
          target: { id, kind: testCase.kind },
        },
      ])
      // The canonical command ran with the full input: the detail carries the
      // new text and the metadata, in the shape the offline tool always had.
      const detail = result.structuredContent as Record<string, unknown>
      expect(Object.keys(detail).sort()).toEqual(Object.keys(canonical).sort())
      const body = (detail.project ?? detail) as Record<string, unknown>
      expect(body[testCase.textField]).toBe(testCase.expectedContent)
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        testCase.expectedContent,
      )
    })

    test("with no writer configured, a text change runs the canonical command whole", async () => {
      const { base, canonical, id, seeded } = await fixture()
      const result = await runTool(
        tool,
        { actor: seeded.actor, db: seeded.db },
        testCase.fullInput(id, base),
      )
      expect(result.isError).toBeUndefined()
      // The context without a writer keeps the offline tool exactly: same
      // response shape as the canonical update, the text written to database.
      const detail = result.structuredContent as Record<string, unknown>
      expect(Object.keys(detail).sort()).toEqual(Object.keys(canonical).sort())
      const body = (detail.project ?? detail) as Record<string, unknown>
      expect(body[testCase.textField]).toBe(testCase.expectedContent)
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        testCase.expectedContent,
      )
    })

    test("a conflict rejection from the room answers the CONFLICT and records no canonical change", async () => {
      const { base, id, seeded } = await fixture()
      const writer = recorder(() => {
        throw new ConflictError("errors.common.staleContent")
      })
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        testCase.fullInput(id, base),
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        code: "CONFLICT",
        key: "errors.common.staleContent",
      })
      // The rejection never fell back: the writer ran once, the column moved
      // nowhere.
      expect(writer.calls).toHaveLength(1)
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test("a transport rejection from the room answers an error and never runs the canonical mutation", async () => {
      const { base, id, seeded } = await fixture()
      const writer = recorder(() => {
        throw new Error("hub client exploded")
      })
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        testCase.fullInput(id, base),
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({ code: "INTERNAL" })
      expect(writer.calls).toHaveLength(1)
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test("a writer resolving a status outside ok/room-absent fails without falling back", async () => {
      const { base, id, seeded } = await fixture()
      const writer = recorder(
        () =>
          ({
            status: "transport-error",
          }) as unknown as McpLiveRoomWriteResult,
      )
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        testCase.fullInput(id, base),
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({ code: "INTERNAL" })
      expect(writer.calls).toHaveLength(1)
      expect(await testCase.storedText(seeded.db, seeded.actor, id)).toBe(
        STORED,
      )
    })

    test(`the catalog hides ${testCase.toolId} without ${testCase.toolScope}, so the writer cannot run`, async () => {
      const seeded = await seed(
        testCase.scopes.filter((scope) => scope !== testCase.toolScope),
      )
      const ids = toolsForActor(seeded.actor).map((item) => item.id)
      expect(ids).not.toContain(testCase.toolId)
      const granted = await seed(testCase.scopes)
      expect(toolsForActor(granted.actor).map((item) => item.id)).toContain(
        testCase.toolId,
      )
    })
  })
}

describe("update_artifact live-room write", () => {
  test("an oversized body fails VALIDATION through the domain normalizer before the writer runs", async () => {
    const seeded = await seed(["artifacts:write", "artifacts:read"])
    const created = await createArtifact(seeded.db, seeded.actor, {
      bodyMarkdown: STORED,
      kind: "doc",
      title: "Oversize guard",
    })
    const writer = recorder(okWriter)
    const result = await runTool(
      toolById(ARTIFACT_TOOLS, "update_artifact"),
      {
        actor: seeded.actor,
        db: seeded.db,
        writeLiveRoom: writer.writeLiveRoom,
      },
      { artifactId: created.id, bodyMarkdown: "x".repeat(200_001) },
    )
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({
      code: "VALIDATION",
      key: "errors.artifact.bodyTooLong",
    })
    // The limit refused the write locally: the room was never asked, and the
    // canonical command did not run either.
    expect(writer.calls).toEqual([])
    expect(
      (await getArtifact(seeded.db, seeded.actor, created.id)).bodyMarkdown,
    ).toBe(STORED)
  })

  test("an empty or over-long title answers the command's VALIDATION keys before the writer runs", async () => {
    const seeded = await seed(["artifacts:write", "artifacts:read"])
    const created = await createArtifact(seeded.db, seeded.actor, {
      bodyMarkdown: STORED,
      kind: "doc",
      title: "Title guard",
    })
    const tool = toolById(ARTIFACT_TOOLS, "update_artifact")
    // (parity with the no-writer path) the same rejected input, run without
    // any writer, must reach the same key through the canonical command.
    for (const [title, key] of [
      ["", "errors.artifact.titleRequired"],
      ["   ", "errors.artifact.titleRequired"],
      ["x".repeat(201), "errors.artifact.titleTooLong"],
    ] as const) {
      const writer = recorder(okWriter)
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        { artifactId: created.id, bodyMarkdown: "room body", title },
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        code: "VALIDATION",
        key,
      })
      // The RPC was not called with that input, and no canonical write ran.
      expect(writer.calls).toEqual([])
      expect(
        (await getArtifact(seeded.db, seeded.actor, created.id)).bodyMarkdown,
      ).toBe(STORED)
      const offline = await runTool(
        tool,
        { actor: seeded.actor, db: seeded.db },
        { artifactId: created.id, bodyMarkdown: "room body", title },
      )
      expect(offline.structuredContent).toEqual(result.structuredContent)
    }
    // (control) a valid title with side spaces is not rejected: it reaches
    // the room already trimmed, the shape the command would have stored.
    const writer = recorder(okWriter)
    const accepted = await runTool(
      tool,
      {
        actor: seeded.actor,
        db: seeded.db,
        writeLiveRoom: writer.writeLiveRoom,
      },
      {
        artifactId: created.id,
        bodyMarkdown: "room body",
        title: `  ${"y".repeat(200)}  `,
      },
    )
    expect(accepted.isError).toBeUndefined()
    expect(writer.calls).toHaveLength(1)
    expect(writer.calls[0]?.metadata).toEqual({ title: "y".repeat(200) })
  })

  test("fields exactly at the 16 KiB cap ride to the room; one byte more is fieldsInvalid before the writer runs", async () => {
    const seeded = await seed(["artifacts:write", "artifacts:read"])
    const created = await createArtifact(seeded.db, seeded.actor, {
      bodyMarkdown: STORED,
      kind: "doc",
      title: "Fields cap",
    })
    const tool = toolById(ARTIFACT_TOOLS, "update_artifact")
    // One key "a": {"a":"…"} is 8 wrapper bytes plus the value.
    const atLimit = { a: "x".repeat(16_376) }
    expect(new TextEncoder().encode(JSON.stringify(atLimit)).byteLength).toBe(
      16_384,
    )
    // The limit refused the oversized object locally: no RPC, no write.
    const oversized = { a: "x".repeat(16_377) }
    const writer = recorder(okWriter)
    const rejected = await runTool(
      tool,
      {
        actor: seeded.actor,
        db: seeded.db,
        writeLiveRoom: writer.writeLiveRoom,
      },
      { artifactId: created.id, bodyMarkdown: "room body", fields: oversized },
    )
    expect(rejected.isError).toBe(true)
    expect(rejected.structuredContent).toEqual({
      code: "VALIDATION",
      key: "errors.artifact.fieldsInvalid",
    })
    expect(writer.calls).toEqual([])
    expect(
      (await getArtifact(seeded.db, seeded.actor, created.id)).bodyMarkdown,
    ).toBe(STORED)
    // (control) exactly at the cap: the object rides to the room as JSON.
    const accepted = await runTool(
      tool,
      {
        actor: seeded.actor,
        db: seeded.db,
        writeLiveRoom: writer.writeLiveRoom,
      },
      { artifactId: created.id, bodyMarkdown: "room body", fields: atLimit },
    )
    expect(accepted.isError).toBeUndefined()
    expect(writer.calls).toEqual([
      {
        baseHash: null,
        content: "room body",
        metadata: { fields: atLimit },
        target: { id: created.id, kind: "artifact" },
      },
    ])
  })

  test("fields holding a non-JSON value are refused as fieldsInvalid, whole object, before the writer runs", async () => {
    const seeded = await seed(["artifacts:write", "artifacts:read"])
    const created = await createArtifact(seeded.db, seeded.actor, {
      bodyMarkdown: STORED,
      kind: "doc",
      title: "Fields guard",
    })
    const writer = recorder(okWriter)
    // The catalog schema takes Record<string, unknown>, so any non-JSON leaf
    // reaches the tool: the room metadata must refuse the whole object as the
    // domain would, not ship a value the wire's JSON schema rejects (and a
    // cycle, which makes the JSON walk itself throw, stays a VALIDATION).
    const cyclic: Record<string, unknown> = { name: "loop" }
    cyclic.self = cyclic
    // (An `undefined` leaf is not a variant: over JSON it is the absent key.)
    for (const bad of [
      { nested: { when: new Date(0) } },
      { nested: { n: Number.NaN } },
      { nested: { b: 10n } },
      cyclic,
    ]) {
      const result = await runTool(
        toolById(ARTIFACT_TOOLS, "update_artifact"),
        {
          actor: seeded.actor,
          db: seeded.db,
          writeLiveRoom: writer.writeLiveRoom,
        },
        {
          artifactId: created.id,
          bodyMarkdown: "room body",
          fields: bad,
        },
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        code: "VALIDATION",
        key: "errors.artifact.fieldsInvalid",
      })
    }
    expect(writer.calls).toEqual([])
    expect(
      (await getArtifact(seeded.db, seeded.actor, created.id)).bodyMarkdown,
    ).toBe(STORED)
  })

  test("a JSON-valid fields object rides to the writer unchanged", async () => {
    const seeded = await seed(["artifacts:write", "artifacts:read"])
    const created = await createArtifact(seeded.db, seeded.actor, {
      bodyMarkdown: STORED,
      kind: "doc",
      title: "Fields pass",
    })
    const writer = recorder(okWriter)
    const result = await runTool(
      toolById(ARTIFACT_TOOLS, "update_artifact"),
      {
        actor: seeded.actor,
        db: seeded.db,
        writeLiveRoom: writer.writeLiveRoom,
      },
      {
        artifactId: created.id,
        bodyMarkdown: "room body",
        fields: { list: [1, "two", null, { deep: true }] },
      },
    )
    expect(result.isError).toBeUndefined()
    expect(writer.calls[0]?.metadata).toEqual({
      fields: { list: [1, "two", null, { deep: true }] },
    })
  })
})

describe("live-room write deadline", () => {
  test("a live write still pending when the deadline aborts answers TIMEOUT with no canonical change", async () => {
    const seeded = await seed(["projects:write", "workspace:read"])
    const project = await createProject(seeded.db, {
      actor: seeded.actor,
      description: STORED,
      name: "Deadline project",
    })
    const controller = new AbortController()
    const pending = runTool(
      toolById(PROJECT_TOOLS, "update_project"),
      {
        actor: seeded.actor,
        db: seeded.db,
        // A hub that never answers: only the deadline ends the call.
        writeLiveRoom: () => new Promise(() => undefined),
        signal: controller.signal,
      },
      { description: "never lands", projectId: project.id },
    )
    controller.abort()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({
      code: "TIMEOUT",
      key: "errors.common.timeout",
    })
    // The timed-out write recorded nothing.
    expect(
      (
        await getProject(seeded.db, {
          actor: seeded.actor,
          projectId: project.id,
        })
      ).description,
    ).toBe(STORED)
  })
})
