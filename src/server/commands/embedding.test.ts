import { mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { eq } from "drizzle-orm"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  contentFor,
  contentHash,
  float32ToBlob,
  SEMANTIC_DUPLICATE_MIN,
  SEMANTIC_SEARCH_MIN,
} from "@/server/ai/embeddings"
import * as schema from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import {
  createFileDb,
  createMemoryDb,
  loadMigrationSql,
  seedOwner,
} from "@/server/test/memory-db"
import { createArtifact, updateArtifact } from "./artifact"
import {
  EMBEDDINGS_REFRESH_CHUNK_CHARS,
  EMBEDDINGS_REFRESH_CHUNK_MAX,
  findSimilarIssues,
  lazyRefreshInFlightFor,
  refreshChunks,
  refreshWorkspaceEmbeddings,
  refreshWorkspaceEmbeddingsForWorkspace,
  type SemanticIssueHit,
  searchRelatedTargets,
  searchSemanticDocuments,
  searchSemanticIssues,
} from "./embedding"
import {
  archiveIssue,
  createIssue,
  updateIssueContent,
  updateIssueStatus,
} from "./issue"
import type { AppDatabase } from "./types"
import { createWorkspaceWithOwner, requireActor } from "./workspace"

// The fake provider keeps every suite deterministic and offline.
const fakeEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

const noAiEnv: AppEnv = {
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "production",
}

test("keeps literal task separators in Gateway titles and hashes the sent content", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const document = {
    title: "Título | text: literal",
    description: "Corpo | text: literal",
  }
  await createIssue(db, {
    ...document,
    actor: owner.actor,
    teamId: owner.teamId,
  })
  const payloads: unknown[] = []
  const fetchImpl: typeof fetch = async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)))
    return Response.json({
      data: [{ index: 0, embedding: Array(256).fill(0.25) }],
    })
  }
  const env = { ...noAiEnv, AI_GATEWAY_API_KEY: "fixture-gateway" }
  expect(
    await refreshWorkspaceEmbeddings(db, env, owner.actor, { fetchImpl }),
  ).toEqual({ embedded: 1, pending: 0 })
  expect(payloads).toEqual([
    {
      input: [`${document.title}\n${document.description}`],
      dimensions: 256,
      model: "openai/text-embedding-3-small",
    },
  ])
  const [row] = await db.select().from(schema.embedding)
  expect(row?.contentHash).toBe(
    await contentHash(
      JSON.stringify(`${document.title}\n${document.description}`),
    ),
  )
  expect(
    await refreshWorkspaceEmbeddings(db, env, owner.actor, { fetchImpl }),
  ).toEqual({ embedded: 0, pending: 0 })
  expect(payloads).toHaveLength(1)
})

test.each([
  {
    provider: "Gateway",
    env: { ...noAiEnv, AI_GATEWAY_API_KEY: "fixture-gateway" },
    reembeds: true,
  },
  { provider: "legacy", env: fakeEnv, reembeds: false },
])(
  "refreshes a tail edit only when it changes the $provider input",
  async ({ env, reembeds }) => {
    const directory = mkdtempSync(join(tmpdir(), "cinzel-embedding-tail-"))
    const { close, db } = createFileDb(join(directory, "index.db"))
    try {
      const owner = await seedOwner(db)
      const prefix = "a".repeat(3983)
      const document = { title: "T", description: `${prefix}OLD` }
      const created = await createIssue(db, {
        ...document,
        actor: owner.actor,
        teamId: owner.teamId,
      })
      const inputs: string[][] = []
      const fetchImpl: typeof fetch = async (_url, init) => {
        const { dimensions, input } = JSON.parse(String(init?.body))
        inputs.push(input)
        return Response.json({
          data: [{ index: 0, embedding: Array(dimensions).fill(0.25) }],
        })
      }
      const refresh = () =>
        refreshWorkspaceEmbeddings(db, env, owner.actor, { fetchImpl })
      expect(await refresh()).toEqual({ embedded: 1, pending: 0 })
      const [before] = await db.select().from(schema.embedding)
      await updateIssueContent(db, {
        actor: owner.actor,
        issueId: created.id,
        description: `${prefix}NEW`,
      })
      expect(await refresh()).toEqual({
        embedded: reembeds ? 1 : 0,
        pending: 0,
      })
      const [after] = await db.select().from(schema.embedding)
      if (reembeds) {
        expect(inputs).toEqual([[`T\n${prefix}OLD`], [`T\n${prefix}NEW`]])
        expect(after?.contentHash).not.toBe(before?.contentHash)
      } else {
        expect(inputs).toEqual([[contentFor(document)]])
        expect(before?.contentHash).toBe(
          await contentHash(contentFor(document)),
        )
        expect(after).toEqual(before)
      }
      expect(await refresh()).toEqual({ embedded: 0, pending: 0 })
      expect(inputs).toHaveLength(reembeds ? 2 : 1)
    } finally {
      close()
      rmSync(directory, { force: true, recursive: true })
    }
  },
)

async function seedIssues(
  db: ReturnType<typeof createMemoryDb>,
  seed: Awaited<ReturnType<typeof seedOwner>>,
  count: number,
) {
  for (let index = 0; index < count; index += 1) {
    await createIssue(db, {
      actor: seed.actor,
      description: `Tela de login com autenticação por e-mail ${index}.`,
      teamId: seed.teamId,
      title: `Tela de login ${index}`,
    })
  }
}

