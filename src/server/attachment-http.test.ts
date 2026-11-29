import { createHash } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"

const { getDb, getEnv } = vi.hoisted(() => ({
  getDb: vi.fn(),
  getEnv: vi.fn(),
}))

const blobState = vi.hoisted(() => ({ blob: null as MemoryBlob | null }))
vi.mock("@/server/blob/runtime", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAttachmentBlob: () => blobState.blob,
}))

vi.mock("@tanstack/react-start/server", () => ({
  deleteCookie: () => undefined,
  getCookie: () => undefined,
  getRequest: () => ({ headers: new Headers() }),
  setCookie: () => undefined,
}))
vi.mock("@/server/env", () => ({ getEnv }))
vi.mock("@/server/db-provider", () => ({ getDb }))

import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import { type ApiActor, extractApiKey } from "@/server/api-actor"
import type { ApiScope } from "@/server/api-scopes"
import type { AuthEnv } from "@/server/auth"
import { MemoryBlob } from "@/server/blob/memory"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createIssue } from "@/server/commands/issue"
import type { AppDatabase } from "@/server/commands/types"
import {
  activityEvent,
  attachment,
  attachmentChunk,
  workspaceMembership,
} from "@/server/db/schema"
import { ATTACHMENT_TOOLS } from "@/server/mcp/tools/attachments"
import type { McpActor } from "@/server/mcp/types"
import { runTool } from "@/server/mcp-tools"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  type AttachmentHttpDeps,
  handleAttachmentRequest,
} from "./attachment-http"
import { ATTACHMENT_RESPONSE_MAX } from "./attachment-http-download"
import {
  BEGIN_BODY_MAX_BYTES,
  COMPLETE_BODY_MAX_BYTES,
} from "./attachment-http-input"
import { RateLimitedError, UnauthorizedError } from "./errors"

type Db = AppDatabase

/** Test environment: production posture, one trusted origin. */
const ENV = {
  APP_URL: "https://cinzel.app",
  ENV: "production",
  TRUSTED_ORIGINS: "https://cinzel.app",
}
const TRUSTED_ORIGIN = "https://cinzel.app"
const UNTRUSTED_ORIGIN = "https://evil.example"
const COOKIE = (userId: string) => `cinzel_session=${userId}`

/** One registered API token → live membership of its owner. */
interface KeyRegistration {
  scopes: ApiScope[]
  token: string
  userId: string
  workspaceId: string
}

interface Harness {
  deps: AttachmentHttpDeps
  db: Db
  keys: KeyRegistration[]
  owner: {
    actor: WorkspaceActor
    teamId: string
    userId: string
    workspaceId: string
  }
  close: () => void
}

/**
 * Builds the transport harness: a memory database plus the two credential
 * resolvers the handler receives as deps. Both resolvers rebuild the actor
 * from the LIVE membership on every request, so revoking a membership
 * revokes the key/session too; the credential crypto itself is the real
 * `resolveApiActor`/`session.ts` concern, covered by their own suites.
 */
function makeHarness(
  options: { onQuery?: (query: string) => void } = {},
): Harness {
  const db = createMemoryDb({ onQuery: options.onQuery })
  const keys: KeyRegistration[] = []
  const resolveApiActor = async (
    request: Request,
    _env: AuthEnv,
  ): Promise<ApiActor> => {
    const token = extractApiKey(request.headers)
    const reg =
      token === null ? undefined : keys.find((item) => item.token === token)
    if (reg === undefined) {
      throw new UnauthorizedError("errors.common.unauthorized")
    }
    const live = await db
      .select({ role: workspaceMembership.role })
      .from(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, reg.userId),
          eq(workspaceMembership.workspaceId, reg.workspaceId),
        ),
      )
    if (live.length === 0) {
      throw new UnauthorizedError("errors.common.unauthorized")
    }
    return {
      credentialId: "key_test",
      email: `agent-${reg.userId.slice(0, 8)}@cinzel.local`,
      kind: "ai_agent",
      role: live[0].role as WorkspaceActor["role"],
      scopes: reg.scopes,
      userId: reg.userId,
      workspaceId: reg.workspaceId,
    }
  }
  const requireMember = async (
    request: Request,
  ): Promise<{ actor: WorkspaceActor }> => {
    const userId = request.headers
      .get("cookie")
      ?.match(/cinzel_session=([0-9a-f-]+)/)?.[1]
    if (userId === undefined) {
      throw new UnauthorizedError("errors.common.unauthorized")
    }
    const live = await db
      .select({
        role: workspaceMembership.role,
        workspaceId: workspaceMembership.workspaceId,
      })
      .from(workspaceMembership)
      .where(eq(workspaceMembership.userId, userId))
    if (live.length === 0) {
      throw new UnauthorizedError("errors.common.unauthorized")
    }
    return {
      actor: {
        email: `human-${userId.slice(0, 8)}@cinzel.local`,
        kind: "human",
        role: live[0].role as WorkspaceActor["role"],
        userId,
        workspaceId: live[0].workspaceId,
      },
    }
  }
  const deps: AttachmentHttpDeps = {
    db,
    env: ENV,
    resolveApiActor,
    requireMember,
  }
  return { close: () => {}, db, deps, keys, owner: {} as Harness["owner"] }
}

async function seedWorkspace(h: Harness) {
  const owner = await seedOwner(h.db)
  h.owner = owner
  return owner
}

function humanHeaders(userId: string, extra: Record<string, string> = {}) {
  return {
    ...extra,
    Cookie: COOKIE(userId),
    Origin: TRUSTED_ORIGIN,
  }
}

function apiHeaders(h: Harness, scopes: ApiScope[], token?: string) {
  const tokenValue = token ?? `tok_${h.keys.length}_${"a".repeat(48)}`
  h.keys.push({
    scopes,
    token: tokenValue,
    userId: h.owner.userId,
    workspaceId: h.owner.workspaceId,
  })
  return { "x-api-key": tokenValue }
}

function req(
  path: string,
  init: {
    body?: BodyInit
    headers?: Record<string, string>
    method?: string
    signal?: AbortSignal
  } = {},
) {
  const method = init.method ?? "GET"
  const body =
    method === "GET" || method === "HEAD" ? undefined : (init.body as BodyInit)
  return new Request(`https://cinzel.app${path}`, {
    body,
    headers: init.headers,
    method,
    signal: init.signal,
  })
}

function hashOf(...blocks: Uint8Array[]): string {
  const digest = createHash("sha256")
  for (const block of blocks) digest.update(block)
  return digest.digest("hex")
}

