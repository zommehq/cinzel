import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { createArtifact } from "@/server/commands/artifact"
import { createInitiative } from "@/server/commands/initiative"
import { createIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import { contentHash } from "@/server/content-hash"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolsForActor } from "../mcp-tools"
import { ARTIFACT_TOOLS } from "./tools/artifacts"
import { INITIATIVE_TOOLS } from "./tools/initiatives"
import { PROJECT_TOOLS } from "./tools/projects"
import type {
  McpLiveRoomReadResult,
  McpLiveRoomTargetKind,
  McpTool,
} from "./types"

/**
 * CIN-89: the live-room read wired into `get_project`, `get_initiative` and
 * `get_artifact` through the optional `McpToolContext.readLiveRoom`. Proof
 * runs on the real `runTool` over the in-memory database with an injected
 * reader (no network): live content different from the column reaches the
 * response with its own hash, an absence keeps the canonical reading, and a
 * failure — refused, transport error, throw or deadline — keeps error
 * semantics instead of a stale success. A foreign target and a key without
 * the tool scope must never reach the reader.
 */

const STORED = "stored checkpoint text"
const LIVE = "live room content, never in the column"

interface LiveCase {
  /** Reads the record detail out of the tool's structured payload. */
  detail: (payload: Record<string, unknown>) => Record<string, unknown>
  /** Creates the fixture and returns its id. */
  make: (actor: McpActor, db: AppDatabase, teamId: string) => Promise<string>
  kind: McpLiveRoomTargetKind
  notFoundKey: string
  /** The scopes the calling key carries for the case. */
  scopes: ApiScope[]
  /** The tool scope without which the catalog hides the tool. */
  toolScope: ApiScope
  toolId: string
  tools: ReadonlyArray<McpTool<unknown>>
  /** The two fields the live room replaces together, and the input key. */
  hashField: string
  inputKey: "artifactId" | "initiativeId" | "projectId"
  textField: string
}

const CASES: LiveCase[] = [
  {
    detail: (payload) => payload.project as Record<string, unknown>,
    hashField: "descriptionHash",
    inputKey: "projectId",
    kind: "project",
    make: async (actor, db, teamId) => {
      const project = await createProject(db, {
        actor,
        description: STORED,
        name: "Live room project",
      })
      // One linked issue keeps the issues branch of the payload alive, so
      // the metadata-preserved claim covers it too.
      await createIssue(db, {
        actor: actor as never,
        projectId: project.id,
        teamId,
        title: "Issue beside the live read",
      } as never)
      return project.id
    },
    notFoundKey: "errors.project.notFound",
    scopes: ["projects:write", "workspace:read", "issues:read"],
    textField: "description",
    toolScope: "workspace:read",
    toolId: "get_project",
    tools: PROJECT_TOOLS,
  },
  {
    detail: (payload) => payload.initiative as Record<string, unknown>,
    hashField: "descriptionHash",
    inputKey: "initiativeId",
    kind: "initiative",
    make: async (actor, db) => {
      const initiative = await createInitiative(db, {
        actor,
        description: STORED,
        name: "Live room initiative",
      })
      return initiative.id
    },
    notFoundKey: "errors.initiative.notFound",
    scopes: ["initiatives:write", "workspace:read"],
    textField: "description",
    toolScope: "workspace:read",
    toolId: "get_initiative",
    tools: INITIATIVE_TOOLS,
  },
  {
    detail: (payload) => payload,
    hashField: "bodyMarkdownHash",
    inputKey: "artifactId",
    kind: "artifact",
    make: async (actor, db) => {
      const project = await createProject(db, { actor, name: "Link anchor" })
      const created = await createArtifact(db, actor, {
        bodyMarkdown: STORED,
        kind: "doc",
        links: [{ target: { id: project.id, type: "project" } }],
        title: "Live room document",
      })
      return created.id
    },
    notFoundKey: "errors.artifact.notFound",
    scopes: ["artifacts:write", "artifacts:read"],
    textField: "bodyMarkdown",
    toolScope: "artifacts:read",
    toolId: "get_artifact",
    tools: ARTIFACT_TOOLS,
  },
]