describe("refreshWorkspaceEmbeddings", () => {
  test("keyset pages never leave the workspace on tied timestamps", async () => {
    // Five indexed issues whose metadata changed at one instant fill the
    // first page with no-ops; another workspace's issue shares that instant
    // and sorts after them by id. An unparenthesized cursor OR used to
    // escape the workspace filter and index it here.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db)
    const at = new Date(Date.now() + 10_000)
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const created = await createIssue(db, {
        actor: owner.actor,
        now: at,
        teamId: owner.teamId,
        title: `same login authentication ${i}`,
      })
      ids.push(created.id)
    }
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 64 })
    for (const id of ids) {
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: id,
        now: at,
        status: "in_progress",
      })
    }
    const uuid = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("ffffffff-ffff-4fff-bfff-ffffffffffff")
    const foreign = await createIssue(db, {
      actor: other.actor,
      now: at,
      teamId: other.teamId,
      title: "foreign hidden target",
    })
    uuid.mockRestore()

    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 1 })
    const rows = await db
      .select({ targetId: schema.embedding.targetId })
      .from(schema.embedding)
      .where(eq(schema.embedding.workspaceId, owner.actor.workspaceId))
    expect(rows.map((row) => row.targetId)).not.toContain(foreign.id)
    const hits = await findSimilarIssues(
      db,
      fakeEnv,
      owner.actor,
      "foreign hidden target",
    )
    expect(hits.map((hit) => hit.id)).not.toContain(foreign.id)
  })

  test("embeds issues and artifacts once, and only re-embeds changed rows", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 2)
    await createArtifact(db, owner.actor, {
      bodyMarkdown: "Tela de login com autenticação por e-mail.",
      kind: "doc",
      title: "Especificação da tela de login",
    })

    const first = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 64,
    })
    expect(first).toEqual({ embedded: 3, pending: 0 })

    // Nothing changed: the stored content hashes match.
    expect(
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
        limit: 64,
      }),
    ).toEqual({ embedded: 0, pending: 0 })

    // Editing one issue marks only that row as due (the command bumps the
    // updatedAt the refresh window orders and compares on).
    const rows = await db.select({ id: schema.issue.id }).from(schema.issue)
    await updateIssueContent(db, {
      actor: owner.actor,
      description: "Tela de logout com reautenticação.",
      issueId: rows[0]?.id,
    })
    expect(
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
        limit: 64,
      }),
    ).toEqual({ embedded: 1, pending: 0 })
  })

  test("keeps trashed targets out of the refresh window and honors the limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createIssue(db, {
      actor: owner.actor,
      description: "Tela de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Tela de login",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      description: "Tela de cadastro com validação de senha.",
      teamId: owner.teamId,
      title: "Tela de cadastro",
    })
    // Mark the first one trashed before any embedding exists.
    await db
      .update(schema.issue)
      .set({ deletedAt: new Date() })
      .where(eq(schema.issue.id, first.id))

    const result = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 64,
    })
    expect(result).toEqual({ embedded: 1, pending: 0 })
    const stored = await db
      .select({ targetId: schema.embedding.targetId })
      .from(schema.embedding)
    expect(stored).toEqual([{ targetId: second.id }])
  })

  test("respects the per-call limit and reports the pending remainder", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 5)
    const result = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 2,
    })
    expect(result.embedded).toBe(2)
    expect(result.pending).toBeGreaterThanOrEqual(3)
    // The remainder is finished by the next bounded call.
    const rest = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 64,
    })
    expect(rest).toEqual({ embedded: 3, pending: 0 })
  })

  // Mutation captured: embedding the whole due batch in one request (and
  // writing only after it) loses every vector when the request fails or the
  // lazy budget aborts it, so a slow gateway never lets the index advance.
  test("a pass that fails midway keeps the chunks it already wrote", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 10)
    const sizes: number[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        dimensions: number
        input: string[]
      }
      sizes.push(body.input.length)
      if (sizes.length > 1) {
        return Response.json({ error: { message: "slow" } }, { status: 500 })
      }
      const vector = Array.from(
        { length: body.dimensions },
        (_unused, index) => (index === 0 ? 1 : 0),
      )
      return Response.json({
        data: body.input.map((_text, index) => ({
          embedding: vector,
          index,
          object: "embedding",
        })),
      })
    }
    await expect(
      refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
        fetchImpl,
        limit: 16,
      }),
    ).rejects.toThrow()
    expect(sizes).toEqual([
      EMBEDDINGS_REFRESH_CHUNK_MAX,
      EMBEDDINGS_REFRESH_CHUNK_MAX,
    ])
    expect(
      await db.select({ id: schema.embedding.id }).from(schema.embedding),
    ).toHaveLength(EMBEDDINGS_REFRESH_CHUNK_MAX)
    // The next pass resumes from the rows that are still missing.
    const rest = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 64,
    })
    expect(rest).toEqual({
      embedded: 10 - EMBEDDINGS_REFRESH_CHUNK_MAX,
      pending: 0,
    })
  })

  // Mutation captured: chunking by target count alone sends four long
  // documents in one request, which took ~11 s on the production gateway
  // (past the 10 s lazy budget), so the artifact index never advanced.
  test("long documents go one per request and each is written before the next", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (let index = 0; index < 3; index += 1) {
      await createArtifact(db, owner.actor, {
        bodyMarkdown: `${index} ${"especificação longa ".repeat(400)}`,
        kind: "doc",
        title: `Documento longo ${index}`,
      })
    }
    const sizes: number[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        dimensions: number
        input: string[]
      }
      sizes.push(body.input.length)
      if (sizes.length > 2) {
        return Response.json({ error: { message: "slow" } }, { status: 500 })
      }
      const vector = Array.from(
        { length: body.dimensions },
        (_unused, index) => (index === 0 ? 1 : 0),
      )
      return Response.json({
        data: body.input.map((_text, index) => ({
          embedding: vector,
          index,
          object: "embedding",
        })),
      })
    }
    await expect(
      refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
        fetchImpl,
        limit: 16,
      }),
    ).rejects.toThrow()
    expect(sizes).toEqual([1, 1, 1])
    expect(
      await db.select({ id: schema.embedding.id }).from(schema.embedding),
    ).toHaveLength(2)
  })

  test("refresh chunks respect the target cap and the character budget", () => {
    const entry = (length: number) => ({ content: "x".repeat(length) })
    const sizes = (lengths: number[]) =>
      refreshChunks(lengths.map(entry)).map((chunk) =>
        chunk.map((item) => item.content.length),
      )
    const budget = EMBEDDINGS_REFRESH_CHUNK_CHARS
    expect(sizes([10, 10, 10, 10, 10])).toEqual([[10, 10, 10, 10], [10]])
    expect(sizes([budget, budget])).toEqual([[budget], [budget]])
    expect(sizes([budget + 500, 10])).toEqual([[budget + 500], [10]])
    expect(sizes([budget - 10, 10, 1])).toEqual([[budget - 10, 10], [1]])
    expect(sizes([])).toEqual([])
    expect(EMBEDDINGS_REFRESH_CHUNK_MAX).toBe(4)
  })

  test("refuses without a resolvable AI configuration", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 1)
    await expect(
      refreshWorkspaceEmbeddings(db, noAiEnv, owner.actor, { limit: 8 }),
    ).rejects.toMatchObject({ key: "errors.ai.notConfigured" })
  })

  test("never crosses the workspace boundary", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 1)
    const outsider = await seedOwner(db)
    await expect(
      refreshWorkspaceEmbeddings(db, fakeEnv, outsider.actor, { limit: 8 }),
    ).resolves.toEqual({ embedded: 0, pending: 0 })
    const stored = await db
      .select({ workspaceId: schema.embedding.workspaceId })
      .from(schema.embedding)
    expect(stored.every((row) => row.workspaceId === owner.workspaceId)).toBe(
      true,
    )
  })

  // Mutation captured: ordering the window only by `updatedAt` lets rows
  // whose content hash did not change (a status edit bumps `updatedAt`) sit
  // ahead of a never-embedded row and starve it behind the per-call limit.
  test("content-unchanged edits cannot starve a missing row behind the limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const oldIds: string[] = []
    for (let index = 0; index < 4; index += 1) {
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: `Tela de login ${index}`,
      })
      oldIds.push(created.id)
    }
    const first = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 8,
    })
    expect(first).toEqual({ embedded: 4, pending: 0 })

    // A brand-new row with no embedding at all, then metadata edits that
    // bump the four stored rows past their vector write time without
    // changing the indexed content.
    const fresh = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Nova issue sem embedding",
    })
    for (const id of oldIds) {
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: id,
        now: new Date(Date.now() + 10_000),
        status: "in_progress",
      })
    }

    // One-slot budget: the missing row must win the window, not the four
    // no-op rows. The pass converges to the fixpoint afterwards.
    const result = await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      limit: 1,
    })
    expect(
      await db
        .select({ id: schema.embedding.id })
        .from(schema.embedding)
        .where(eq(schema.embedding.targetId, fresh.id)),
    ).toHaveLength(1)
    const fixpoint = await refreshWorkspaceEmbeddings(
      db,
      fakeEnv,
      owner.actor,
      {
        limit: 64,
      },
    )
    expect(fixpoint).toEqual({ embedded: 0, pending: 0 })
    expect(result.embedded).toBeGreaterThanOrEqual(1)
  })

  // Mutation captured: comparing only the content hash keeps a stored vector
  // of another dimension count as "up to date", and the cosine scan would
  // compare mismatched shapes against the new query vector.
  test("a configured dimension change re-embeds same-model vectors and cosine stays same-shaped", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Tela de login com autenticação por e-mail",
    })
    expect(
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
        limit: 8,
      }),
    ).toEqual({ embedded: 1, pending: 0 })
    const stored256 = await db
      .select({ dimensions: schema.embedding.dimensions })
      .from(schema.embedding)
      .where(eq(schema.embedding.targetId, created.id))
    expect(stored256).toEqual([{ dimensions: 256 }])

    const next: AppEnv = { ...fakeEnv, AI_EMBEDDINGS_DIMENSIONS: "64" }
    const refresh = await refreshWorkspaceEmbeddings(db, next, owner.actor, {
      limit: 8,
    })
    expect(refresh.embedded).toBe(1)
    const stored64 = await db
      .select({ dimensions: schema.embedding.dimensions })
      .from(schema.embedding)
      .where(eq(schema.embedding.targetId, created.id))
    expect(stored64).toEqual([{ dimensions: 64 }])

    // The query is embedded at the new dimensions and only same-shaped rows
    // are compared: the hit still ranks above the floor.
    const hits = await searchSemanticIssues(
      db,
      next,
      owner.actor,
      "Tela de login com autenticação por e-mail",
      { limit: 5 },
    )
    expect(hits.map((hit) => hit.id)).toEqual([created.id])
  })

  // Mutation captured: duplicate detection on a trashed-then-restored flow
  // matters less than the composer warning about an issue that is archived:
  // archived work is hidden from the default views and from search, so it
  // must not resurface as a "possible duplicate".
  test("archived issues stay out of the semantic reads and duplicate hints", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      description: "Tela de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Tela de login com autenticação por e-mail",
    })
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 8 })
    await archiveIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })

    expect(
      await findSimilarIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
      ),
    ).toEqual([])
    expect(
      await searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
      ),
    ).toEqual([])
  })

  // Mutation captured: the command menu must find a document by semantic
  // content even when the query is no substring of the title; trashed
  // documents stay out.
  test("document search ranks artifacts above the floor and skips trashed ones", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const doc = await createArtifact(db, owner.actor, {
      bodyMarkdown:
        "Fluxo de autenticação por e-mail com validação de senha em dois fatores.",
      kind: "doc",
      title: "Autenticação por e-mail",
    })
    await db
      .update(schema.artifact)
      .set({ deletedAt: new Date() })
      .where(eq(schema.artifact.id, doc.id))
    const live = await createArtifact(db, owner.actor, {
      bodyMarkdown:
        "Fluxo de autenticação por e-mail com validação de senha em dois fatores.",
      kind: "doc",
      title: "Autenticação por e-mail",
    })
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 8 })

    const hits = await searchSemanticDocuments(
      db,
      fakeEnv,
      owner.actor,
      "autenticação e-mail senha",
      { documentLimit: 5 },
    )
    expect(hits.map((hit) => hit.id)).toEqual([live.id])
  })

  test("a physically vanished document leaves no orphan hit in related context", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const doc = await createArtifact(db, owner.actor, {
      bodyMarkdown:
        "Fluxo de autenticação por e-mail com validação de senha em dois fatores.",
      kind: "doc",
      title: "Autenticação por e-mail",
    })
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 8 })

    // A raw delete bypasses the trash lifecycle: the embedding row outlives
    // its target and must not reach the AI context with an empty row.
    await db.run(`DELETE FROM artifact_version WHERE artifactId = '${doc.id}'`)
    await db.run(`DELETE FROM artifact WHERE id = '${doc.id}'`)

    const hits = await searchRelatedTargets(
      db,
      fakeEnv,
      owner.actor,
      "autenticação e-mail senha",
    )
    expect(hits).toEqual([])
  })

  test("recent sweep re-embeds an issue edited in the same millisecond as its embedding", async () => {
    // CIN-127: the clock is pinned, so the edit rides the same millisecond as
    // the embedding write — only a `>=` comparison (with the content hash as
    // the tiebreak) can catch it.
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const description = "Tela de login com autenticação por e-mail."
      const created = await createIssue(db, {
        actor: owner.actor,
        description,
        teamId: owner.teamId,
        title: "Tela de login",
      })
      // The full sweep writes the vector at the pinned instant.
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 64 })
      await updateIssueContent(db, {
        actor: owner.actor,
        description: "Tela de login com autenticação por senha.",
        issueId: created.id,
      })
      // The target is no longer strictly past the vector — it ties it.
      const [vectorRow] = await db
        .select({ updatedAt: schema.embedding.updatedAt })
        .from(schema.embedding)
        .where(eq(schema.embedding.targetId, created.id))
      const [issueRow] = await db
        .select({ updatedAt: schema.issue.updatedAt })
        .from(schema.issue)
        .where(eq(schema.issue.id, created.id))
      expect(issueRow?.updatedAt.getTime()).toBe(vectorRow?.updatedAt.getTime())

      const recent = await refreshWorkspaceEmbeddingsForWorkspace(
        db,
        fakeEnv,
        owner.actor.workspaceId,
        { sweep: "recent" },
      )
      expect(recent).toEqual({ embedded: 1, pending: 0 })
    } finally {
      vi.useRealTimers()
    }
  })

  test("recent sweep keeps an untouched target that ties the embedding's updatedAt", async () => {
    // The same-millisecond tie is only a candidate; the content hash is the
    // tiebreak, so an unchanged target must not be re-embedded.
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      await createIssue(db, {
        actor: owner.actor,
        description: "Tela de login com autenticação por e-mail.",
        teamId: owner.teamId,
        title: "Tela de login",
      })
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 64 })

      const recent = await refreshWorkspaceEmbeddingsForWorkspace(
        db,
        fakeEnv,
        owner.actor.workspaceId,
        { sweep: "recent" },
      )
      expect(recent).toEqual({ embedded: 0, pending: 0 })
    } finally {
      vi.useRealTimers()
    }
  })

  test("recent sweep re-embeds an artifact edited in the same millisecond as its embedding", async () => {
    // CIN-127: the clock is pinned, so the edit rides the same millisecond
    // as the embedding write — only a `>=` comparison (with the content hash
    // as the tiebreak) can catch it. The artifact update bumps updatedAt to
    // current + 1, so the creation is one millisecond behind the pinned
    // sweep and the edit lands on the sweep's instant.
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createArtifact(db, owner.actor, {
        bodyMarkdown:
          "Fluxo de autenticação por e-mail com validação de senha em dois fatores.",
        kind: "doc",
        now: new Date(Date.now() - 1),
        title: "Autenticação por e-mail",
      })
      // The full sweep writes the vector at the pinned instant.
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 64 })
      await updateArtifact(db, owner.actor, {
        artifactId: created.id,
        bodyMarkdown:
          "Fluxo de autenticação por e-mail com validação de senha e dispositivo.",
      })
      // The target is no longer strictly past the vector — it ties it.
      const [vectorRow] = await db
        .select({ updatedAt: schema.embedding.updatedAt })
        .from(schema.embedding)
        .where(eq(schema.embedding.targetId, created.id))
      const [artifactRow] = await db
        .select({ updatedAt: schema.artifact.updatedAt })
        .from(schema.artifact)
        .where(eq(schema.artifact.id, created.id))
      expect(artifactRow?.updatedAt.getTime()).toBe(
        vectorRow?.updatedAt.getTime(),
      )

      const recent = await refreshWorkspaceEmbeddingsForWorkspace(
        db,
        fakeEnv,
        owner.actor.workspaceId,
        { sweep: "recent" },
      )
      expect(recent).toEqual({ embedded: 1, pending: 0 })
    } finally {
      vi.useRealTimers()
    }
  })

  test("recent sweep keeps an untouched artifact that ties the embedding's updatedAt", async () => {
    // The same-millisecond tie is only a candidate; the content hash is the
    // tiebreak, so an unchanged artifact must not be re-embedded.
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createArtifact(db, owner.actor, {
        bodyMarkdown:
          "Fluxo de autenticação por e-mail com validação de senha em dois fatores.",
        kind: "doc",
        title: "Autenticação por e-mail",
      })
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 64 })
      // The target ties the vector's write time: only the hash skip can keep
      // the refresh from re-embedding it.
      const [vectorRow] = await db
        .select({ updatedAt: schema.embedding.updatedAt })
        .from(schema.embedding)
        .where(eq(schema.embedding.targetId, created.id))
      const [artifactRow] = await db
        .select({ updatedAt: schema.artifact.updatedAt })
        .from(schema.artifact)
        .where(eq(schema.artifact.id, created.id))
      expect(artifactRow?.updatedAt.getTime()).toBe(
        vectorRow?.updatedAt.getTime(),
      )

      const recent = await refreshWorkspaceEmbeddingsForWorkspace(
        db,
        fakeEnv,
        owner.actor.workspaceId,
        { sweep: "recent" },
      )
      expect(recent).toEqual({ embedded: 0, pending: 0 })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("semantic issue search", () => {
  test("returns related open issues above the floor, in score order", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const hit = await createIssue(db, {
      actor: owner.actor,
      description: "Fluxo de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Fluxo de login",
    })
    await createIssue(db, {
      actor: owner.actor,
      description: "Relatório de despesas do trimestre.",
      teamId: owner.teamId,
      title: "Relatório de despesas",
    })
    const closed = await createIssue(db, {
      actor: owner.actor,
      description: "Consolidação do fechamento do trimestre com planilhas.",
      teamId: owner.teamId,
      title: "Fechamento do trimestre",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: closed.id,
      status: "done",
    })

    const results = await searchSemanticIssues(
      db,
      fakeEnv,
      owner.actor,
      "Tela de login com autenticação por e-mail",
    )
    expect(results.map((row) => row.id)).toEqual([hit.id])
    // Measured 0.57 on the deterministic fake provider with the task
    // prefixes: above the search floor (DJA-182).
    expect(results[0]?.score).toBeGreaterThan(SEMANTIC_SEARCH_MIN)

    // Duplicate detection is open-only: the done issue never surfaces.
    const similar = await findSimilarIssues(
      db,
      fakeEnv,
      owner.actor,
      "Tela de login com autenticação por e-mail",
    )
    expect(similar.map((row) => row.id)).toEqual([hit.id])
  })

  test("never fails the caller: no AI, empty query, or excluded id mean no hits", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const only = await createIssue(db, {
      actor: owner.actor,
      description: "Tela de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Tela de login",
    })

    expect(
      await searchSemanticIssues(db, noAiEnv, owner.actor, "Tela de login"),
    ).toEqual([])
    expect(await searchSemanticIssues(db, fakeEnv, owner.actor, "   ")).toEqual(
      [],
    )
    expect(
      await searchSemanticIssues(db, fakeEnv, owner.actor, "Tela de login", {
        excludeIds: [only.id],
      }),
    ).toEqual([])
  })

  test("caps the hits at three for duplicate detection", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 4)
    const hits = await findSimilarIssues(
      db,
      fakeEnv,
      owner.actor,
      "Tela de login com autenticação por e-mail",
    )
    expect(hits.length).toBeLessThanOrEqual(3)
    expect(hits.length).toBeGreaterThan(0)
  })
})