async function uploadViaHttp(
  h: Harness,
  headers: Record<string, string>,
  target: { id: string; type: "issue" },
  blocks: Uint8Array<ArrayBuffer>[],
  filename = "relatorio.pdf",
) {
  const byteSize = blocks.reduce((n, b) => n + b.length, 0)
  const begin = await handleAttachmentRequest(
    req("/attachments", {
      body: JSON.stringify({
        byteSize,
        filename,
        mediaType: "application/pdf",
        sha256: hashOf(...blocks),
        target,
      }),
      headers,
      method: "POST",
    }),
    h.deps,
  )
  expect(begin.status).toBe(201)
  const detail = JSON.parse(await begin.text()) as { id: string }
  for (let index = 0; index < blocks.length; index += 1) {
    const put = await handleAttachmentRequest(
      req(`/attachments/${detail.id}/chunks/${index}`, {
        body: new Blob([blocks[index]]),
        headers: { ...headers, "Content-Type": "application/octet-stream" },
        method: "PUT",
      }),
      h.deps,
    )
    expect(put.status).toBe(200)
    expect(JSON.parse(await put.text())).toEqual({
      attachmentId: detail.id,
      index,
    })
  }
  const complete = await handleAttachmentRequest(
    req(`/attachments/${detail.id}/complete`, {
      body: "{}",
      headers,
      method: "POST",
    }),
    h.deps,
  )
  expect(complete.status).toBe(200)
  return {
    complete: JSON.parse(await complete.text()) as {
      id: string
      status: string
    },
    id: detail.id,
  }
}

function assertNoStore(response: Response, transform = false) {
  const expected = transform
    ? "private, no-store, no-transform"
    : "private, no-store"
  expect(response.headers.get("cache-control")).toBe(expected)
}

