/**
 * Backfills the embeddings index of a whole workspace (or every workspace),
 * paging `refreshWorkspaceEmbeddingsForWorkspace` until a pass embeds
 * nothing. Refuses without an explicit `DATABASE_URL` (the value is never
 * printed), like `db:migrate:libsql`. Resolves Vercel AI Gateway or the
 * legacy provider using the same settings as the application.
 *
 *   bun scripts/embeddings-backfill.ts
 *   bun scripts/embeddings-backfill.ts --workspace <workspaceId>
 *   bun scripts/embeddings-backfill.ts --dry-run [--workspace <workspaceId>]
 */
import { createClient } from "@libsql/client"
import { and, eq, gt, isNull } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import { prepareEmbeddingDocument } from "@/server/ai/embeddings"
import {
  aiNotConfiguredError,
  type EmbeddingsConfig,
  resolveEmbeddingsConfig,
} from "@/server/ai/provider"
import {
  EMBEDDINGS_REFRESH_LIMIT_MAX,
  refreshWorkspaceEmbeddingsForWorkspace,
} from "@/server/commands/embedding"
import type { AppDatabase } from "@/server/commands/types"
import * as schema from "@/server/db/schema"
import type { AppEnv } from "@/server/env"

const MAX_PASSES = 1000
const COUNT_PAGE_SIZE = 512
const USAGE =
  "usage: embeddings-backfill [--dry-run] [--workspace <workspaceId>]"

function envFromProcess(): AppEnv {
  const value = (name: string): string | undefined => {
    const raw = process.env[name]?.trim()
    return raw ? raw : undefined
  }
  return {
    AI_API: value("AI_API"),
    AI_API_KEY: value("AI_API_KEY"),
    AI_BASE_URL: value("AI_BASE_URL"),
    AI_CHAT_BASE_URL: value("AI_CHAT_BASE_URL"),
    AI_GATEWAY_API_KEY: value("AI_GATEWAY_API_KEY"),
    AI_EMBEDDINGS_DIMENSIONS: value("AI_EMBEDDINGS_DIMENSIONS"),
    AI_EMBEDDINGS_MODEL: value("AI_EMBEDDINGS_MODEL"),
    AI_MODEL: value("AI_MODEL"),
    AI_PROVIDER: value("AI_PROVIDER"),
    APP_URL: value("APP_URL") ?? "",
    BETTER_AUTH_SECRET: value("BETTER_AUTH_SECRET") ?? "",
    DATABASE_AUTH_TOKEN: value("DATABASE_AUTH_TOKEN"),
    DATABASE_URL: value("DATABASE_URL"),
    ENV: value("ENV") ?? "production",
    OPENCODE_CINZEL_API_KEY: value("OPENCODE_CINZEL_API_KEY"),
  }
}

async function countDueEmbeddings(
  db: AppDatabase,
  config: NonNullable<EmbeddingsConfig>,
  workspaceId: string,
): Promise<number> {
  const { artifact, embedding, issue } = schema
  let count = 0
  for (const type of ["issue", "artifact"] as const) {
    const targets = type === "issue" ? issue : artifact
    const contentColumn =
      type === "issue" ? issue.description : artifact.bodyMarkdown
    let after: string | undefined
    for (;;) {
      const rows = await db
        .select({
          content: contentColumn,
          dimensions: embedding.dimensions,
          hash: embedding.contentHash,
          id: targets.id,
          title: targets.title,
        })
        .from(targets)
        .leftJoin(
          embedding,
          and(
            eq(embedding.workspaceId, targets.workspaceId),
            eq(embedding.targetType, type),
            eq(embedding.targetId, targets.id),
            eq(embedding.model, config.model),
          ),
        )
        .where(
          and(
            eq(targets.workspaceId, workspaceId),
            isNull(targets.deletedAt),
            after === undefined ? undefined : gt(targets.id, after),
          ),
        )
        .orderBy(targets.id)
        .limit(COUNT_PAGE_SIZE)
      for (const row of rows) {
        if (row.dimensions !== config.dimensions) {
          count += 1
          continue
        }
        const { hash } = await prepareEmbeddingDocument(
          {
            ...(type === "issue"
              ? { description: row.content }
              : { bodyMarkdown: row.content }),
            title: row.title,
          },
          config.gateway,
        )
        if (row.hash !== hash) count += 1
      }
      if (rows.length < COUNT_PAGE_SIZE) break
      after = rows.at(-1)?.id
    }
  }
  return count
}

async function main() {
  const args = process.argv.slice(2)
  let dryRun = false
  let workspaceId: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--dry-run" && !dryRun) {
      dryRun = true
      continue
    }
    const next = args[index + 1]?.trim()
    if (
      args[index] === "--workspace" &&
      workspaceId === undefined &&
      next &&
      !next.startsWith("--")
    ) {
      workspaceId = next
      index += 1
      continue
    }
    console.error(USAGE)
    process.exitCode = 1
    return
  }

  const env = envFromProcess()
  if (!env.DATABASE_URL) {
    throw new Error(
      "DATABASE_URL is required and must be explicit (the value is never printed)",
    )
  }
  const config = resolveEmbeddingsConfig(env)
  if (config === null) throw aiNotConfiguredError()

  const client = createClient({
    authToken: env.DATABASE_AUTH_TOKEN || undefined,
    url: env.DATABASE_URL,
  })
  try {
    const db = drizzle(client, { schema })
    const workspaces =
      workspaceId !== undefined
        ? await db
            .select({ id: schema.workspace.id })
            .from(schema.workspace)
            .where(eq(schema.workspace.id, workspaceId))
        : await db.select({ id: schema.workspace.id }).from(schema.workspace)
    if (workspaceId !== undefined && workspaces.length === 0) {
      throw new Error("workspace not found")
    }

    if (dryRun) {
      let wouldEmbed = 0
      for (const { id } of workspaces) {
        wouldEmbed += await countDueEmbeddings(db, config, id)
      }
      console.log(`workspaces=${workspaces.length} wouldEmbed=${wouldEmbed}`)
      return
    }

    for (const [index, { id }] of workspaces.entries()) {
      for (let pass = 1; ; pass += 1) {
        if (pass > MAX_PASSES) throw new Error("backfill did not converge")
        const result = await refreshWorkspaceEmbeddingsForWorkspace(
          db,
          env,
          id,
          {
            limit: EMBEDDINGS_REFRESH_LIMIT_MAX,
          },
        )
        console.log(
          `workspace=${index + 1} pass=${pass} embedded=${result.embedded} pending=${result.pending}`,
        )
        if (result.embedded === 0 && result.pending === 0) break
      }
    }
  } finally {
    client.close()
  }
}

main().catch(() => {
  console.error("embeddings backfill failed")
  process.exitCode = 1
})