describe("searchRelatedTargets", () => {
  test("mixes issues and artifacts and excludes the context target itself", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const target = await createIssue(db, {
      actor: owner.actor,
      description: "Tela de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Tela de login",
    })
    const relatedIssue = await createIssue(db, {
      actor: owner.actor,
      description: "Fluxo de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Fluxo de login",
    })
    const relatedDoc = await createArtifact(db, owner.actor, {
      bodyMarkdown:
        "Fluxo de login com autenticação por e-mail, incluindo o retry.",
      kind: "doc",
      title: "Especificação do fluxo de login",
    })

    const hits = await searchRelatedTargets(
      db,
      fakeEnv,
      owner.actor,
      "Tela de login com autenticação por e-mail",
      5,
      { excludeIds: [target.id] },
    )
    const byId = new Map(hits.map((hit) => [hit.id, hit]))
    expect(byId.has(target.id)).toBe(false)
    expect(byId.get(relatedIssue.id)?.type).toBe("issue")
    expect(byId.get(relatedDoc.id)?.type).toBe("artifact")
    expect(byId.get(relatedDoc.id)?.key).toBeNull()
    expect(byId.get(relatedIssue.id)?.key).toBeTruthy()
    // Every hit carries a short excerpt for the run context.
    expect(byId.get(relatedDoc.id)?.body).toContain("Fluxo de login")
    // Scores are ordered.
    for (let index = 1; index < hits.length; index += 1) {
      expect(hits[index - 1]?.score).toBeGreaterThanOrEqual(
        hits[index]?.score ?? 0,
      )
    }
  })

  test("is isolated per workspace and bounded by the limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedIssues(db, owner, 2)
    const outsiderUser = await seedOwner(db)
    const outsider = await createWorkspaceWithOwner(db, {
      teamKey: "OTH",
      teamName: "Other",
      userId: outsiderUser.userId,
      workspaceName: "Other Co",
    })
    const otherActor = await requireActor(db, {
      userId: outsiderUser.userId,
      workspaceId: outsider.workspaceId,
    })
    const empty = await searchRelatedTargets(
      db,
      fakeEnv,
      otherActor,
      "Tela de login com autenticação por e-mail",
      5,
    )
    expect(empty).toEqual([])
  })
})