describe("private attachment http transport (memory sqlite)", () => {
  let h: Harness

  beforeAll(async () => {
    h = makeHarness()
    getEnv.mockReturnValue(ENV)
    getDb.mockImplementation(() => {
      throw new Error("deps must be injected in transport tests")
    })
    await seedWorkspace(h)
  })
  afterAll(() => {
    h.close()
  })

  describe("origin and auth gates run before any write", () => {
    test("an untrusted Origin is a 403 before any auth or write", async () => {
      // No credential at all: if auth ran first the answer would be 401 —
      // the 403 proves the Origin gate is first.
      const res = await handleAttachmentRequest(
        req("/attachments", {
          headers: { Origin: UNTRUSTED_ORIGIN },
          method: "POST",
          body: "{}",
        }),
        h.deps,
      )
      expect(res.status).toBe(403)
      const body = JSON.parse(await res.text()) as { code: string }
      expect(body.code).toBe("FORBIDDEN")
      assertNoStore(res)
    })

    test("a trusted Origin continues, an absent Origin is allowed", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Origin gate issue",
      })
      const headers = humanHeaders(h.owner.userId, {
        Origin: TRUSTED_ORIGIN,
      })
      const res = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, { headers }),
        h.deps,
      )
      expect(res.status).toBe(200)
      const noOrigin = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, {
          headers: { Cookie: COOKIE(h.owner.userId) },
        }),
        h.deps,
      )
      expect(noOrigin.status).toBe(200)
    })

    test("a credential present means the API path alone: no cookie fallback", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "No fallback issue",
      })
      const headers = apiHeaders(h, ["artifacts:read", "issues:read"])
      // The cookie belongs to the owner; a key with read scope wins the path
      // and the owner's session must not be consulted at all.
      const res = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, {
          headers: { ...headers, Cookie: COOKIE(h.owner.userId) },
        }),
        h.deps,
      )
      expect(res.status).toBe(200)

      // A bad credential is a 401 even with a valid session cookie present.
      const bad = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, {
          headers: {
            Cookie: COOKIE(h.owner.userId),
            "x-api-key": `tok_bad_${"b".repeat(48)}`,
          },
        }),
        h.deps,
      )
      expect(bad.status).toBe(401)
      const body = JSON.parse(await bad.text()) as { code: string; key: string }
      expect(body).toEqual({
        code: "UNAUTHORIZED",
        key: "errors.common.unauthorized",
      })
      assertNoStore(bad)
    })

    test("no credential at all is a 401", async () => {
      const res = await handleAttachmentRequest(
        req(
          "/attachments?targetType=issue&targetId=00000000-0000-4000-8000-000000000000",
        ),
        h.deps,
      )
      expect(res.status).toBe(401)
    })

    test("a rate-limited credential is a 429 with Retry-After, not a 401", async () => {
      // The harness stubs the credential crypto; this proves the transport
      // mapping itself: a denied fixed window leaves the `{ code, key }`
      // body of the 401 and adds the `Retry-After` seconds.
      const original = h.deps.resolveApiActor
      h.deps.resolveApiActor = async () => {
        throw new RateLimitedError(42, "errors.common.rateLimited")
      }
      try {
        const res = await handleAttachmentRequest(
          req(
            "/attachments?targetType=issue&targetId=00000000-0000-4000-8000-000000000000",
            {
              headers: { "x-api-key": `tok_rate_limited_${"d".repeat(48)}` },
            },
          ),
          h.deps,
        )
        expect(res.status).toBe(429)
        const body = JSON.parse(await res.text()) as {
          code: string
          key: string
        }
        expect(body).toEqual({
          code: "RATE_LIMITED",
          key: "errors.common.rateLimited",
        })
        expect(res.headers.get("retry-after")).toBe("42")
        assertNoStore(res)
      } finally {
        h.deps.resolveApiActor = original
      }
    })

    test("a cookie write without an Origin is a 403; with a trusted one it proceeds", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Cookie write issue",
      })
      const blocks = [new Uint8Array([1, 2, 3])]
      const res = await handleAttachmentRequest(
        req("/attachments", {
          body: JSON.stringify({
            byteSize: 3,
            filename: "no-origin.bin",
            mediaType: "application/octet-stream",
            sha256: hashOf(...blocks),
            target: { id: issue.id, type: "issue" },
          }),
          headers: { Cookie: COOKIE(h.owner.userId) },
          method: "POST",
        }),
        h.deps,
      )
      expect(res.status).toBe(403)

      const ok = await uploadViaHttp(
        h,
        humanHeaders(h.owner.userId),
        { id: issue.id, type: "issue" },
        blocks,
        "with-origin.bin",
      )
      expect(ok.complete.status).toBe("ready")
    })

    test("an API key may write without an Origin; a key + untrusted Origin is refused", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "API write issue",
      })
      const headers = apiHeaders(h, ["artifacts:write", "issues:write"])
      const blocks = [new Uint8Array([9, 9])]
      const ok = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        blocks,
        "api.bin",
      )
      expect(ok.complete.status).toBe("ready")

      const refused = await handleAttachmentRequest(
        req("/attachments", {
          body: JSON.stringify({
            byteSize: 2,
            filename: "untrusted-origin.bin",
            mediaType: "application/octet-stream",
            sha256: hashOf(new Uint8Array([9, 9])),
            target: { id: issue.id, type: "issue" },
          }),
          headers: { ...headers, Origin: UNTRUSTED_ORIGIN },
          method: "POST",
        }),
        h.deps,
      )
      expect(refused.status).toBe(403)
    })

    test("a revoked membership revokes the key and the session (live checks)", async () => {
      const owner = await seedOwner(h.db)
      h.keys.push({
        scopes: ["artifacts:read", "issues:read"],
        token: `tok_revoke_${"c".repeat(48)}`,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
      const issue = await createIssue(h.db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Revocation issue",
      })
      const ok = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, {
          headers: { "x-api-key": `tok_revoke_${"c".repeat(48)}` },
        }),
        h.deps,
      )
      expect(ok.status).toBe(200)

      // Remove the membership: the next request rebuilds the actor from the
      // live row and finds none — the same 401 as an unknown credential.
      await h.db
        .delete(workspaceMembership)
        .where(
          and(
            eq(workspaceMembership.userId, owner.userId),
            eq(workspaceMembership.workspaceId, owner.workspaceId),
          ),
        )
      const after = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, {
          headers: { "x-api-key": `tok_revoke_${"c".repeat(48)}` },
        }),
        h.deps,
      )
      expect(after.status).toBe(401)
      const cookieAfter = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, {
          headers: { Cookie: COOKIE(owner.userId) },
        }),
        h.deps,
      )
      expect(cookieAfter.status).toBe(401)
    })
  })

  describe("closed path set and method contract", () => {
    const UUID = "0f9f7f5f-1a2b-4c3d-8e4f-5a6b7c8d9e0f"

    test("unknown paths under the prefix are 404, never guessed", async () => {
      const paths = [
        `/attachments/not-a-uuid`,
        `/attachments/${UUID}/bogus`,
        `/attachments/${UUID}/metadata/`,
        `/attachments//${UUID}`,
        `/attachments/${UUID}/chunks/01`,
        `/attachments/${UUID}/chunks/-1`,
        `/attachments/${UUID}/chunks/99999999999999999999`,
        `/attachments/${UUID}/chunks/0/extras`,
        "/attachments/attachments",
      ]
      for (const path of paths) {
        const res = await handleAttachmentRequest(
          req(path, { headers: humanHeaders(h.owner.userId) }),
          h.deps,
        )
        expect(res.status, path).toBe(404)
        const body = JSON.parse(await res.text()) as { code: string }
        expect(body.code, path).toBe("NOT_FOUND")
      }
    })

    test("a known path with a foreign method is a 405 with the exact Allow", async () => {
      const cases: Array<[string, string, string[]]> = [
        ["/attachments", "DELETE", ["GET", "POST"]],
        ["/attachments", "PUT", ["GET", "POST"]],
        [`/attachments/${UUID}/metadata`, "POST", ["GET"]],
        [`/attachments/${UUID}/chunks/0`, "GET", ["PUT"]],
        [`/attachments/${UUID}/chunks/0`, "DELETE", ["PUT"]],
        [`/attachments/${UUID}/complete`, "GET", ["POST"]],
        [`/attachments/${UUID}/content`, "POST", ["GET", "HEAD"]],
        [`/attachments/${UUID}`, "GET", ["DELETE"]],
      ]
      for (const [path, method, allow] of cases) {
        const res = await handleAttachmentRequest(
          req(path, { headers: humanHeaders(h.owner.userId), method }),
          h.deps,
        )
        expect(res.status, `${method} ${path}`).toBe(405)
        expect(res.headers.get("allow"), `${method} ${path}`).toBe(
          allow.join(", "),
        )
        const body = JSON.parse(await res.text()) as { code: string }
        expect(body.code, `${method} ${path}`).toBe("METHOD_NOT_ALLOWED")
      }
    })

    test("the list query is strict: unknown, duplicated and out-of-bounds params are 400", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Query bounds issue",
      })
      const base = `/attachments?targetType=issue&targetId=${issue.id}`
      const bad = [
        `${base}&bogus=1`,
        `${base}&limit=0`,
        `${base}&limit=101`,
        `${base}&limit=-1`,
        `${base}&limit=1.5`,
        `${base}&targetType=milestone`,
        `${base}&targetType=`,
        `${base}&targetId=not-a-uuid`,
        `${base.replace(`targetId=${issue.id}`, "targetId=")}`,
        `${base}&cursor=&targetId=${issue.id}`,
        `${base}&idempotencyKey=${"x".repeat(201)}`,
        `/attachments?targetType=issue&targetId=${issue.id}&targetId=${issue.id}`,
        `/attachments?targetType=issue&targetType=issue&targetId=${issue.id}`,
      ]
      for (const path of bad) {
        const res = await handleAttachmentRequest(
          req(path, { headers: humanHeaders(h.owner.userId) }),
          h.deps,
        )
        expect(res.status, path).toBe(400)
        const body = JSON.parse(await res.text()) as {
          code: string
          key: string
        }
        expect(body, path).toEqual({
          code: "VALIDATION",
          key: "errors.common.unknown",
        })
      }
      // A cursor is opaque here: the parser passes it through and the
      // domain command validates its encoding (covered by the pagination
      // test below).
      const ok = await handleAttachmentRequest(
        req(`${base}&limit=100&idempotencyKey=ok`, {
          headers: humanHeaders(h.owner.userId),
        }),
        h.deps,
      )
      expect(ok.status).toBe(200)
    })

    test("the list paginates with the cursor the previous page returned", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Pagination issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const first = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array([1])],
        "page-1.bin",
      )
      const second = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array([2])],
        "page-2.bin",
      )
      const page1 = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}&limit=1`, {
          headers,
        }),
        h.deps,
      )
      const one = JSON.parse(await page1.text()) as {
        items: Array<{ id: string }>
        nextCursor: string
      }
      expect(one.items).toHaveLength(1)
      expect(one.nextCursor).toBeTruthy()
      const page2 = await handleAttachmentRequest(
        req(
          `/attachments?targetType=issue&targetId=${issue.id}&limit=1&cursor=${encodeURIComponent(one.nextCursor)}`,
          { headers },
        ),
        h.deps,
      )
      const two = JSON.parse(await page2.text()) as {
        items: Array<{ id: string }>
        nextCursor: string | null
      }
      expect(two.items.map((item) => item.id)).toEqual(
        [first.id, second.id].filter((item) => item !== one.items[0].id),
      )
      expect(two.nextCursor).toBeNull()
    })
  })

  describe("human and API lifecycle over the closed contract", () => {
    test("the human owner uploads, reads back and cancels over http", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Human lifecycle issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const { id, complete } = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [
          new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x77),
          new Uint8Array([5, 5, 5]),
        ],
      )
      expect(complete.status).toBe("ready")

      const meta = await handleAttachmentRequest(
        req(`/attachments/${id}/metadata`, { headers }),
        h.deps,
      )
      expect(meta.status).toBe(200)
      const detail = JSON.parse(await meta.text()) as {
        filename: string
        status: string
        targetId: string
      }
      expect(detail.status).toBe("ready")
      expect(detail.targetId).toBe(issue.id)
      assertNoStore(meta)

      const list = await handleAttachmentRequest(
        req(`/attachments?targetType=issue&targetId=${issue.id}`, { headers }),
        h.deps,
      )
      expect(list.status).toBe(200)
      const page = JSON.parse(await list.text()) as {
        canUpload: boolean
        items: Array<{ id: string }>
      }
      expect(page.canUpload).toBe(true)
      expect(page.items.map((item) => item.id)).toContain(id)
    })

    test("the API actor mirrors the same flow with the same scopes", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "API lifecycle issue",
      })
      const headers = apiHeaders(h, [
        "artifacts:write",
        "issues:write",
        "artifacts:read",
        "issues:read",
      ])
      const { id, complete } = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array([8, 8, 8, 8])],
        "api-flow.bin",
      )
      expect(complete.status).toBe("ready")

      const read = await handleAttachmentRequest(
        req(`/attachments/${id}/content`, { headers }),
        h.deps,
      )
      expect(read.status).toBe(200)
      const bytes = new Uint8Array(await read.arrayBuffer())
      expect(Array.from(bytes)).toEqual([8, 8, 8, 8])
    })

    test.each([
      ["configured APP_URL", "https://uploads.example///", true],
      ["absent APP_URL", undefined, false],
      ["slash-only APP_URL", "///", false],
    ] satisfies ReadonlyArray<readonly [string, string | undefined, boolean]>)(
      "POST begin %s projects chunkUrlTemplate from APP_URL",
      async (label, appUrl, hasTemplate) => {
        const issue = await createIssue(h.db, {
          actor: h.owner.actor,
          teamId: h.owner.teamId,
          title: `Chunk URL template ${label}`,
        })
        const headers = apiHeaders(h, ["artifacts:write", "issues:write"])
        const block = new Uint8Array([4, 5, 6])
        const input = {
          byteSize: block.length,
          filename: "template.bin",
          idempotencyKey: `chunk-url-${label}`,
          mediaType: "application/octet-stream",
          sha256: hashOf(block),
          target: { id: issue.id, type: "issue" },
        }
        const originalEnv = h.deps.env
        h.deps.env = { ...originalEnv, APP_URL: appUrl }
        try {
          const begin = await handleAttachmentRequest(
            req("/attachments", {
              body: JSON.stringify(input),
              headers: {
                ...headers,
                Host: "attacker.example",
                "X-Forwarded-Host": "attacker-forwarded.example",
              },
              method: "POST",
            }),
            h.deps,
          )
          expect(begin.status).toBe(201)
          const detail = JSON.parse(await begin.text()) as {
            chunkUrlTemplate?: string
            id: string
          }
          if (hasTemplate) {
            expect(detail.chunkUrlTemplate).toBe(
              `https://uploads.example/attachments/${encodeURIComponent(detail.id)}/chunks/{index}`,
            )

            const retry = await handleAttachmentRequest(
              req("/attachments", {
                body: JSON.stringify(input),
                headers: {
                  ...headers,
                  Host: "retry-attacker.example",
                  "X-Forwarded-Host": "retry-forwarded.example",
                },
                method: "POST",
              }),
              h.deps,
            )
            expect(retry.status).toBe(201)
            const retried = JSON.parse(await retry.text()) as {
              chunkUrlTemplate?: string
              id: string
            }
            expect(retried.id).toBe(detail.id)
            expect(retried.chunkUrlTemplate).toBe(detail.chunkUrlTemplate)
          } else {
            expect("chunkUrlTemplate" in detail).toBe(false)
          }
        } finally {
          h.deps.env = originalEnv
        }
      },
    )

    test("an MCP begin can upload more than 1 MiB through the returned HTTP template", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "MCP raw HTTP upload",
      })
      const mcpActor: McpActor = {
        ...h.owner.actor,
        credentialId: "key_http_upload_test",
        kind: "ai_agent",
        scopes: ["artifacts:write", "issues:write"],
      }
      const beginTool = ATTACHMENT_TOOLS.find(
        (candidate) => candidate.id === "begin_attachment",
      )
      const completeTool = ATTACHMENT_TOOLS.find(
        (candidate) => candidate.id === "complete_attachment",
      )
      if (!beginTool || !completeTool) {
        throw new Error("attachment MCP tools are missing")
      }
      const blocks = Array.from({ length: 6 }, (_, index) =>
        new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(index + 1),
      )
      const input = {
        byteSize: blocks.reduce((total, block) => total + block.length, 0),
        filename: "mcp-raw-http.bin",
        idempotencyKey: "mcp-raw-http-upload",
        mediaType: "application/octet-stream",
        sha256: hashOf(...blocks),
        target: { id: issue.id, type: "issue" },
      }
      const completeInput: { attachmentId: string } = {
        attachmentId: "unresolved",
      }
      const originalEnv = h.deps.env
      h.deps.env = { ...originalEnv, APP_URL: "https://cinzel.app///" }
      try {
        const beginResult = await runTool(
          beginTool,
          { actor: mcpActor, appUrl: "https://cinzel.app///", db: h.db },
          input,
        )
        expect(beginResult.isError).toBeFalsy()
        expect(Object.keys(input).sort()).toEqual([
          "byteSize",
          "filename",
          "idempotencyKey",
          "mediaType",
          "sha256",
          "target",
        ])
        expect("dataBase64" in input).toBe(false)
        const detail: {
          chunkCount: number
          chunkUrlTemplate: string
          id: string
          status: string
        } = JSON.parse(beginResult.content[0]?.text ?? "{}")
        expect(detail.status).toBe("uploading")
        expect(detail.chunkCount).toBe(blocks.length)
        expect(detail.chunkUrlTemplate).toMatch(
          /^https:\/\/cinzel\.app\/attachments\/[^/]+\/chunks\/\{index\}$/,
        )

        const headers = apiHeaders(h, ["artifacts:write", "issues:write"])
        for (const [index, block] of blocks.entries()) {
          const chunkUrl = detail.chunkUrlTemplate.replace(
            "{index}",
            String(index),
          )
          const put = await handleAttachmentRequest(
            new Request(chunkUrl, {
              body: new Blob([block]),
              headers: {
                ...headers,
                "Content-Type": "application/octet-stream",
              },
              method: "PUT",
            }),
            h.deps,
          )
          expect(put.status, `chunk ${index}`).toBe(200)
          expect(JSON.parse(await put.text())).toEqual({
            attachmentId: detail.id,
            index,
          })
        }

        completeInput.attachmentId = detail.id
        expect(completeInput).toEqual({ attachmentId: detail.id })
        const completeResult = await runTool(
          completeTool,
          { actor: mcpActor, db: h.db },
          completeInput,
        )
        expect(completeResult.isError).toBeFalsy()
        const ready: { sha256: string; status: string } = JSON.parse(
          completeResult.content[0]?.text ?? "{}",
        )
        expect(ready.status).toBe("ready")
        expect(ready.sha256).toBe(input.sha256)
      } finally {
        h.deps.env = originalEnv
      }
    })

    test("metadata of a foreign-workspace id is the same 404 as a missing one", async () => {
      const other = await seedOwner(h.db)
      const otherHeaders = humanHeaders(other.userId)
      const res = await handleAttachmentRequest(
        req("/attachments/123e4567-e89b-42d3-a456-426614174000/metadata", {
          headers: otherHeaders,
        }),
        h.deps,
      )
      expect(res.status).toBe(404)
      const text = await res.text()
      const body = JSON.parse(text) as { code: string; key: string }
      expect(body).toEqual({ code: "NOT_FOUND", key: "errors.common.notFound" })
      // No workspace-scoped detail, no filename: the payload never appears.
      expect(text).not.toContain(other.actor.email)
    })

    test("DELETE cancels a pending upload (204) and refuses a ready one (409)", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Cancel issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const pending = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array([1, 2, 2])],
        "will-be-cancelled.bin",
      )
      // Rebuild a pending upload: the helper completes, so begin a fresh one.
      const block0 = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x22)
      const begin = await handleAttachmentRequest(
        req("/attachments", {
          body: JSON.stringify({
            byteSize: ATTACHMENT_CHUNK_BYTES + 1,
            filename: "pending.bin",
            mediaType: "application/octet-stream",
            sha256: hashOf(block0, new Uint8Array([3])),
            target: { id: issue.id, type: "issue" },
          }),
          headers,
          method: "POST",
        }),
        h.deps,
      )
      const pendingId = (JSON.parse(await begin.text()) as { id: string }).id

      const cancelled = await handleAttachmentRequest(
        req(`/attachments/${pendingId}`, { headers, method: "DELETE" }),
        h.deps,
      )
      expect(cancelled.status).toBe(204)
      expect(await cancelled.text()).toBe("")
      assertNoStore(cancelled)

      const readyRefused = await handleAttachmentRequest(
        req(`/attachments/${pending.id}`, { headers, method: "DELETE" }),
        h.deps,
      )
      expect(readyRefused.status).toBe(409)
      const body = JSON.parse(await readyRefused.text()) as { code: string }
      expect(body.code).toBe("CONFLICT")
    })
  })

  describe("body bounds and aborts: zero delta before any write", () => {
    test("a begin body over 16 KiB or malformed is a 400 with nothing written", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Body bounds issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const oversized = JSON.stringify({
        byteSize: 1,
        filename: "a".repeat(BEGIN_BODY_MAX_BYTES),
        mediaType: "application/octet-stream",
        sha256: hashOf(new Uint8Array([1])),
        target: { id: issue.id, type: "issue" },
      })
      expect(new TextEncoder().encode(oversized).length).toBeGreaterThan(
        BEGIN_BODY_MAX_BYTES,
      )
      const res = await handleAttachmentRequest(
        req("/attachments", { body: oversized, headers, method: "POST" }),
        h.deps,
      )
      expect(res.status).toBe(400)
      const notJson = await handleAttachmentRequest(
        req("/attachments", {
          body: "this is not json",
          headers,
          method: "POST",
        }),
        h.deps,
      )
      expect(notJson.status).toBe(400)
      const empty = await handleAttachmentRequest(
        req("/attachments", { headers, method: "POST" }),
        h.deps,
      )
      expect(empty.status).toBe(400)
    })

    test("a chunk body over 192 KiB, an empty one, and a non-octet-stream one are 400 with zero delta", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Chunk bounds issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const { id } = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x41)],
      )
      const oversized = new Blob([new Uint8Array(ATTACHMENT_CHUNK_BYTES + 1)])
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/chunks/0`, {
          body: oversized,
          headers: { ...headers, "Content-Type": "application/octet-stream" },
          method: "PUT",
        }),
        h.deps,
      )
      expect(res.status).toBe(400)
      const emptyBody = await handleAttachmentRequest(
        req(`/attachments/${id}/chunks/0`, {
          headers: { ...headers, "Content-Type": "application/octet-stream" },
          method: "PUT",
        }),
        h.deps,
      )
      expect(emptyBody.status).toBe(400)
      const wrongType = await handleAttachmentRequest(
        req(`/attachments/${id}/chunks/0`, {
          body: new Blob([new Uint8Array([1])]),
          headers: { ...headers, "Content-Type": "application/json" },
          method: "PUT",
        }),
        h.deps,
      )
      expect(wrongType.status).toBe(400)
    })

    test("an aborted request stops with zero delta and never echoes the payload", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Abort issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const { id } = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x66)],
      )
      const marker = `abort-marker-${"z".repeat(64)}`
      const controller = new AbortController()
      controller.abort()
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/chunks/0`, {
          body: marker,
          headers: { ...headers, "Content-Type": "application/octet-stream" },
          method: "PUT",
          signal: controller.signal,
        }),
        h.deps,
      )
      // The client already left; the mapped refusal carries no payload.
      const text = await res.text()
      expect(text).not.toContain(marker)
      expect(JSON.parse(text).code).toBe("INTERNAL")
    })

    test.each(["begin", "chunk", "complete"] as const)(
      "%s aborted while waiting for EOF leaves the database unchanged",
      async (operation) => {
        const issue = await createIssue(h.db, {
          actor: h.owner.actor,
          teamId: h.owner.teamId,
          title: `Abort EOF ${operation}`,
        })
        const headers = humanHeaders(h.owner.userId)
        const bytes = new Uint8Array([3, 7, 11])
        const metadata = {
          byteSize: bytes.length,
          filename: `abort-eof-${operation}.bin`,
          mediaType: "application/octet-stream",
          sha256: hashOf(bytes),
          target: { id: issue.id, type: "issue" },
        }
        let id = ""
        if (operation !== "begin") {
          const response = await handleAttachmentRequest(
            req("/attachments", {
              body: JSON.stringify(metadata),
              headers,
              method: "POST",
            }),
            h.deps,
          )
          expect(response.status).toBe(201)
          id = ((await response.json()) as { id: string }).id
          if (operation === "complete") {
            const uploaded = await handleAttachmentRequest(
              req(`/attachments/${id}/chunks/0`, {
                body: bytes,
                headers: {
                  ...headers,
                  "Content-Type": "application/octet-stream",
                },
                method: "PUT",
              }),
              h.deps,
            )
            expect(uploaded.status).toBe(200)
          }
        }
        const state = () =>
          Promise.all([
            h.db
              .select({ id: attachment.id, status: attachment.status })
              .from(attachment),
            h.db
              .select({
                attachmentId: attachmentChunk.attachmentId,
                index: attachmentChunk.index,
              })
              .from(attachmentChunk),
            h.db.select({ id: activityEvent.id }).from(activityEvent),
          ])
        const before = await state()
        const controller = new AbortController()
        let streamController!: ReadableStreamDefaultController<Uint8Array>
        let awaitingEof!: () => void
        let cancelled = false
        const eof = new Promise<void>((resolve) => {
          awaitingEof = resolve
        })
        const payload =
          operation === "chunk"
            ? bytes
            : new TextEncoder().encode(
                operation === "begin" ? JSON.stringify(metadata) : "{}",
              )
        // No prefetch: pull means the consumer is waiting after its payload.
        const stream = new ReadableStream<Uint8Array>(
          {
            start(value) {
              streamController = value
              value.enqueue(payload)
            },
            pull() {
              awaitingEof()
              return new Promise<void>(() => undefined)
            },
            cancel() {
              cancelled = true
            },
          },
          { highWaterMark: 0 },
        )
        const path =
          operation === "begin"
            ? "/attachments"
            : operation === "chunk"
              ? `/attachments/${id}/chunks/0`
              : `/attachments/${id}/complete`
        const init: RequestInit & { duplex: "half" } = {
          body: stream,
          duplex: "half",
          signal: controller.signal,
          headers: {
            ...headers,
            "Content-Type":
              operation === "chunk"
                ? "application/octet-stream"
                : "application/json",
          },
          method: operation === "chunk" ? "PUT" : "POST",
        }
        const response = handleAttachmentRequest(
          new Request(`https://cinzel.app${path}`, init),
          h.deps,
        )
        await eof
        controller.abort()
        await Promise.resolve()
        if (!cancelled) streamController.close()
        expect((await response).status).toBe(500)
        expect(await state()).toEqual(before)
        expect(cancelled).toBe(true)
      },
    )

    test("an abort during authentication cannot finalize a bodyless request", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Abort auth",
      })
      const bytes = new Uint8Array([5])
      const headers = humanHeaders(h.owner.userId)
      const begun = await handleAttachmentRequest(
        req("/attachments", {
          body: JSON.stringify({
            byteSize: 1,
            filename: "auth-abort.bin",
            mediaType: "application/octet-stream",
            sha256: hashOf(bytes),
            target: { id: issue.id, type: "issue" },
          }),
          headers,
          method: "POST",
        }),
        h.deps,
      )
      expect(begun.status).toBe(201)
      const { id } = (await begun.json()) as { id: string }
      const chunk = await handleAttachmentRequest(
        req(`/attachments/${id}/chunks/0`, {
          body: bytes,
          headers: { ...headers, "Content-Type": "application/octet-stream" },
          method: "PUT",
        }),
        h.deps,
      )
      expect(chunk.status).toBe(200)
      const eventsBefore = await h.db
        .select({ id: activityEvent.id })
        .from(activityEvent)
      const controller = new AbortController()
      const response = await handleAttachmentRequest(
        req(`/attachments/${id}/complete`, {
          headers,
          method: "POST",
          signal: controller.signal,
        }),
        {
          ...h.deps,
          requireMember: async (request) => {
            const result = await h.deps.requireMember(request)
            controller.abort()
            return result
          },
        },
      )
      expect(response.status).toBe(500)
      const rows = await h.db
        .select({ status: attachment.status })
        .from(attachment)
        .where(eq(attachment.id, id))
      expect(rows).toEqual([{ status: "uploading" }])
      const eventsAfter = await h.db
        .select({ id: activityEvent.id })
        .from(activityEvent)
      expect(eventsAfter).toEqual(eventsBefore)
    })

    test("a complete body that is not the empty object is a 400", async () => {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Complete bounds issue",
      })
      const headers = humanHeaders(h.owner.userId)
      const { id } = await uploadViaHttp(
        h,
        headers,
        { id: issue.id, type: "issue" },
        [new Uint8Array([4])],
      )
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/complete`, {
          body: JSON.stringify({ extra: true }),
          headers,
          method: "POST",
        }),
        h.deps,
      )
      expect(res.status).toBe(400)
      const oversized = await handleAttachmentRequest(
        req(`/attachments/${id}/complete`, {
          body: `"${"x".repeat(COMPLETE_BODY_MAX_BYTES)}"`,
          headers,
          method: "POST",
        }),
        h.deps,
      )
      expect(oversized.status).toBe(400)
    })
  })

  describe("download, Range and representation headers", () => {
    async function readyFile(
      blocks: Uint8Array<ArrayBuffer>[],
      filename = "download.pdf",
    ) {
      const issue = await createIssue(h.db, {
        actor: h.owner.actor,
        teamId: h.owner.teamId,
        title: "Download issue",
      })
      const { id, complete } = await uploadViaHttp(
        h,
        humanHeaders(h.owner.userId),
        { id: issue.id, type: "issue" },
        blocks,
        filename,
      )
      expect(complete.status).toBe("ready")
      return { blocks, id, issueId: issue.id }
    }

    test("a whole file up to 1 MiB is a 200 with the exact bytes and safe headers", async () => {
      const block0 = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x99)
      const block1 = new Uint8Array([1, 2, 3])
      const { id } = await readyFile([block0, block1])
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/content`, {
          headers: humanHeaders(h.owner.userId),
        }),
        h.deps,
      )
      expect(res.status).toBe(200)
      const bytes = new Uint8Array(await res.arrayBuffer())
      expect(bytes.length).toBe(ATTACHMENT_CHUNK_BYTES + 3)
      expect(bytes[0]).toBe(0x99)
      expect(bytes[ATTACHMENT_CHUNK_BYTES]).toBe(1)
      expect(bytes[ATTACHMENT_CHUNK_BYTES + 2]).toBe(3)
      assertNoStore(res, true)
      expect(res.headers.get("content-type")).toBe("application/octet-stream")
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
      expect(res.headers.get("accept-ranges")).toBe("bytes")
      expect(res.headers.get("content-length")).toBe(
        String(ATTACHMENT_CHUNK_BYTES + 3),
      )
      expect(res.headers.get("content-disposition")).toBe(
        "attachment; filename=\"download.pdf\"; filename*=UTF-8''download.pdf",
      )
      // No CORS headers on any response.
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
    })

    test("a single closed Range inside the cap is a 206 with the exact slice", async () => {
      const total = ATTACHMENT_CHUNK_BYTES + 3
      const { id } = await readyFile([
        new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x33),
        new Uint8Array([7, 8, 9]),
      ])
      const start = total - 10
      const end = total - 2
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/content`, {
          headers: {
            ...humanHeaders(h.owner.userId),
            Range: `bytes=${start}-${end}`,
          },
        }),
        h.deps,
      )
      expect(res.status).toBe(206)
      const bytes = new Uint8Array(await res.arrayBuffer())
      expect(bytes.length).toBe(end - start + 1)
      expect(res.headers.get("content-range")).toBe(
        `bytes ${start}-${end}/${total}`,
      )
      expect(res.headers.get("content-length")).toBe(String(end - start + 1))
      // The range-specific length overrides the full-file representation.
      assertNoStore(res, true)
    })

    test("a Range crossing a chunk boundary yields no extra byte", async () => {
      const boundary = ATTACHMENT_CHUNK_BYTES
      const start = boundary - 5
      const end = boundary + 4
      const { id } = await readyFile([
        new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xaa),
        new Uint8Array([1, 2, 3, 4, 5, 6]),
      ])
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/content`, {
          headers: {
            ...humanHeaders(h.owner.userId),
            Range: `bytes=${start}-${end}`,
          },
        }),
        h.deps,
      )
      expect(res.status).toBe(206)
      const bytes = new Uint8Array(await res.arrayBuffer())
      expect(bytes.length).toBe(10)
      expect(bytes[0]).toBe(0xaa)
      expect(bytes[4]).toBe(0xaa)
      expect(bytes[5]).toBe(1)
      expect(bytes[6]).toBe(2)
      expect(bytes[9]).toBe(5)
    })

    test("open, suffix, multiple, out-of-bounds and over-cap Ranges are 416", async () => {
      const total = ATTACHMENT_CHUNK_BYTES + 3
      const { id } = await readyFile([
        new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xbb),
        new Uint8Array([1, 2, 3]),
      ])
      const bad = [
        `bytes=${total - 5}-`,
        "bytes=5-",
        "bytes=-5",
        "bytes=0-2,3-4",
        "bytes=*",
        "bytes=100-200, 300-400",
        `bytes=${total}-`,
        `bytes=${total - 3}-${total}`,
        `bytes=${total + 1}-${total + 5}`,
        `bytes=0-${ATTACHMENT_RESPONSE_MAX}`,
        "items=0-5",
      ]
      for (const range of bad) {
        const res = await handleAttachmentRequest(
          req(`/attachments/${id}/content`, {
            headers: {
              ...humanHeaders(h.owner.userId),
              Range: range,
            },
          }),
          h.deps,
        )
        expect(res.status, range).toBe(416)
        expect(res.headers.get("content-range"), range).toBe(`bytes */${total}`)
        const body = await res.text()
        expect(body.length, range).toBeLessThan(512)
        assertNoStore(res, true)
      }
    })

    test("HEAD answers 200 with the full representation and never reads a chunk", async () => {
      const queries: string[] = []
      const tracked = makeHarness({ onQuery: (query) => queries.push(query) })
      const owner = await seedOwner(tracked.db)
      const issue = await createIssue(tracked.db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "HEAD issue",
      })
      const block0 = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xcc)
      const block1 = new Uint8Array([9, 9, 9])
      const { id: headId } = await uploadViaHttp(
        tracked,
        humanHeaders(owner.userId),
        { id: issue.id, type: "issue" },
        [block0, block1],
      )
      queries.length = 0
      const res = await handleAttachmentRequest(
        req(`/attachments/${headId}/content`, {
          headers: { ...humanHeaders(owner.userId), Range: "bytes=0-1" },
          method: "HEAD",
        }),
        tracked.deps,
      )
      expect(res.status).toBe(200)
      expect(await res.text()).toBe("")
      expect(res.headers.get("content-length")).toBe(
        String(ATTACHMENT_CHUNK_BYTES + 3),
      )
      assertNoStore(res, true)
      // The representation headers, including a Range the GET would honour.
      expect(res.headers.get("accept-ranges")).toBe("bytes")
      expect(res.headers.get("content-type")).toBe("application/octet-stream")
      // HEAD must not read a single chunk BLOB.
      expect(
        queries.some((query) =>
          query.toLowerCase().includes("attachment_chunk"),
        ),
      ).toBe(false)
      tracked.close()
    })

    test("a hostile filename cannot inject a header or break the disposition", async () => {
      const filename = 'relatório "A" B.bin'
      const { id } = await readyFile([new Uint8Array([1, 1])], filename)
      const res = await handleAttachmentRequest(
        req(`/attachments/${id}/content`, {
          headers: humanHeaders(h.owner.userId),
        }),
        h.deps,
      )
      expect(res.status).toBe(200)
      const disposition = res.headers.get("content-disposition")
      expect(disposition).toBe(
        'attachment; filename="relat_rio_\\"A\\"_B.bin"; ' +
          "filename*=UTF-8''relat%C3%B3rio%20%22A%22%20B.bin",
      )
      // One header line: no CR/LF survived into the value.
      expect(disposition).not.toMatch(/[\r\n]/)
    })
  })
})