function toolById(tools: ReadonlyArray<McpTool<unknown>>, id: string) {
  const item = tools.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

async function seed(scopes: ApiScope[], email?: string) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db, email ? { email } : undefined)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return { actor, db, teamId: seeded.teamId, workspaceId: seeded.workspaceId }
}

/** The same actor shape for a second member of the same database. */
function asAgent(
  seeded: Awaited<ReturnType<typeof seedOwner>>,
  scopes: ApiScope[],
): McpActor {
  return {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
}

/** A reader that records every target it was asked for. */
function recorder(
  read: (target: {
    id: string
    kind: McpLiveRoomTargetKind
  }) => McpLiveRoomReadResult | Promise<McpLiveRoomReadResult>,
) {
  const calls: Array<{ id: string; kind: string }> = []
  return {
    calls,
    readLiveRoom: async (target: {
      id: string
      kind: McpLiveRoomTargetKind
    }) => {
      calls.push({ id: target.id, kind: target.kind })
      return read(target)
    },
  }
}

function withoutKeys(
  value: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...value }
  for (const key of keys) delete copy[key]
  return copy
}

for (const testCase of CASES) {
  describe(`${testCase.toolId} live-room read (${testCase.kind})`, () => {
    const tool = toolById(testCase.tools, testCase.toolId)
    const inputFor = (id: string) => ({ [testCase.inputKey]: id })

    async function fixture() {
      const seeded = await seed(testCase.scopes)
      const id = await testCase.make(seeded.actor, seeded.db, seeded.teamId)
      const canonical = await runTool(
        tool,
        { actor: seeded.actor, db: seeded.db },
        inputFor(id),
      )
      if (canonical.isError || !canonical.structuredContent) {
        throw new Error(`canonical read failed: ${canonical.content[0]?.text}`)
      }
      return { canonical: canonical.structuredContent, id, seeded }
    }

    test("a live room replaces only the text and its hash, and the reader sees the authorized target", async () => {
      const { canonical, id, seeded } = await fixture()
      const liveHash = await contentHash(LIVE)
      const reader = recorder(() => ({
        content: LIVE,
        contentHash: liveHash,
        status: "ok" as const,
      }))
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          readLiveRoom: reader.readLiveRoom,
        },
        inputFor(id),
      )
      expect(result.isError).toBeUndefined()
      const detail = testCase.detail(result.structuredContent ?? {})
      const storedDetail = testCase.detail(canonical)
      // The response carries the live text, not the column's, and the hash
      // tracks that exact content rather than the stored one.
      expect(detail[testCase.textField]).toBe(LIVE)
      expect(detail[testCase.textField]).not.toBe(
        storedDetail[testCase.textField],
      )
      expect(detail[testCase.hashField]).toBe(liveHash)
      expect(detail[testCase.hashField]).not.toBe(
        storedDetail[testCase.hashField],
      )
      // Everything else — links, relations, counts, versions, url fields —
      // is identical to the canonical reading.
      expect(
        withoutKeys(detail, [testCase.textField, testCase.hashField]),
      ).toEqual(
        withoutKeys(storedDetail, [testCase.textField, testCase.hashField]),
      )
      // The reader gets exactly the record the command authorized, once.
      expect(reader.calls).toEqual([{ id, kind: testCase.kind }])
    })

    test("room-absent keeps the canonical reading untouched", async () => {
      const { canonical, id, seeded } = await fixture()
      const reader = recorder(() => ({ status: "room-absent" as const }))
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          readLiveRoom: reader.readLiveRoom,
        },
        inputFor(id),
      )
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toEqual(canonical)
      expect(reader.calls).toEqual([{ id, kind: testCase.kind }])
    })

    test("no reader configured keeps the canonical reading", async () => {
      const { canonical, id, seeded } = await fixture()
      const result = await runTool(
        tool,
        { actor: seeded.actor, db: seeded.db },
        inputFor(id),
      )
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toEqual(canonical)
    })

    test("a transport failure answers TIMEOUT, never an absence and never a stale success", async () => {
      const { id, seeded } = await fixture()
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          readLiveRoom: recorder(() => ({
            status: "transport-error" as const,
          })).readLiveRoom,
        },
        inputFor(id),
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        code: "TIMEOUT",
        key: "errors.common.timeout",
      })
    })

    test("a refused authorization answers FORBIDDEN, not an absence", async () => {
      const { id, seeded } = await fixture()
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          readLiveRoom: recorder(() => ({ status: "refused" as const }))
            .readLiveRoom,
        },
        inputFor(id),
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        code: "FORBIDDEN",
        key: "errors.workspace.forbidden",
      })
    })

    test("a reader that throws surfaces as an error, not as an absence", async () => {
      const { id, seeded } = await fixture()
      const result = await runTool(
        tool,
        {
          actor: seeded.actor,
          db: seeded.db,
          readLiveRoom: () => {
            throw new Error("hub client exploded")
          },
        },
        inputFor(id),
      )
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({ code: "INTERNAL" })
    })

    test("a foreign target answers NOT_FOUND and never reaches the reader", async () => {
      const local = await seed(testCase.scopes)
      const id = await testCase.make(local.actor, local.db, local.teamId)
      // A second workspace in the same database: the record exists, but not
      // in the caller's workspace, and the command must refuse before the
      // hub is asked for anything.
      const other = asAgent(
        await seedOwner(local.db, {
          email: `other-${testCase.kind}@cinzel.local`,
        }),
        testCase.scopes,
      )
      const reader = recorder(() => ({
        content: LIVE,
        contentHash: "0".repeat(64),
        status: "ok" as const,
      }))
      const foreign = await runTool(
        tool,
        {
          actor: other,
          db: local.db,
          readLiveRoom: reader.readLiveRoom,
        },
        inputFor(id),
      )
      expect(foreign.isError).toBe(true)
      expect(foreign.structuredContent).toEqual({
        code: "NOT_FOUND",
        key: testCase.notFoundKey,
      })
      // And an id that does not exist at all behaves the same.
      const missing = await runTool(
        tool,
        {
          actor: local.actor,
          db: local.db,
          readLiveRoom: reader.readLiveRoom,
        },
        inputFor(`${id}-missing`),
      )
      expect(missing.structuredContent).toEqual({
        code: "NOT_FOUND",
        key: testCase.notFoundKey,
      })
      expect(reader.calls).toEqual([])
    })

    test(`the catalog hides ${testCase.toolId} without ${testCase.toolScope}, so the reader cannot run`, async () => {
      const seeded = await seed(
        testCase.scopes.filter((scope) => scope !== testCase.toolScope),
      )
      const ids = toolsForActor(seeded.actor).map((item) => item.id)
      expect(ids).not.toContain(testCase.toolId)
      // The tool does show up once the scope is granted, so the hiding
      // above is the scope filter and not a fixture mistake.
      const granted = await seed(testCase.scopes)
      expect(toolsForActor(granted.actor).map((item) => item.id)).toContain(
        testCase.toolId,
      )
    })
  })
}

describe("live-room read deadline", () => {
  test("a live read still pending when the deadline aborts answers TIMEOUT", async () => {
    const seeded = await seed(["projects:write", "workspace:read"])
    const project = await createProject(seeded.db, {
      actor: seeded.actor,
      description: STORED,
      name: "Deadline project",
    })
    const controller = new AbortController()
    const pending = runTool(
      toolById(PROJECT_TOOLS, "get_project"),
      {
        actor: seeded.actor,
        db: seeded.db,
        // A hub that never answers: only the deadline ends the call.
        readLiveRoom: () => new Promise(() => undefined),
        signal: controller.signal,
      },
      { projectId: project.id },
    )
    controller.abort()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({
      code: "TIMEOUT",
      key: "errors.common.timeout",
    })
  })
})