// These tests open file databases and wait on the real event loop with
// 5 s wall-clock bounds (untilCalls, untilWarned, untilInFlight); the default
// 5 s test timeout fired before those bounds on a loaded CI runner (one run
// took 5.7 s for a test that takes ~0.5 s locally). The ceiling sits above
// the helpers' own deadlines so a slow runner fails on an assertion, not on
// the timeout.
describe("semantic read: independent refresh, deadline and dedup", {
  timeout: 30_000,
}, () => {
  // ---- shared fixtures -------------------------------------------------
  // A deterministic unit vector per dimension count: identical vectors
  // score cosine 1, well above the search floor (DJA-182: 0.35).
  function unitEmbeddingResponse(inputs: string[], dimensions: number) {
    const vector = Array.from({ length: dimensions }, (_unused, index) =>
      index === 0 ? 1 : 0,
    )
    return Response.json({
      data: inputs.map((_input, index) => ({
        embedding: vector,
        index,
        object: "embedding",
      })),
    })
  }

  interface GatewayCall {
    dimensions: number
    input: string[]
    model: string
    promptName: string
  }

  /**
   * A real fetch stub for the command's `fetchImpl` seam (never a mock of
   * the function under test): it records every wire request and answers
   * through a per-call plan, so the test can make the refresh slower,
   * failing or stuck while the query answers.
   */
  function gatewayStub(
    plan: (call: GatewayCall) => Response | Promise<Response>,
  ): { calls: GatewayCall[]; fetchImpl: typeof fetch } {
    const calls: GatewayCall[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        dimensions?: number
        input?: string[]
        model?: string
        prompt_name?: string
      }
      const call: GatewayCall = {
        dimensions: body.dimensions ?? 0,
        input: Array.isArray(body.input) ? body.input : [],
        model: typeof body.model === "string" ? body.model : "",
        promptName: body.prompt_name ?? "",
      }
      calls.push(call)
      return plan(call)
    }
    return { calls, fetchImpl }
  }

  function documentCalls(calls: GatewayCall[]): GatewayCall[] {
    return calls.filter((call) => call.promptName === "document")
  }

  /**
   * Fakes only the timer functions the code under test schedules; the
   * clock stays controllable while real async work (crypto, the sqlite
   * driver) keeps running on the real event loop.
   */
  function fakeClock(): () => void {
    vi.useFakeTimers({
      toFake: ["clearInterval", "clearTimeout", "setInterval", "setTimeout"],
    })
    return () => vi.useRealTimers()
  }

  /** One real event-loop turn (setImmediate is not faked above). */
  async function drain(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve))
  }

  /**
   * The refresh's due-row detection runs real async work (the content hash)
   * on the real event loop; wait until the wire call exists before moving
   * the fake clock, so the 1.2 s refresh timer is registered at t=0.
   */
  async function untilCalls(
    calls: GatewayCall[],
    predicate: (calls: GatewayCall[]) => boolean,
  ): Promise<void> {
    // Bounded by wall time as well as by loop turns: the refresh does real
    // work on the real event loop, which takes more turns on a loaded CI
    // runner (the same reason untilWarned is time-bounded).
    const deadline = Date.now() + 5_000
    while (!predicate(calls) && Date.now() < deadline) {
      await drain()
    }
  }

  async function untilWarned(warn: {
    mock: { calls: unknown[][] }
  }): Promise<void> {
    // Bounded by wall time, not by loop turns: the refresh hashes content on
    // the real event loop, which takes more turns on a loaded CI runner.
    const deadline = Date.now() + 5_000
    while (warn.mock.calls.length === 0 && Date.now() < deadline) {
      await drain()
    }
  }

  /**
   * Bounded by wall time, not by loop turns (like untilWarned): the
   * refresh's settle — the slot release — runs on the real event loop after
   * a fake-clock advance, so one drain can be too few on a loaded runner.
   * Waits until the per-database in-flight count reaches `expected`; the
   * getter is read-only and never moves the slots itself.
   */
  async function untilInFlight(
    db: AppDatabase,
    env: AppEnv,
    expected: number,
  ): Promise<void> {
    const deadline = Date.now() + 5_000
    while (
      lazyRefreshInFlightFor(db, env) !== expected &&
      Date.now() < deadline
    ) {
      await drain()
    }
  }

  // A test that times out is abandoned in the background and may still hold
  // the fake clock when the next test starts; restore the real timers at
  // the boundary so one failure cannot take down its neighbor (the per-test
  // try/finally stopClock covers the assertion-failure paths).
  afterEach(() => {
    vi.useRealTimers()
  })

  // Two drizzle clients over the same raw sqlite handle: the "two client
  // instances of the same database" case (mirrors memory-db's own setup).
  const require = createRequire(import.meta.url)
  function createSharedDbPair(): [AppDatabase, AppDatabase] {
    const sql = loadMigrationSql()
    type RawSqlite = { exec: (value: string) => void }
    let RawDatabase: new (path: string) => RawSqlite
    let makeDb: (client: unknown, config: { schema: unknown }) => AppDatabase
    if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
      const { Database } = require("bun:sqlite") as {
        Database: new (path: string) => RawSqlite
      }
      RawDatabase = Database
      makeDb = (
        require("drizzle-orm/bun-sqlite") as {
          drizzle: (c: unknown, cfg: { schema: unknown }) => AppDatabase
        }
      ).drizzle
    } else {
      // better-sqlite3's module export is the Database class itself.
      RawDatabase = require("better-sqlite3") as unknown as new (
        path: string,
      ) => RawSqlite
      makeDb = (
        require("drizzle-orm/better-sqlite3") as {
          drizzle: (c: unknown, cfg: { schema: unknown }) => AppDatabase
        }
      ).drizzle
    }
    const sqlite = new RawDatabase(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(sql)
    return [makeDb(sqlite, { schema }), makeDb(sqlite, { schema })]
  }

  const slowDocumentPlan = (call: GatewayCall) =>
    new Promise<Response>((resolve) =>
      setTimeout(
        () => resolve(unitEmbeddingResponse(call.input, call.dimensions)),
        1_200,
      ),
    )

  test("cold start: the first search settles at the deadline empty and the late refresh feeds the next search", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de login com autenticação por e-mail",
      })
      // The refresh takes 1.2 s (past the 800 ms query deadline); the
      // query answers at once.
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? slowDocumentPlan(call)
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )

      const first = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      let settled = false
      void first.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 1)
      await vi.advanceTimersByTimeAsync(799)
      await drain()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1) // 800 ms: the deadline trips
      await drain()
      expect(settled).toBe(true)
      const firstHits = await first
      expect(firstHits).toEqual([])
      // At the deadline the 1.2 s refresh has not written anything yet.
      expect(
        await db
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([])

      await vi.advanceTimersByTimeAsync(400) // 1.2 s: the refresh lands
      await drain()
      expect(
        await db
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: created.id }])
      // The changed phase's no-op sweep tail settles on the real event
      // loop; wait for the refresh's 10 s budget timer to die with it.
      for (let i = 0; i < 500 && vi.getTimerCount() > 0; i += 1) {
        await drain()
      }
      expect(vi.getTimerCount()).toBe(0)

      // The next search reads the rows the late refresh wrote.
      const second = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      await drain()
      const secondHits = await second
      expect(secondHits.map((hit) => hit.id)).toEqual([created.id])
      expect(secondHits[0]?.score).toBeGreaterThan(SEMANTIC_SEARCH_MIN)
      // The index is warm: the second search did not re-embed.
      expect(documentCalls(calls)).toHaveLength(1)
    } finally {
      stopClock()
    }
  })

  test("a refresh that settles inside the deadline feeds the rescan of the same search", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de login com autenticação por e-mail",
      })
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? new Promise<Response>((resolve) =>
              setTimeout(
                () =>
                  resolve(unitEmbeddingResponse(call.input, call.dimensions)),
                300,
              ),
            )
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const search = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      let settled = false
      let hits: SemanticIssueHit[] = []
      void search.then((rows) => {
        settled = true
        hits = rows
      })
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 1)
      await vi.advanceTimersByTimeAsync(300) // the refresh writes
      await drain()
      // The rescan waits for the refresh's promise, which includes the
      // no-op sweep tail of the changed phase: poll the real event loop
      // until the search settles (the frozen clock never trips the
      // deadline in the meantime).
      for (let i = 0; i < 500 && !settled; i += 1) {
        await drain()
      }
      // Settled before the 800 ms deadline: the empty first scan waited
      // for the refresh and scanned again.
      expect(settled).toBe(true)
      expect(hits.map((hit) => hit.id)).toEqual([created.id])
      expect(documentCalls(calls)).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stopClock()
    }
  })

  test("a failing refresh keeps the hot index serving hits and logs the constant message", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Tela de login com autenticação por e-mail",
    })
    // Warm the index through the same fetch seam (deterministic vectors).
    const warm = gatewayStub((call) =>
      unitEmbeddingResponse(call.input, call.dimensions),
    )
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
      fetchImpl: warm.fetchImpl,
      limit: 8,
    })
    // A content edit marks the row due again, so the search's refresh must
    // hit the (failing) gateway.
    await updateIssueContent(db, {
      actor: owner.actor,
      description: "Tela de login com reautenticação por e-mail.",
      issueId: created.id,
    })

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? Promise.resolve(
              new Response(
                JSON.stringify({ error: { message: "provider boom" } }),
                {
                  status: 500,
                },
              ),
            )
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const hits = await searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      // The hot row (still in the index, hash check aside) keeps answering.
      expect(hits.map((hit) => hit.id)).toEqual([created.id])
      await untilWarned(warn)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith("cinzel semantic refresh failed")
      expect(documentCalls(calls)).toHaveLength(1)
      // The failed refresh wrote nothing; the hot row is untouched.
      expect(
        await db
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: created.id }])
    } finally {
      warn.mockRestore()
    }
  })

  test("a never-answering refresh does not block the hot index", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de login com autenticação por e-mail",
      })
      const warm = gatewayStub((call) =>
        unitEmbeddingResponse(call.input, call.dimensions),
      )
      await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, {
        fetchImpl: warm.fetchImpl,
        limit: 8,
      })
      // A second, never-indexed issue makes the refresh actually fetch.
      await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de cadastro",
      })
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? new Promise<Response>(() => {}) // never answers, ignores abort
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const search = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      // Under a frozen clock this await only resolves because the hot hit
      // short-circuits the read: waiting on the refresh (or the 800 ms
      // deadline) would hang the test.
      const hits = await search
      expect(hits.map((hit) => hit.id)).toEqual([created.id])
      await untilCalls(calls, (c) => documentCalls(c).length === 1)
      // The refresh did reach the wire and is still stuck there.
      expect(documentCalls(calls)).toHaveLength(1)
      expect(
        await db
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: created.id }])
    } finally {
      stopClock()
    }
  })

  test("a stuck query gateway settles empty at the deadline without unhandled rejections", async () => {
    const stopClock = fakeClock()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db) // no issues: the refresh fetches nothing
      // A query gateway that accepts and never answers, ignoring the abort:
      // only the deadline race can settle the read.
      const { calls, fetchImpl } = gatewayStub(
        () => new Promise<Response>(() => {}),
      )
      const search = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "qualquer coisa",
        { fetchImpl },
      )
      let settled = false
      void search.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await drain()
      await vi.advanceTimersByTimeAsync(799)
      await drain()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await drain()
      expect(settled).toBe(true)
      expect(await search).toEqual([])
      // Only the query hit the wire; the empty index started no refresh.
      expect(calls.map((call) => call.promptName)).toEqual(["query"])
      await drain()
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
      stopClock()
    }
  })

  test("a query gateway that honors the abort settles empty at the deadline with no unhandled rejection", async () => {
    const stopClock = fakeClock()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      // A fetch that hangs until its AbortSignal fires, like a real one.
      const fetchImpl: typeof fetch = async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (!signal) return
          const fail = () => reject(new DOMException("Aborted", "AbortError"))
          if (signal.aborted) {
            fail()
            return
          }
          signal.addEventListener("abort", fail, { once: true })
        })
      const search = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "qualquer coisa",
        { fetchImpl },
      )
      let settled = false
      void search.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await drain()
      await vi.advanceTimersByTimeAsync(799)
      await drain()
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await drain()
      expect(settled).toBe(true)
      expect(await search).toEqual([])
      await drain()
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
      stopClock()
    }
  })

  test("a signal-honoring refresh keeps running past the query deadline", async () => {
    const stopClock = fakeClock()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de login com autenticação por e-mail",
      })
      // A gateway whose refresh request honors the AbortSignal it is
      // given: only the refresh's own controller may abort it.
      let refreshRequests = 0
      const fetchImpl: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          dimensions?: number
          input?: string[]
          prompt_name?: string
        }
        const input = Array.isArray(body.input) ? body.input : []
        if (body.prompt_name !== "document") {
          return Promise.resolve(
            unitEmbeddingResponse(input, body.dimensions ?? 256),
          )
        }
        refreshRequests += 1
        const dimensions = body.dimensions ?? 256
        const signal = init?.signal
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(unitEmbeddingResponse(input, dimensions)),
            1_200,
          )
          if (!signal) return
          const fail = () => {
            clearTimeout(timer)
            reject(new DOMException("Aborted", "AbortError"))
          }
          if (signal.aborted) {
            fail()
            return
          }
          signal.addEventListener("abort", fail, { once: true })
        })
      }
      const search = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      let settled = false
      void search.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      for (let i = 0; i < 500 && refreshRequests === 0; i += 1) {
        await drain()
      }
      expect(refreshRequests).toBe(1)
      await vi.advanceTimersByTimeAsync(800) // the query deadline trips
      await drain()
      expect(settled).toBe(true)
      expect(await search).toEqual([])
      // The query deadline aborted the query's controller only: the
      // refresh's signal is intact, so its request settles at 1.2 s and
      // writes the row without a captured failure.
      await vi.advanceTimersByTimeAsync(400)
      await drain()
      expect(
        await db
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: created.id }])
      expect(warn).not.toHaveBeenCalled()
      const second = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login com autenticação por e-mail",
        { fetchImpl },
      )
      await drain()
      expect((await second).map((hit) => hit.id)).toEqual([created.id])
    } finally {
      warn.mockRestore()
      stopClock()
    }
  })

  test("concurrent searches of one workspace share a single lazy refresh", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      await seedIssues(db, owner, 3)
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? slowDocumentPlan(call)
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const searches = Array.from({ length: 3 }, () =>
        searchSemanticIssues(db, fakeEnv, owner.actor, "Tela de login", {
          fetchImpl,
        }),
      )
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 1)
      await vi.advanceTimersByTimeAsync(800)
      await drain()
      const results = await Promise.all(searches)
      expect(results.every((rows) => rows.length === 0)).toBe(true)
      // The three searches raced the same in-flight refresh: one wire
      // request carrying the three due rows.
      const docs = documentCalls(calls)
      expect(docs).toHaveLength(1)
      expect(docs[0]?.input).toHaveLength(3)
      // The index is still empty at the deadline...
      expect(
        await db.select({ id: schema.embedding.id }).from(schema.embedding),
      ).toEqual([])
      await vi.advanceTimersByTimeAsync(400) // 1.2 s
      await drain()
      // ...and the single refresh wrote all three rows.
      expect(
        await db.select({ id: schema.embedding.id }).from(schema.embedding),
      ).toHaveLength(3)
      const again = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login",
        { fetchImpl },
      )
      await drain()
      expect((await again).map((hit) => hit.id)).toHaveLength(3)
      expect(documentCalls(calls)).toHaveLength(1)
    } finally {
      stopClock()
    }
  })

  test("two clients of the same database share the lazy refresh", async () => {
    const stopClock = fakeClock()
    try {
      const [dbA, dbB] = createSharedDbPair()
      const owner = await seedOwner(dbA)
      const created = await createIssue(dbA, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de login com autenticação por e-mail",
      })
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? slowDocumentPlan(call)
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const fromA = searchSemanticIssues(
        dbA,
        fakeEnv,
        owner.actor,
        "Tela de login",
        { fetchImpl },
      )
      const fromB = searchSemanticIssues(
        dbB,
        fakeEnv,
        owner.actor,
        "Tela de login",
        { fetchImpl },
      )
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 1)
      await vi.advanceTimersByTimeAsync(800)
      await drain()
      expect(await fromA).toEqual([])
      expect(await fromB).toEqual([])
      await vi.advanceTimersByTimeAsync(400) // 1.2 s
      await drain()
      // One refresh served both clients: one wire call, and the row is
      // visible from the second client.
      expect(documentCalls(calls)).toHaveLength(1)
      expect(
        await dbB
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: created.id }])
      const fromB2 = searchSemanticIssues(
        dbB,
        fakeEnv,
        owner.actor,
        "Tela de login",
        { fetchImpl },
      )
      await drain()
      expect((await fromB2).map((hit) => hit.id)).toEqual([created.id])
      expect(documentCalls(calls)).toHaveLength(1)
    } finally {
      stopClock()
    }
  })

  test("different workspaces never share a refresh or an index", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const otherUser = await seedOwner(db)
      const other = await createWorkspaceWithOwner(db, {
        teamKey: "OTH",
        teamName: "Other",
        userId: otherUser.userId,
        workspaceName: "Other Co",
      })
      const otherActor = await requireActor(db, {
        userId: otherUser.userId,
        workspaceId: other.workspaceId,
      })
      const alpha = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "alpha login authentication",
      })
      const beta = await createIssue(db, {
        actor: otherActor,
        teamId: other.teamId,
        title: "beta login authentication",
      })
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? slowDocumentPlan(call)
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const a = searchSemanticIssues(db, fakeEnv, owner.actor, "login", {
        fetchImpl,
      })
      const b = searchSemanticIssues(db, fakeEnv, otherActor, "login", {
        fetchImpl,
      })
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 2)
      await vi.advanceTimersByTimeAsync(800)
      await drain()
      expect(await a).toEqual([])
      expect(await b).toEqual([])
      await vi.advanceTimersByTimeAsync(400) // 1.2 s
      await drain()
      // The dedup key includes the workspace: two distinct refreshes, each
      // embedding only its own row.
      const docs = documentCalls(calls)
      expect(docs).toHaveLength(2)
      const joined = docs.map((call) => call.input.join(" "))
      expect(
        joined.some(
          (content) => content.includes("alpha") && !content.includes("beta"),
        ),
      ).toBe(true)
      expect(
        joined.some(
          (content) => content.includes("beta") && !content.includes("alpha"),
        ),
      ).toBe(true)
      // The index rows stay in their own workspaces.
      const rows = await db
        .select({
          targetId: schema.embedding.targetId,
          workspaceId: schema.embedding.workspaceId,
        })
        .from(schema.embedding)
      expect(rows).toHaveLength(2)
      const byTarget = new Map(
        rows.map((row) => [row.targetId, row.workspaceId]),
      )
      expect(byTarget.get(alpha.id)).toBe(owner.workspaceId)
      expect(byTarget.get(beta.id)).toBe(other.workspaceId)
      // Each search now hits only its own row.
      expect(
        (
          await searchSemanticIssues(db, fakeEnv, owner.actor, "login", {
            fetchImpl,
          })
        ).map((hit) => hit.id),
      ).toEqual([alpha.id])
      expect(
        (
          await searchSemanticIssues(db, fakeEnv, otherActor, "login", {
            fetchImpl,
          })
        ).map((hit) => hit.id),
      ).toEqual([beta.id])
    } finally {
      stopClock()
    }
  })

  test("different configured dimensions run distinct refreshes", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Tela de login com autenticação por e-mail",
      })
      // The two shapes settle at different times (1.2 s / 1.5 s): the
      // unique key (workspace, target, model) keeps one row per shape
      // change, so the last writer defines the stored dimensions.
      const { calls, fetchImpl } = gatewayStub((call) => {
        if (call.promptName !== "document") {
          return Promise.resolve(
            unitEmbeddingResponse(call.input, call.dimensions),
          )
        }
        const delay = call.dimensions === 64 ? 1_500 : 1_200
        return new Promise<Response>((resolve) =>
          setTimeout(
            () => resolve(unitEmbeddingResponse(call.input, call.dimensions)),
            delay,
          ),
        )
      })
      const env64: AppEnv = { ...fakeEnv, AI_EMBEDDINGS_DIMENSIONS: "64" }
      const a = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login",
        {
          fetchImpl,
        },
      )
      const b = searchSemanticIssues(db, env64, owner.actor, "Tela de login", {
        fetchImpl,
      })
      await drain()
      // The dedup key includes the dimensions: two distinct refreshes.
      await untilCalls(calls, (c) => documentCalls(c).length === 2)
      expect(
        documentCalls(calls)
          .map((call) => call.dimensions)
          .sort((x, y) => x - y),
      ).toEqual([64, 256])
      await vi.advanceTimersByTimeAsync(800)
      await drain()
      expect(await a).toEqual([])
      expect(await b).toEqual([])
      await vi.advanceTimersByTimeAsync(700) // 1.5 s: both shapes landed
      await drain()
      // One row per (workspace, target, model): the last writer (64) won.
      const rows = await db
        .select({
          targetId: schema.embedding.targetId,
          dimensions: schema.embedding.dimensions,
        })
        .from(schema.embedding)
      expect(rows).toEqual([{ targetId: created.id, dimensions: 64 }])
      // The 64-dim shape serves its own same-shape hit.
      expect(
        (
          await searchSemanticIssues(db, env64, owner.actor, "Tela de login", {
            fetchImpl,
          })
        ).map((hit) => hit.id),
      ).toEqual([created.id])
    } finally {
      stopClock()
    }
  })

  test("different databases never share refresh state", async () => {
    const stopClock = fakeClock()
    try {
      const dbA = createMemoryDb()
      const dbB = createMemoryDb()
      const ownerA = await seedOwner(dbA)
      const ownerB = await seedOwner(dbB)
      const alpha = await createIssue(dbA, {
        actor: ownerA.actor,
        teamId: ownerA.teamId,
        title: "alpha login authentication",
      })
      const beta = await createIssue(dbB, {
        actor: ownerB.actor,
        teamId: ownerB.teamId,
        title: "beta login authentication",
      })
      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? slowDocumentPlan(call)
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const a = searchSemanticIssues(dbA, fakeEnv, ownerA.actor, "login", {
        fetchImpl,
      })
      const b = searchSemanticIssues(dbB, fakeEnv, ownerB.actor, "login", {
        fetchImpl,
      })
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 2)
      await vi.advanceTimersByTimeAsync(800)
      await drain()
      expect(await a).toEqual([])
      expect(await b).toEqual([])
      await vi.advanceTimersByTimeAsync(400) // 1.2 s
      await drain()
      // Each database ran its own refresh: no state crosses handles.
      const docs = documentCalls(calls)
      expect(docs).toHaveLength(2)
      const joined = docs.map((call) => call.input.join(" "))
      expect(
        joined.some(
          (content) => content.includes("alpha") && !content.includes("beta"),
        ),
      ).toBe(true)
      expect(
        joined.some(
          (content) => content.includes("beta") && !content.includes("alpha"),
        ),
      ).toBe(true)
      expect(
        await dbA
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: alpha.id }])
      expect(
        await dbB
          .select({ targetId: schema.embedding.targetId })
          .from(schema.embedding),
      ).toEqual([{ targetId: beta.id }])
    } finally {
      stopClock()
    }
  })

  test("at most two lazy refreshes run per database, and an ignored abort never releases the slot", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owners = [
        await seedOwner(db),
        await seedOwner(db),
        await seedOwner(db),
        await seedOwner(db),
      ]
      const markers = ["alpha", "beta", "gamma", "delta"]
      for (let i = 0; i < owners.length; i += 1) {
        const owner = owners[i]
        await createIssue(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title: `${markers[i]} login authentication`,
        })
      }
      const { calls, fetchImpl } = gatewayStub((call) => {
        if (call.promptName !== "document") {
          return Promise.resolve(
            unitEmbeddingResponse(call.input, call.dimensions),
          )
        }
        const content = call.input.join(" ")
        // alpha: never settles and ignores the abort; beta: settles at
        // 1.5 s; the rest answer at once.
        if (content.includes("alpha")) {
          return new Promise<Response>(() => {})
        }
        if (content.includes("beta")) {
          return new Promise<Response>((resolve) =>
            setTimeout(
              () => resolve(unitEmbeddingResponse(call.input, call.dimensions)),
              1_500,
            ),
          )
        }
        return Promise.resolve(
          unitEmbeddingResponse(call.input, call.dimensions),
        )
      })

      const first = searchSemanticIssues(
        db,
        fakeEnv,
        owners[0].actor,
        "login",
        { fetchImpl },
      )
      const second = searchSemanticIssues(
        db,
        fakeEnv,
        owners[1].actor,
        "login",
        { fetchImpl },
      )
      await drain()
      // Both admissible refreshes reached the wire.
      await untilCalls(calls, (c) => documentCalls(c).length === 2)
      // The capacity (2) is now full: these must not start a refresh.
      const third = searchSemanticIssues(
        db,
        fakeEnv,
        owners[2].actor,
        "login",
        { fetchImpl },
      )
      const fourth = searchSemanticIssues(
        db,
        fakeEnv,
        owners[3].actor,
        "login",
        { fetchImpl },
      )
      await vi.advanceTimersByTimeAsync(800)
      await drain()
      expect(await first).toEqual([])
      expect(await second).toEqual([])
      expect(await third).toEqual([])
      expect(await fourth).toEqual([])
      // Wire: exactly the two admissible refreshes; gamma/delta never
      // started, even though their query deadlines tripped.
      expect(
        documentCalls(calls)
          .map((call) => call.input.join(" "))
          .sort(),
      ).toEqual([
        "title: alpha login authentication | text: ",
        "title: beta login authentication | text: ",
      ])

      // Beta settled at 1.5 s (slot freed). The alpha refresh's 10 s
      // budget abort fires and is ignored: its slot stays held because the
      // real work never settled.
      await vi.advanceTimersByTimeAsync(10_000)
      await drain()
      // Beta's settle (the slot release) still runs on the real event loop:
      // wait for it before firing gamma, or on a loaded runner fifth arrives
      // while the slot is still held and gamma is refused. Only alpha's slot
      // stays held (its fetch never settles).
      await untilInFlight(db, fakeEnv, 1)

      // Gamma may now start (one free slot); a fourth refresh still cannot.
      const fifth = searchSemanticIssues(
        db,
        fakeEnv,
        owners[2].actor,
        "login",
        { fetchImpl },
      )
      const sixth = searchSemanticIssues(
        db,
        fakeEnv,
        owners[3].actor,
        "login",
        { fetchImpl },
      )
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 3)
      expect(await fifth).toHaveLength(1) // the gamma row, from the rescan
      expect(await sixth).toEqual([])
      expect(
        documentCalls(calls)
          .map((call) => call.input.join(" "))
          .sort(),
      ).toEqual([
        "title: alpha login authentication | text: ",
        "title: beta login authentication | text: ",
        "title: gamma login authentication | text: ",
      ])
      // The alpha slot is still held (its fetch never settled), so no
      // timer is pending and nothing else may be in flight.
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stopClock()
    }
  })

  // ---- production identity: distinct real handles, env.DATABASE_URL ---
  // The Node/EdgeR provider builds a fresh libSQL client per request
  // (`client.libsql.ts`), so the dedupe and the per-database cap can only
  // come from the shared `env.DATABASE_URL` string. These tests use
  // distinct real sqlite handles over a disposable file database (never a
  // shared raw handle, never `:memory:`) with an explicit synthetic URL.

  test("distinct real handles of the same file share one refresh through the DATABASE_URL identity", async () => {
    const stopClock = fakeClock()
    const dir = mkdtempSync(join(tmpdir(), "cinzel-embedding-"))
    try {
      const dbPath = join(dir, "same-file.db")
      const url = pathToFileURL(dbPath).href
      const envUrl: AppEnv = { ...fakeEnv, DATABASE_URL: url }
      const first = createFileDb(dbPath)
      const second = createFileDb(dbPath, { skipMigrations: true })
      try {
        const owner = await seedOwner(first.db)
        const created = await createIssue(first.db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title: "Tela de login com autenticação por e-mail",
        })
        // Two distinct clients of the same file: the client objects
        // differ, so only the shared DATABASE_URL may dedupe them.
        const { calls, fetchImpl } = gatewayStub((call) =>
          call.promptName === "document"
            ? slowDocumentPlan(call)
            : Promise.resolve(
                unitEmbeddingResponse(call.input, call.dimensions),
              ),
        )
        const fromFirst = searchSemanticIssues(
          first.db,
          envUrl,
          owner.actor,
          "Tela de login",
          { fetchImpl },
        )
        const fromSecond = searchSemanticIssues(
          second.db,
          envUrl,
          owner.actor,
          "Tela de login",
          { fetchImpl },
        )
        await drain()
        await untilCalls(calls, (c) => documentCalls(c).length === 1)
        await vi.advanceTimersByTimeAsync(800)
        await drain()
        expect(await fromFirst).toEqual([])
        expect(await fromSecond).toEqual([])
        await vi.advanceTimersByTimeAsync(400) // 1.2 s: the refresh lands
        await drain()
        // One refresh served both requests: a single wire call carrying
        // the single due row, and both reads settled empty at the deadline.
        const docs = documentCalls(calls)
        expect(docs).toHaveLength(1)
        expect(docs[0]?.input).toHaveLength(1)
        // The row the first handle's refresh wrote is visible from the
        // second, distinct handle.
        expect(
          await second.db
            .select({ targetId: schema.embedding.targetId })
            .from(schema.embedding),
        ).toEqual([{ targetId: created.id }])
        // And the second handle serves the hit it just indexed.
        const again = searchSemanticIssues(
          second.db,
          envUrl,
          owner.actor,
          "Tela de login",
          { fetchImpl },
        )
        await drain()
        const hits = await again
        expect(hits.map((hit) => hit.id)).toEqual([created.id])
        expect(hits[0]?.score).toBeGreaterThan(SEMANTIC_SEARCH_MIN)
        // The index is warm: still one document call in total.
        expect(documentCalls(calls)).toHaveLength(1)
      } finally {
        first.close()
        second.close()
      }
    } finally {
      rmSync(dir, { force: true, recursive: true })
      stopClock()
    }
  })

  test("the per-URL cap holds across distinct client objects, and an ignored abort holds the slot", async () => {
    const stopClock = fakeClock()
    const dir = mkdtempSync(join(tmpdir(), "cinzel-embedding-"))
    try {
      const dbPath = join(dir, "cap.db")
      const envUrl: AppEnv = {
        ...fakeEnv,
        DATABASE_URL: pathToFileURL(dbPath).href,
      }
      const handles = [
        createFileDb(dbPath),
        createFileDb(dbPath, { skipMigrations: true }),
        createFileDb(dbPath, { skipMigrations: true }),
        createFileDb(dbPath, { skipMigrations: true }),
      ]
      try {
        const owners = [
          await seedOwner(handles[0].db),
          await seedOwner(handles[1].db),
          await seedOwner(handles[2].db),
          await seedOwner(handles[3].db),
        ]
        const markers = ["alpha", "beta", "gamma", "delta"]
        const issues: Awaited<ReturnType<typeof createIssue>>[] = []
        for (let i = 0; i < owners.length; i += 1) {
          const owner = owners[i]
          issues.push(
            await createIssue(handles[i].db, {
              actor: owner.actor,
              teamId: owner.teamId,
              title: `${markers[i]} login authentication`,
            }),
          )
        }
        const { calls, fetchImpl } = gatewayStub((call) => {
          if (call.promptName !== "document") {
            return Promise.resolve(
              unitEmbeddingResponse(call.input, call.dimensions),
            )
          }
          const content = call.input.join(" ")
          // alpha: never settles and ignores the abort; beta: settles at
          // 1.5 s; the rest answer at once.
          if (content.includes("alpha")) {
            return new Promise<Response>(() => {})
          }
          if (content.includes("beta")) {
            return new Promise<Response>((resolve) =>
              setTimeout(
                () =>
                  resolve(unitEmbeddingResponse(call.input, call.dimensions)),
                1_500,
              ),
            )
          }
          return Promise.resolve(
            unitEmbeddingResponse(call.input, call.dimensions),
          )
        })

        // Four requests, four distinct client objects, one shared URL.
        const first = searchSemanticIssues(
          handles[0].db,
          envUrl,
          owners[0].actor,
          "login",
          { fetchImpl },
        )
        const second = searchSemanticIssues(
          handles[1].db,
          envUrl,
          owners[1].actor,
          "login",
          { fetchImpl },
        )
        await drain()
        // Both admissible refreshes reached the wire.
        await untilCalls(calls, (c) => documentCalls(c).length === 2)
        // The per-URL capacity (2) is now full: these must not start a
        // refresh, even though their client objects are new.
        const third = searchSemanticIssues(
          handles[2].db,
          envUrl,
          owners[2].actor,
          "login",
          { fetchImpl },
        )
        const fourth = searchSemanticIssues(
          handles[3].db,
          envUrl,
          owners[3].actor,
          "login",
          { fetchImpl },
        )
        await vi.advanceTimersByTimeAsync(800)
        await drain()
        expect(await first).toEqual([])
        expect(await second).toEqual([])
        expect(await third).toEqual([])
        expect(await fourth).toEqual([])
        // Wire: exactly the two admissible refreshes; gamma/delta never
        // started, even though their query deadlines tripped.
        expect(
          documentCalls(calls)
            .map((call) => call.input.join(" "))
            .sort(),
        ).toEqual([
          "title: alpha login authentication | text: ",
          "title: beta login authentication | text: ",
        ])
        // 1.5 s: beta settles and its row is readable from the fourth
        // handle; the stuck alpha wrote nothing.
        await vi.advanceTimersByTimeAsync(700)
        await drain()
        // Beta's settle (the row write and the slot release) still runs on
        // the real event loop after the fake-clock advance: one drain can
        // be too few on a loaded runner. Wait for it, bounded by wall time,
        // before reading the row and before fifth/sixth — their admission
        // needs only alpha's stuck slot held; while beta's slot lingers the
        // cap is full, gamma is refused, and the wire call it must record
        // never comes.
        await untilInFlight(handles[0].db, envUrl, 1)
        expect(
          await handles[3].db
            .select({ targetId: schema.embedding.targetId })
            .from(schema.embedding),
        ).toEqual([{ targetId: issues[1].id }])

        // The alpha refresh's 10 s budget abort fires and is ignored: its
        // slot stays held because the real work never settled.
        await vi.advanceTimersByTimeAsync(9_300)
        await drain()

        // Gamma may now start (one free slot); a fourth refresh still
        // cannot.
        const fifth = searchSemanticIssues(
          handles[2].db,
          envUrl,
          owners[2].actor,
          "login",
          { fetchImpl },
        )
        const sixth = searchSemanticIssues(
          handles[3].db,
          envUrl,
          owners[3].actor,
          "login",
          { fetchImpl },
        )
        await drain()
        await untilCalls(calls, (c) => documentCalls(c).length === 3)
        expect(await fifth).toHaveLength(1) // the gamma row, from the rescan
        expect(await sixth).toEqual([])
        expect(
          documentCalls(calls)
            .map((call) => call.input.join(" "))
            .sort(),
        ).toEqual([
          "title: alpha login authentication | text: ",
          "title: beta login authentication | text: ",
          "title: gamma login authentication | text: ",
        ])
        // The gamma row landed through a distinct client object and is
        // readable from the fourth handle; delta never started a refresh.
        expect(
          (
            await handles[3].db
              .select({ targetId: schema.embedding.targetId })
              .from(schema.embedding)
          )
            .map((row) => row.targetId)
            .sort(),
        ).toEqual([issues[1].id, issues[2].id].sort())
        // The alpha slot is still held (its fetch never settled), so no
        // timer is pending and nothing else may be in flight.
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        for (const handle of handles) handle.close()
      }
    } finally {
      rmSync(dir, { force: true, recursive: true })
      stopClock()
    }
  })

  test("different explicit DATABASE_URLs isolate data and capacity", async () => {
    const stopClock = fakeClock()
    const dir = mkdtempSync(join(tmpdir(), "cinzel-embedding-"))
    try {
      const pathA = join(dir, "url-a.db")
      const pathB = join(dir, "url-b.db")
      const envA: AppEnv = {
        ...fakeEnv,
        DATABASE_URL: pathToFileURL(pathA).href,
      }
      const envB: AppEnv = {
        ...fakeEnv,
        DATABASE_URL: pathToFileURL(pathB).href,
      }
      const a1 = createFileDb(pathA)
      const a2 = createFileDb(pathA, { skipMigrations: true })
      const b1 = createFileDb(pathB)
      try {
        const ownerA1 = await seedOwner(a1.db)
        const ownerA2 = await seedOwner(a2.db)
        const ownerB = await seedOwner(b1.db)
        const _alpha = await createIssue(a1.db, {
          actor: ownerA1.actor,
          teamId: ownerA1.teamId,
          title: "alpha login authentication",
        })
        const beta = await createIssue(a2.db, {
          actor: ownerA2.actor,
          teamId: ownerA2.teamId,
          title: "beta login authentication",
        })
        const gamma = await createIssue(b1.db, {
          actor: ownerB.actor,
          teamId: ownerB.teamId,
          title: "gamma login authentication",
        })
        const { calls, fetchImpl } = gatewayStub((call) => {
          if (call.promptName !== "document") {
            return Promise.resolve(
              unitEmbeddingResponse(call.input, call.dimensions),
            )
          }
          const content = call.input.join(" ")
          // alpha: never settles and ignores the abort, holding URL A's
          // second slot; beta: settles at 1.2 s; gamma: answers at once.
          if (content.includes("alpha")) {
            return new Promise<Response>(() => {})
          }
          if (content.includes("beta")) {
            return new Promise<Response>((resolve) =>
              setTimeout(
                () =>
                  resolve(unitEmbeddingResponse(call.input, call.dimensions)),
                1_200,
              ),
            )
          }
          return Promise.resolve(
            unitEmbeddingResponse(call.input, call.dimensions),
          )
        })
        const aFirst = searchSemanticIssues(
          a1.db,
          envA,
          ownerA1.actor,
          "login",
          {
            fetchImpl,
          },
        )
        const aSecond = searchSemanticIssues(
          a2.db,
          envA,
          ownerA2.actor,
          "login",
          {
            fetchImpl,
          },
        )
        await drain()
        // URL A's per-URL capacity (2) is now full.
        await untilCalls(calls, (c) => documentCalls(c).length === 2)
        // URL B keeps its own state and its own capacity: its refresh
        // starts even though URL A is at the cap.
        const bFirst = searchSemanticIssues(
          b1.db,
          envB,
          ownerB.actor,
          "login",
          {
            fetchImpl,
          },
        )
        await drain()
        await untilCalls(calls, (c) => documentCalls(c).length === 3)
        // URL B's refresh settles on the real event loop (the row write and
        // the slot release): wait for it, bounded by wall time, before
        // tripping the query deadline — on a loaded runner the 800 ms
        // deadline can win the race and bFirst settles empty.
        await untilInFlight(b1.db, envB, 0)
        await vi.advanceTimersByTimeAsync(800)
        await drain()
        expect(await aFirst).toEqual([])
        expect(await aSecond).toEqual([])
        // URL B's refresh settled inside the deadline: its search's
        // rescan found the row it wrote in its own file.
        expect((await bFirst).map((hit) => hit.id)).toEqual([gamma.id])
        // Three refreshes, one per workspace: nothing crossed the URLs.
        const docs = documentCalls(calls)
        expect(docs).toHaveLength(3)
        const joined = docs.map((call) => call.input.join(" "))
        expect(
          joined.some(
            (content) => content.includes("alpha") && !content.includes("beta"),
          ),
        ).toBe(true)
        expect(
          joined.some(
            (content) => content.includes("beta") && !content.includes("alpha"),
          ),
        ).toBe(true)
        expect(
          joined.some(
            (content) =>
              content.includes("gamma") && !content.includes("alpha"),
          ),
        ).toBe(true)
        // 1.2 s: beta's row landed in file A; each file holds only its
        // own rows. Beta's settle (the slot release) still runs on the real
        // event loop after the fake-clock advance: wait for it before
        // reading the row it wrote.
        await vi.advanceTimersByTimeAsync(400)
        await drain()
        await untilInFlight(a1.db, envA, 1)
        expect(
          (
            await a2.db
              .select({ targetId: schema.embedding.targetId })
              .from(schema.embedding)
          ).map((row) => row.targetId),
        ).toEqual([beta.id])
        expect(
          (
            await b1.db
              .select({ targetId: schema.embedding.targetId })
              .from(schema.embedding)
          ).map((row) => row.targetId),
        ).toEqual([gamma.id])
      } finally {
        a1.close()
        a2.close()
        b1.close()
      }
    } finally {
      rmSync(dir, { force: true, recursive: true })
      stopClock()
    }
  })

  // ---- DJA-182: hash obsolescence and the recalibrated floors ---------

  // A row indexed with the old content format (no task prefixes) keeps a
  // hash the new format can never reproduce: the refresh must consider it
  // obsolete even when the target row never moved (the production shape:
  // the prefix format changed, the content did not), re-embed it, and the
  // old vector keeps serving in the meantime.
  test("an old-format row (hash without the task prefix) is re-embedded by the refresh and serves in the meantime", async () => {
    const stopClock = fakeClock()
    try {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const description = "Tela de login com autenticação por e-mail."
      const created = await createIssue(db, {
        actor: owner.actor,
        description,
        teamId: owner.teamId,
        title: "Tela de login",
      })
      // The row exactly as the old format indexed it: `title\nbody`
      // hashed, a unit vector, written after the target's last update —
      // so only the hash mismatch can mark it due (an updatedAt drift
      // alone would not explain the re-embed).
      const oldHash = await contentHash(`Tela de login\n${description}`)
      const [row] = await db
        .select({ updatedAt: schema.issue.updatedAt })
        .from(schema.issue)
        .where(eq(schema.issue.id, created.id))
      if (!row) throw new Error("issue row missing")
      const oldVector = Array.from({ length: 256 }, (_unused, i) =>
        i === 0 ? 1 : 0,
      )
      await db.insert(schema.embedding).values({
        contentHash: oldHash,
        dimensions: 256,
        id: crypto.randomUUID(),
        // The default model of `fakeEnv` (AI_EMBEDDINGS_MODEL unset).
        model: "embeddinggemma-300m",
        targetId: created.id,
        targetType: "issue",
        updatedAt: new Date(row.updatedAt.getTime() + 1_000),
        vector: float32ToBlob(
          Float32Array.from(oldVector),
        ) as unknown as Buffer,
        workspaceId: owner.workspaceId,
      })

      const { calls, fetchImpl } = gatewayStub((call) =>
        call.promptName === "document"
          ? slowDocumentPlan(call)
          : Promise.resolve(unitEmbeddingResponse(call.input, call.dimensions)),
      )
      const search = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login",
        { fetchImpl },
      )
      await drain()
      await untilCalls(calls, (c) => documentCalls(c).length === 1)
      // The refresh's wire call is in flight (the 1.2 s answer is
      // pending) and the search already settles: the old row keeps
      // serving while the refresh re-embeds it.
      const hits = await search
      expect(hits.map((hit) => hit.id)).toEqual([created.id])
      expect(hits[0]?.score).toBeGreaterThan(SEMANTIC_SEARCH_MIN)
      expect(
        await db
          .select({ contentHash: schema.embedding.contentHash })
          .from(schema.embedding),
      ).toEqual([{ contentHash: oldHash }])

      // The 1.2 s answer lands: one document call carrying the
      // task-prefixed content, and the stored hash is the new format's.
      await vi.advanceTimersByTimeAsync(1_200)
      await drain()
      expect(documentCalls(calls)).toHaveLength(1)
      expect(documentCalls(calls)[0]?.input).toEqual([
        `title: Tela de login | text: ${description}`,
      ])
      const newHash = await contentHash(
        contentFor({ description, title: "Tela de login" }),
      )
      expect(newHash).not.toBe(oldHash)
      expect(
        await db
          .select({ contentHash: schema.embedding.contentHash })
          .from(schema.embedding),
      ).toEqual([{ contentHash: newHash }])

      // And it keeps serving after the swap.
      const again = searchSemanticIssues(
        db,
        fakeEnv,
        owner.actor,
        "Tela de login",
        { fetchImpl },
      )
      await drain()
      expect((await again).map((hit) => hit.id)).toEqual([created.id])
      // The refresh's 10 s budget timer died with the work (including the
      // no-op sweep tail of the changed phase).
      for (let i = 0; i < 500 && vi.getTimerCount() > 0; i += 1) {
        await drain()
      }
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stopClock()
    }
  })

  // The fake provider is deterministic, so each floor is proven with a
  // pair measured on it (task prefixes included): one row above the floor
  // and one below. The old shared floor (0.5) and a swap of the two
  // floors fail the assertions below.
  test("semantic search uses SEMANTIC_SEARCH_MIN: the 0.40 hit stays and the 0.15 row drops", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // Measured 0.4009 against the query below: above the search floor
    // (0.35) and below the old shared floor (0.5) / duplicate floor (0.52).
    const above = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Cache layer fix for the sidebar",
    })
    // Measured 0.1508 against the query below: below the search floor.
    const below = await createIssue(db, {
      actor: owner.actor,
      description: "Relatório de despesas do trimestre.",
      teamId: owner.teamId,
      title: "Relatório de despesas",
    })
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 8 })
    const hits = await searchSemanticIssues(
      db,
      fakeEnv,
      owner.actor,
      "the cache layer",
    )
    expect(hits.map((hit) => hit.id)).toEqual([above.id])
    expect(hits.some((hit) => hit.id === below.id)).toBe(false)
    // The hit sits in the measured band: above the recalibrated floor,
    // below the old one — only the new floor admits it.
    expect(hits[0]?.score).toBeGreaterThan(SEMANTIC_SEARCH_MIN)
    expect(hits[0]?.score).toBeLessThan(0.5)
  })

  test("duplicate detection uses SEMANTIC_DUPLICATE_MIN: the 0.57 paraphrase stays and the 0.51 related row drops", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // Measured 0.5685 against the query below: a paraphrase above the
    // duplicate floor (0.52).
    const above = await createIssue(db, {
      actor: owner.actor,
      description: "Fluxo de login com autenticação por e-mail.",
      teamId: owner.teamId,
      title: "Fluxo de login",
    })
    // Measured 0.5143 against the query below: related, above the old
    // shared floor (0.5) but below the duplicate floor (0.52) — only the
    // recalibrated floor keeps the composer from warning on it.
    const below = await createIssue(db, {
      actor: owner.actor,
      description:
        "Fluxo de login com autenticação por e-mail, e a reautenticação da sessão expirada.",
      teamId: owner.teamId,
      title: "Fluxo de login",
    })
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor, { limit: 8 })
    const hits = await findSimilarIssues(
      db,
      fakeEnv,
      owner.actor,
      "Tela de login com autenticação por e-mail",
    )
    expect(hits.map((hit) => hit.id)).toEqual([above.id])
    expect(hits.some((hit) => hit.id === below.id)).toBe(false)
    // The kept hit sits above the recalibrated floor; the dropped row
    // would have been admitted by the old shared floor (0.5), so only
    // 0.52 separates them.
    expect(hits[0]?.score).toBeGreaterThan(SEMANTIC_DUPLICATE_MIN)
  })
})