/**
 * The 64 MiB frontier: one shared upload proves that a file this large never
 * occupies a response — the no-Range GET is a 416, two concurrent downloads
 * both answer small 416 bodies, HEAD is a 200 without a single chunk read,
 * and a 1 MiB Range delivers the exact digest of its slice.
 */
describe("64 MiB file over the private http transport", () => {
  const TOTAL = 64 * 1024 * 1024
  const pattern = (offset: number) => offset % 251

  async function patternBlock(
    firstOffset: number,
    size: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const block = new Uint8Array(size)
    for (let i = 0; i < size; i += 1) block[i] = pattern(firstOffset + i)
    return block
  }

  function rangeDigest(start: number, end: number): string {
    const digest = createHash("sha256")
    let offset = start
    while (offset <= end) {
      const size = Math.min(1024 * 1024, end - offset + 1)
      const slice = new Uint8Array(size)
      for (let i = 0; i < size; i += 1) slice[i] = pattern(offset + i)
      digest.update(slice)
      offset += size
    }
    return digest.digest("hex")
  }

  let h: Harness
  let id: string
  let issueId: string
  const queries: string[] = []

  beforeAll(async () => {
    h = makeHarness({ onQuery: (query) => queries.push(query) })
    getEnv.mockReturnValue(ENV)
    getDb.mockImplementation(() => {
      throw new Error("deps must be injected in transport tests")
    })
    const owner = await seedOwner(h.db)
    h.owner = owner
    const issue = await createIssue(h.db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "64 MiB issue",
    })
    issueId = issue.id
    const blocks: Uint8Array<ArrayBuffer>[] = []
    let offset = 0
    for (let index = 0; index < 342; index += 1) {
      const size = index === 341 ? TOTAL - offset : ATTACHMENT_CHUNK_BYTES
      blocks.push(await patternBlock(offset, size))
      offset += size
    }
    const sha = hashOf(...blocks)
    const begin = await handleAttachmentRequest(
      req("/attachments", {
        body: JSON.stringify({
          byteSize: TOTAL,
          filename: "big-64mib.bin",
          mediaType: "application/octet-stream",
          sha256: sha,
          target: { id: issueId, type: "issue" },
        }),
        headers: humanHeaders(owner.userId),
        method: "POST",
      }),
      h.deps,
    )
    expect(begin.status).toBe(201)
    id = (JSON.parse(await begin.text()) as { id: string }).id
    for (let index = 0; index < blocks.length; index += 1) {
      const put = await handleAttachmentRequest(
        req(`/attachments/${id}/chunks/${index}`, {
          body: new Blob([blocks[index]]),
          headers: {
            ...humanHeaders(owner.userId),
            "Content-Type": "application/octet-stream",
          },
          method: "PUT",
        }),
        h.deps,
      )
      expect(put.status, `chunk ${index}`).toBe(200)
    }
    const complete = await handleAttachmentRequest(
      req(`/attachments/${id}/complete`, {
        body: "{}",
        headers: humanHeaders(owner.userId),
        method: "POST",
      }),
      h.deps,
    )
    expect(complete.status).toBe(200)
    const detail = JSON.parse(await complete.text()) as { status: string }
    expect(detail.status).toBe("ready")
  }, 600_000)

  test("a no-Range GET of the 64 MiB file is a small 416, and two concurrent downloads both stay small", async () => {
    const headers = humanHeaders(h.owner.userId)
    const [first, second] = await Promise.all([
      handleAttachmentRequest(
        req(`/attachments/${id}/content`, { headers }),
        h.deps,
      ),
      handleAttachmentRequest(
        req(`/attachments/${id}/content`, { headers }),
        h.deps,
      ),
    ])
    for (const res of [first, second]) {
      expect(res.status).toBe(416)
      expect(res.headers.get("content-range")).toBe(`bytes */${TOTAL}`)
      const body = await res.text()
      expect(body.length).toBeLessThan(512)
      assertNoStore(res, true)
    }

    // A Range whose span alone exceeds the cap is refused the same way.
    const overSpan = await handleAttachmentRequest(
      req(`/attachments/${id}/content`, {
        headers: {
          ...humanHeaders(h.owner.userId),
          Range: `bytes=0-${ATTACHMENT_RESPONSE_MAX}`,
        },
      }),
      h.deps,
    )
    expect(overSpan.status).toBe(416)
    expect(overSpan.headers.get("content-range")).toBe(`bytes */${TOTAL}`)
  })

  test("HEAD of the 64 MiB file is a 200 with the full length and reads no chunk", async () => {
    queries.length = 0
    const res = await handleAttachmentRequest(
      req(`/attachments/${id}/content`, {
        headers: { ...humanHeaders(h.owner.userId), Range: "bytes=0-1" },
        method: "HEAD",
      }),
      h.deps,
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe("")
    expect(res.headers.get("content-length")).toBe(String(TOTAL))
    // A Range on HEAD is ignored: the full representation is advertised.
    expect(res.headers.get("content-range")).toBeNull()
    expect(
      queries.some((query) => query.toLowerCase().includes("attachment_chunk")),
    ).toBe(false)
  })

  test("a 1 MiB Range of the 64 MiB file delivers the expected digest", async () => {
    const start = 10_000_000
    const end = start + ATTACHMENT_RESPONSE_MAX - 1
    const res = await handleAttachmentRequest(
      req(`/attachments/${id}/content`, {
        headers: {
          ...humanHeaders(h.owner.userId),
          Range: `bytes=${start}-${end}`,
        },
      }),
      h.deps,
    )
    expect(res.status).toBe(206)
    expect(res.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    )
    expect(res.headers.get("content-length")).toBe(
      String(ATTACHMENT_RESPONSE_MAX),
    )
    const digest = createHash("sha256")
    const bytes = new Uint8Array(await res.arrayBuffer())
    digest.update(bytes)
    expect(digest.digest("hex")).toBe(rangeDigest(start, end))
  })
})

