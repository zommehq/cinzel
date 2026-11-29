import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { expect, test } from "vitest"
import { contentHash } from "@/server/ai/embeddings"
import { refreshWorkspaceEmbeddings } from "@/server/commands/embedding"
import { createIssue, updateIssueContent } from "@/server/commands/issue"
import { embedding, issue } from "@/server/db/schema"
import { createFileDb, seedOwner } from "@/server/test/memory-db"

function dryRun(
  directory: string,
  path: string,
  workspaceId: string,
  providerEnv: NodeJS.ProcessEnv,
) {
  const result = spawnSync(
    "bun",
    [
      "--no-env-file",
      "scripts/embeddings-backfill.ts",
      "--dry-run",
      "--workspace",
      workspaceId,
    ],
    {
      encoding: "utf8",
      env: {
        ...providerEnv,
        DATABASE_URL: `file:${path}`,
        HOME: directory,
        PATH: process.env.PATH,
        TMPDIR: directory,
        USERPROFILE: directory,
        XDG_CONFIG_HOME: directory,
      },
      timeout: 10_000,
    },
  )
  expect(result.error).toBeUndefined()
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
  return result.stdout.trim()
}

test("o dry-run conta vetores pendentes do modelo certo sem gravar nem chamar o Gateway", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-backfill-"))
  const path = join(directory, "index.db")
  const { close, db } = createFileDb(path)
  try {
    const owner = await seedOwner(db)
    const other = await seedOwner(db)
    const create = (seed: typeof owner, title: string) =>
      createIssue(db, { actor: seed.actor, teamId: seed.teamId, title })
    const current = await create(owner, "Atual")
    const stale = await create(owner, "Desatualizada")
    const legacy = await create(owner, "Outro modelo")
    const trash = await create(owner, "Lixeira")
    await create(other, "Outro workspace")
    await db
      .update(issue)
      .set({ deletedAt: new Date() })
      .where(eq(issue.id, trash.id))

    for (const [target, model, indexedTitle] of [
      [current, "openai/text-embedding-3-small", "Atual"],
      [stale, "openai/text-embedding-3-small", "Antiga"],
      [legacy, "embeddinggemma-300m", "Outro modelo"],
    ] as const) {
      await db.insert(embedding).values({
        contentHash: await contentHash(JSON.stringify(indexedTitle)),
        dimensions: 256,
        id: target.id,
        model,
        targetId: target.id,
        targetType: "issue",
        updatedAt: new Date(),
        vector: Buffer.alloc(256 * 4),
        workspaceId: owner.workspaceId,
      })
    }
    const before = await db.select().from(embedding)
    expect(
      dryRun(directory, path, owner.workspaceId, {
        AI_CHAT_BASE_URL: "https://unreachable.invalid/v1",
        AI_GATEWAY_API_KEY: "fixture-gateway-key",
      }),
    ).toBe("workspaces=1 wouldEmbed=2")
    expect(await db.select().from(embedding)).toEqual(before)
  } finally {
    close()
    rmSync(directory, { force: true, recursive: true })
  }
})

test.each([
  {
    provider: "Gateway",
    providerEnv: {
      AI_GATEWAY_API_KEY: "fixture-gateway-key",
      AI_CHAT_BASE_URL: "https://unreachable.invalid/v1",
    },
    pending: 1,
  },
  {
    provider: "legado",
    providerEnv: { AI_PROVIDER: "fake", ENV: "local" },
    pending: 0,
  },
])(
  "o dry-run acompanha a edição no fim do texto no $provider",
  async ({ providerEnv, pending }) => {
    const directory = mkdtempSync(join(tmpdir(), "cinzel-backfill-"))
    const path = join(directory, "index.db")
    const { close, db } = createFileDb(path)
    try {
      const owner = await seedOwner(db)
      const prefix = "a".repeat(3983)
      const target = await createIssue(db, {
        actor: owner.actor,
        description: `${prefix}OLD`,
        teamId: owner.teamId,
        title: "T",
      })
      const env = {
        APP_URL: "",
        BETTER_AUTH_SECRET: "",
        ENV: "test",
        ...providerEnv,
      }
      const fetchImpl: typeof fetch = async (_url, init) => {
        const { dimensions } = JSON.parse(String(init?.body))
        return Response.json({
          data: [{ index: 0, embedding: Array(dimensions).fill(0.25) }],
        })
      }
      const count = () =>
        dryRun(directory, path, owner.workspaceId, providerEnv)
      expect(
        await refreshWorkspaceEmbeddings(db, env, owner.actor, { fetchImpl }),
      ).toEqual({ embedded: 1, pending: 0 })
      expect(count()).toBe("workspaces=1 wouldEmbed=0")
      const before = await db.select().from(embedding)
      await updateIssueContent(db, {
        actor: owner.actor,
        description: `${prefix}NEW`,
        issueId: target.id,
      })
      expect(count()).toBe(`workspaces=1 wouldEmbed=${pending}`)
      expect(await db.select().from(embedding)).toEqual(before)
    } finally {
      close()
      rmSync(directory, { force: true, recursive: true })
    }
  },
)