describe("lazy refresh: full sweep once, then only recent changes", () => {
  test("after a clean full sweep the lazy refresh skips untouched rows and still re-embeds an edited target", async () => {
    // Pinned clock: creation, the full sweep and the lazy refresh run at
    // defined instants, so the untouched row is strictly older than the
    // vector write time — a recent sweep cannot reach it and only a full
    // sweep sees it (CIN-127: a tie would make it a candidate).
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const createdAt = new Date("2026-11-29T10:00:00.000Z")
      const sweepAt = new Date("2026-11-29T10:00:01.000Z")
      vi.setSystemTime(createdAt)
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const description = "Tela de login com autenticação por e-mail."
      const created = await createIssue(db, {
        actor: owner.actor,
        description,
        teamId: owner.teamId,
        title: "Tela de login",
      })
      const currentHash = await contentHash(
        contentFor({ description, title: "Tela de login" }),
      )
      const storedHash = async () =>
        (
          await db
            .select({ contentHash: schema.embedding.contentHash })
            .from(schema.embedding)
            .where(eq(schema.embedding.targetId, created.id))
        )[0]?.contentHash
      // `searchRelatedTargets` awaits the shared lazy refresh, so each call
      // below settles one refresh. The sweep runs one second past the
      // creation instant, so the row is strictly older than its vector.
      // First: the full sweep embeds the missing row. Second: a full sweep
      // with nothing to do marks the key swept.
      vi.setSystemTime(sweepAt)
      await searchRelatedTargets(db, fakeEnv, owner.actor, "login")
      expect(await storedHash()).toBe(currentHash)
      await searchRelatedTargets(db, fakeEnv, owner.actor, "login")

      // A stale hash on a target that did not move: only a full sweep would
      // see it, and this process already swept the workspace clean.
      await db
        .update(schema.embedding)
        .set({ contentHash: "stale" })
        .where(eq(schema.embedding.targetId, created.id))
      await searchRelatedTargets(db, fakeEnv, owner.actor, "login")
      expect(await storedHash()).toBe("stale")

      // A target that moves past its vector is still re-embedded.
      const [vector] = await db
        .select({ updatedAt: schema.embedding.updatedAt })
        .from(schema.embedding)
        .where(eq(schema.embedding.targetId, created.id))
      if (!vector) throw new Error("embedding row missing")
      await db
        .update(schema.issue)
        .set({ updatedAt: new Date(vector.updatedAt.getTime() + 1_000) })
        .where(eq(schema.issue.id, created.id))
      await searchRelatedTargets(db, fakeEnv, owner.actor, "login")
      expect(await storedHash()).toBe(currentHash)
    } finally {
      vi.useRealTimers()
    }
  })

  test("a fresh database state sweeps fully again and reaches the stale row", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const description = "Tela de login com autenticação por e-mail."
    const created = await createIssue(db, {
      actor: owner.actor,
      description,
      teamId: owner.teamId,
      title: "Tela de login",
    })
    // An explicit (non-lazy) refresh defaults to the full sweep.
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor)
    await db
      .update(schema.embedding)
      .set({ contentHash: "stale" })
      .where(eq(schema.embedding.targetId, created.id))
    await refreshWorkspaceEmbeddings(db, fakeEnv, owner.actor)
    const [row] = await db
      .select({ contentHash: schema.embedding.contentHash })
      .from(schema.embedding)
      .where(eq(schema.embedding.targetId, created.id))
    expect(row?.contentHash).toBe(
      await contentHash(contentFor({ description, title: "Tela de login" })),
    )
  })
})