test("blob mantém upload e Range HTTP, e objeto ausente retorna INTERNAL fixo", async () => {
  const h = makeHarness()
  await seedWorkspace(h)
  blobState.blob = new MemoryBlob()
  try {
    const issue = await createIssue(h.db, {
      actor: h.owner.actor,
      teamId: h.owner.teamId,
      title: "HTTP blob",
    })
    const headers = humanHeaders(h.owner.userId)
    const data = new Uint8Array([1, 2, 3, 4])
    const result = await uploadViaHttp(
      h,
      headers,
      { id: issue.id, type: "issue" },
      [data],
    )
    const response = await handleAttachmentRequest(
      req(`/attachments/${result.id}/content`, {
        headers: { ...headers, Range: "bytes=1-2" },
      }),
      h.deps,
    )
    expect(response.status).toBe(206)
    expect(response.headers.get("content-range")).toBe("bytes 1-2/4")
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([2, 3]),
    )
    await blobState.blob.deleteMany([`attachments/${result.id}/0`])
    const missing = await handleAttachmentRequest(
      req(`/attachments/${result.id}/content`, { headers }),
      h.deps,
    )
    expect(missing.status).toBe(500)
    expect(await missing.json()).toEqual({ code: "INTERNAL" })
  } finally {
    blobState.blob = null
    h.close()
  }
})
