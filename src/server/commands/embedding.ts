import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm"
import {
  blobToFloat32,
  cosineSimilarity,
  embedTexts,
  float32ToBlob,
  prepareEmbeddingDocument,
  SEMANTIC_DUPLICATE_MIN,
  SEMANTIC_SEARCH_MIN,
  SEMANTIC_TOP_MAX,
} from "@/server/ai/embeddings"
import {
  aiNotConfiguredError,
  resolveEmbeddingsConfig,
} from "@/server/ai/provider"
import { generateId } from "@/server/db/id"
import { artifact, embedding, issue } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"

/** A refresh embeds at most this many rows per call. */
export const EMBEDDINGS_REFRESH_LIMIT_MAX = 64
/**
 * Targets per embeddings request in a refresh pass. Each chunk is written
 * before the next request, so a slow gateway that trips the lazy budget (or
 * a failing request) keeps the vectors already computed: on the production
 * gateway 16 long targets took ~12 s in one request, past the 10 s budget,
 * and the index never advanced.
 */
export const EMBEDDINGS_REFRESH_CHUNK_MAX = 4
/**
 * Content budget of one refresh request, in characters. Gateway time grows
 * with the text, not the target count: on 2026-10-13 four 4,000-character
 * documents took ~11 s in one request (past the 10 s lazy budget, so the
 * artifact index never advanced) and one took ~2.7 s. A chunk closes before
 * the target that would overflow the budget; one target always fits.
 */
export const EMBEDDINGS_REFRESH_CHUNK_CHARS = 4_000
/** Lazy refresh before a semantic read: keep it short and boring. */
export const EMBEDDINGS_LAZY_REFRESH_LIMIT = 16
/**
 * Bounded scan of the per-workspace index (most recently updated first):
 * similarity is computed in TypeScript, so every read stays one cheap,
 * capped query on every runtime.
 */
export const EMBEDDINGS_SCAN_MAX = 1_000
/** Candidate window of one refresh pass: enough to honor the limit. */
const REFRESH_WINDOW_MAX = 512
/** Excerpt length for the AI run context. */
const CONTEXT_EXCERPT_MAX = 160
/**
 * One deadline for the query side of the semantic read (query embedding
 * + index scan, plus at most one wait for the in-flight refresh): a stuck
 * gateway settles into "no hits" instead of hanging the search, and the
 * keyword rows are returned as soon as it trips.
 */
export const SEMANTIC_DEADLINE_MS = 800
/**
 * The lazy refresh's own budget and controller: it runs in parallel with
 * the query embedding, and the query's deadline must never cancel it, so
 * the rows it writes are still readable by the next search.
 */
const EMBEDDINGS_LAZY_REFRESH_DEADLINE_MS = 10_000
/**
 * Hard ceiling of lazy refreshes in flight per database. The budget aborts
 * a stuck fetch, but a slot is only released when the real work settles —
 * so a fetch that ignores the abort cannot spawn unbounded refresh work.
 */
const EMBEDDINGS_LAZY_REFRESH_MAX_IN_FLIGHT = 2

export type EmbeddingTargetType = "issue" | "artifact"

export interface RefreshEmbeddingsResult {
  /** Rows embedded (or re-embedded) by this call. */
  embedded: number
  /** Due rows found but left for a later call (the budget ran out). */
  pending: number
}

function vectorParam(vector: Float32Array): Buffer {
  // The three drivers (better-sqlite3, D1, libSQL) all bind a plain
  // Uint8Array; `Buffer` is drizzle's nominal annotation for blob mode.
  return float32ToBlob(vector) as unknown as Buffer
}

/**
 * Splits a refresh batch into request chunks of at most
 * `EMBEDDINGS_REFRESH_CHUNK_MAX` targets and `EMBEDDINGS_REFRESH_CHUNK_CHARS`
 * characters, in order. A target longer than the budget goes alone.
 */
export function refreshChunks<T extends { content: string }>(
  batch: T[],
): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let chars = 0
  for (const entry of batch) {
    if (
      current.length > 0 &&
      (current.length >= EMBEDDINGS_REFRESH_CHUNK_MAX ||
        chars + entry.content.length > EMBEDDINGS_REFRESH_CHUNK_CHARS)
    ) {
      chunks.push(current)
      current = []
      chars = 0
    }
    current.push(entry)
    chars += entry.content.length
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

type RefreshCandidateRow = {
  content: string | null
  existingDimensions: number | null
  existingHash: string | null
  id: string
  targetUpdatedAt: Date
  title: string
}

/**
 * Bounded, lazy reindex of one workspace. Two phases per target type:
 * missing rows first (no embedding yet — the rows a content-unchanged edit
 * would otherwise keep starving), then rows whose stored vector no longer
 * matches the current content: the content hash (which carries the task-
 * prefix format — DJA-182 — so a format change obsoletes every stored row,
 * even of a target that was not touched since) or the configured
 * dimensions changed. Each phase pages the candidate set by a `(updatedAt,
 * id)` keyset cursor, so rows whose hash did not change cannot occupy the
 * window forever and hide the rows behind them (no revision marker is
 * written: the cursor itself advances past them). At most `limit` rows are
 * embedded per call; the rest are counted as `pending`. Failures
 * propagate: the callers that must never fail a write (the server-fn
 * best-effort refresh) catch them.
 */
export async function refreshWorkspaceEmbeddings(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  options: {
    fetchImpl?: typeof fetch
    limit?: number
    signal?: AbortSignal
  } = {},
): Promise<RefreshEmbeddingsResult> {
  return refreshWorkspaceEmbeddingsForWorkspace(
    db,
    env,
    actor.workspaceId,
    options,
  )
}

export async function refreshWorkspaceEmbeddingsForWorkspace(
  db: AppDatabase,
  env: AppEnv,
  workspaceId: string,
  options: {
    fetchImpl?: typeof fetch
    limit?: number
    signal?: AbortSignal
    /**
     * `full` (default) re-hashes every stored vector; `recent` only the rows
     * whose target moved past the vector or whose dimensions differ — the
     * lazy refresh's steady state once a full sweep came back clean.
     */
    sweep?: "full" | "recent"
  } = {},
): Promise<RefreshEmbeddingsResult> {
  const config = resolveEmbeddingsConfig(env)
  if (config === null) throw aiNotConfiguredError()
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? EMBEDDINGS_REFRESH_LIMIT_MAX)),
    EMBEDDINGS_REFRESH_LIMIT_MAX,
  )
  const window = Math.min(REFRESH_WINDOW_MAX, limit * 4)
  const now = new Date()
  let embedded = 0
  let pending = 0

  for (const targetType of ["issue", "artifact"] as const) {
    if (embedded >= limit) break
    // Trash is restorable: the row stays out of the index scan (and of every
    // semantic read) without being deleted.
    const trashColumn =
      targetType === "issue" ? issue.deletedAt : artifact.deletedAt
    const updatedAtColumn =
      targetType === "issue" ? issue.updatedAt : artifact.updatedAt
    const idColumn = targetType === "issue" ? issue.id : artifact.id
    const targetTable = targetType === "issue" ? issue : artifact
    const contentColumn =
      targetType === "issue" ? issue.description : artifact.bodyMarkdown
    const titleColumn = targetType === "issue" ? issue.title : artifact.title

    // `missing`: no embedding row at all. `changed`, full sweep: every row
    // with a stored vector is a candidate — the hash (and dimensions) check
    // below is the truth, and it must run even when the target row did not
    // move past the vector's write time (a hash-format change, like the
    // DJA-182 task prefixes, obsoletes rows of untouched targets). The
    // keyset cursor sweeps the whole index, skipping the no-ops, so the
    // pass terminates and every obsolete row is reached gradually. Recent
    // sweep: targets that moved past the vector or tied its write time, or
    // a vector of another dimension count. A tie is a candidate whose
    // content the hash check below still arbitrates — a target whose
    // content matches the stored vector is not re-embedded.
    for (const phase of ["missing", "changed"] as const) {
      let cursor: { id: string; updatedAt: number } | null = null
      for (;;) {
        if (embedded >= limit) break
        const rows: RefreshCandidateRow[] = await db
          .select({
            content: contentColumn,
            existingDimensions: embedding.dimensions,
            existingHash: embedding.contentHash,
            id: idColumn,
            targetUpdatedAt: updatedAtColumn,
            title: titleColumn,
          })
          .from(targetTable)
          .leftJoin(
            embedding,
            and(
              eq(embedding.workspaceId, targetTable.workspaceId),
              eq(embedding.targetType, targetType),
              eq(embedding.targetId, idColumn),
              eq(embedding.model, config.model),
            ),
          )
          .where(
            and(
              eq(targetTable.workspaceId, workspaceId),
              isNull(trashColumn),
              phase === "missing"
                ? isNull(embedding.id)
                : options.sweep === "recent"
                  ? and(
                      isNotNull(embedding.id),
                      or(
                        sql`${updatedAtColumn} >= ${embedding.updatedAt}`,
                        sql`${embedding.dimensions} <> ${config.dimensions}`,
                      ),
                    )
                  : isNotNull(embedding.id),
              // Keyset page: strictly past the previous page's last row. The
              // whole OR is parenthesized: unwrapped, its second branch would
              // escape the workspace/trash/phase conditions above.
              cursor
                ? sql`(${updatedAtColumn} < ${cursor.updatedAt} OR (${updatedAtColumn} = ${cursor.updatedAt} AND ${idColumn} > ${cursor.id}))`
                : undefined,
            ),
          )
          .orderBy(desc(updatedAtColumn), asc(idColumn))
          .limit(window)

        const last = rows[rows.length - 1]
        if (!last) break
        const due: {
          content: string
          hash: string
          id: string
        }[] = []
        for (const row of rows) {
          const document = {
            ...(targetType === "issue"
              ? { description: row.content }
              : { bodyMarkdown: row.content }),
            title: row.title,
          }
          const { content, hash } = await prepareEmbeddingDocument(
            document,
            config.gateway,
          )
          // The content-hash check is the truth; a stored vector of another
          // dimension count is due even when the hash still matches.
          if (
            phase === "changed" &&
            row.existingHash === hash &&
            row.existingDimensions === config.dimensions
          ) {
            continue
          }
          due.push({
            content,
            hash,
            id: row.id,
          })
        }
        // The cursor moves past every row of the page — including the
        // no-op ones — so a page full of unchanged rows cannot stall the
        // pass: the next page is strictly newer-free of them.
        cursor = { id: last.id, updatedAt: last.targetUpdatedAt.getTime() }
        if (due.length === 0) continue
        const batch = due.slice(0, limit - embedded)
        pending = due.length - batch.length
        for (const chunk of refreshChunks(batch)) {
          const vectors = await embedTexts(
            env,
            chunk.map((entry) => entry.content),
            "document",
            { fetchImpl: options.fetchImpl, signal: options.signal },
          )
          for (let index = 0; index < chunk.length; index += 1) {
            const entry = chunk[index]
            const vector = vectors[index]
            if (!entry || !vector || vector.length !== config.dimensions) {
              throw new Error("embedding vector has the wrong dimensions")
            }
            const value = {
              contentHash: entry.hash,
              dimensions: vector.length,
              id: generateId(),
              model: config.model,
              targetId: entry.id,
              targetType,
              updatedAt: now,
              vector: vectorParam(vector),
              workspaceId,
            }
            await db
              .insert(embedding)
              .values(value)
              .onConflictDoUpdate({
                set: {
                  contentHash: entry.hash,
                  dimensions: vector.length,
                  updatedAt: now,
                  vector: value.vector,
                },
                target: [
                  embedding.workspaceId,
                  embedding.targetType,
                  embedding.targetId,
                  embedding.model,
                ],
              })
          }
          embedded += chunk.length
        }
        if (pending > 0) break
      }
    }
  }

  return { embedded, pending }
}

export interface SemanticIssueHit {
  id: string
  key: string
  score: number
  title: string
}

export interface SemanticSearchOptions {
  /** Fetch stub for tests (same seam as `embedTexts`' `fetchImpl`). */
  fetchImpl?: typeof fetch
  /** Targets to keep out of the hits (the run's own context target). */
  excludeIds?: readonly string[]
  limit?: number
  /** Only issues not in a closed state (duplicate detection). */
  openOnly?: boolean
  threshold?: number
}

interface LazyRefreshState {
  /** In-flight refresh per workspace+model+dimensions+baseURL. */
  entries: Map<string, Promise<RefreshEmbeddingsResult | null>>
  /** In-flight refreshes of this database, whatever the key. */
  inFlight: number
  /**
   * Keys whose full sweep came back clean in this process: their next lazy
   * refreshes only look at recently changed targets. A new process (a new
   * deploy, so a possible new hash format) sweeps once again.
   */
  swept: Set<string>
}

const lazyRefreshByDatabaseUrl = new Map<string, LazyRefreshState>()
const lazyRefreshByDatabase = new WeakMap<object, LazyRefreshState>()

function newLazyRefreshState(): LazyRefreshState {
  return { entries: new Map(), inFlight: 0, swept: new Set() }
}

/**
 * Identity of the database the refresh state must never cross:
 * - Node/EdgeR: different clients of the same DATABASE_URL are the same
 *   database, so the URL is the identity;
 * - Cloudflare: the stable D1 binding (`$client`) is the identity;
 * - tests/in-memory (no URL, no binding): the underlying client object —
 *   two drizzle handles over the same sqlite share it — with the drizzle
 *   instance itself as the last resort. The identity is kept in process
 *   memory only and never logged: the URL may carry a credential.
 */
function lazyRefreshState(db: AppDatabase, env: AppEnv): LazyRefreshState {
  const url = env.DATABASE_URL
  if (typeof url === "string" && url.length > 0) {
    let state = lazyRefreshByDatabaseUrl.get(url)
    if (!state) {
      state = newLazyRefreshState()
      lazyRefreshByDatabaseUrl.set(url, state)
    }
    return state
  }
  const client = (db as { $client?: unknown }).$client
  const identity: object =
    typeof client === "object" || typeof client === "function"
      ? (client as object)
      : db
  let state = lazyRefreshByDatabase.get(identity)
  if (!state) {
    state = newLazyRefreshState()
    lazyRefreshByDatabase.set(identity, state)
  }
  return state
}

/**
 * How many lazy refreshes still hold a slot on this database (their real
 * work has not settled). For tests and diagnostics: it reserves and
 * releases nothing and starts no work; the first read of a database only
 * creates its empty state, as `beginLazyRefresh` would. The embedding rows
 * a refresh writes exist before its slot is released, so they cannot tell
 * that the refresh settled.
 */
export function lazyRefreshInFlightFor(db: AppDatabase, env: AppEnv): number {
  return lazyRefreshState(db, env).inFlight
}

/**
 * The best-effort lazy refresh of one semantic read: deduplicated per
 * process and database. Concurrent searches of the same workspace, model,
 * dimensions and base URL share the in-flight refresh, and at most
 * `EMBEDDINGS_LAZY_REFRESH_MAX_IN_FLIGHT` lazy refreshes run per database.
 * The refresh keeps its own `AbortSignal` and its own 10 s budget, so the
 * query deadline never cancels it. Failures are captured as a constant
 * message (never the provider's body, the query or any credential) and the
 * promise resolves to `null`, so callers never see the refresh reject. The
 * slot and the timer only die when the real work settles. Returns `null`
 * when nothing is in flight for this key and the capacity is full: the
 * read then scans the index as it stands. The first refresh of a key in
 * this process sweeps the whole index (the hash check reaches rows of an
 * older format); once a sweep finds nothing to do, the later ones only
 * re-hash recently changed targets, so a steady ⌘K search does not re-read
 * every body.
 */
function beginLazyRefresh(
  db: AppDatabase,
  env: AppEnv,
  workspaceId: string,
  fetchImpl: typeof fetch | undefined,
): Promise<RefreshEmbeddingsResult | null> | null {
  const config = resolveEmbeddingsConfig(env)
  if (config === null) return null
  const state = lazyRefreshState(db, env)
  const key = [
    workspaceId,
    config.model,
    config.dimensions,
    config.baseURL,
  ].join("|")
  const existing = state.entries.get(key)
  if (existing) return existing
  if (state.inFlight >= EMBEDDINGS_LAZY_REFRESH_MAX_IN_FLIGHT) return null
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    EMBEDDINGS_LAZY_REFRESH_DEADLINE_MS,
  )
  const sweep = state.swept.has(key) ? "recent" : "full"
  const work = refreshWorkspaceEmbeddingsForWorkspace(db, env, workspaceId, {
    fetchImpl,
    limit: EMBEDDINGS_LAZY_REFRESH_LIMIT,
    signal: controller.signal,
    sweep,
  })
    .then((result) => {
      if (sweep === "full" && result.embedded === 0 && result.pending === 0) {
        state.swept.add(key)
      }
      return result
    })
    .catch((): null => {
      // Best effort per process: the failure is captured as a constant
      // message so a stuck or failing gateway slows the index's progress
      // without ever leaking the query or the provider's body.
      console.warn("cinzel semantic refresh failed")
      return null
    })
  const settle = () => {
    // The slot (and the timer) die only when the real work settles: the
    // budget's abort must not release capacity to spawn further work.
    clearTimeout(timer)
    state.entries.delete(key)
    state.inFlight -= 1
  }
  state.entries.set(key, work)
  state.inFlight += 1
  void work.then(settle, settle)
  return work
}

async function loadIndexedIssues(
  db: AppDatabase,
  env: AppEnv,
  workspaceId: string,
  options: SemanticSearchOptions,
) {
  const config = resolveEmbeddingsConfig(env)
  if (config === null) return []
  return db
    .select({
      id: embedding.targetId,
      key: issue.key,
      status: issue.status,
      title: issue.title,
      vector: embedding.vector,
    })
    .from(embedding)
    .innerJoin(
      issue,
      and(
        eq(issue.id, embedding.targetId),
        // The join crosses the move: a corpus that changed workspace
        // (DJA-640) leaves no cross-workspace pair in the read.
        eq(issue.workspaceId, embedding.workspaceId),
      ),
    )
    .where(
      and(
        eq(embedding.workspaceId, workspaceId),
        eq(embedding.targetType, "issue"),
        eq(embedding.model, config.model),
        // Cosine never compares different shapes: a vector stored with
        // another dimension count stays out until the refresh re-embeds it.
        eq(embedding.dimensions, config.dimensions),
        // Trashed and archived issues stay out of every semantic read.
        isNull(issue.deletedAt),
        isNull(issue.archivedAt),
        ...(options.openOnly
          ? [notInArray(issue.status, ["canceled", "done"])]
          : []),
      ),
    )
    .orderBy(desc(issue.updatedAt), asc(issue.id))
    .limit(EMBEDDINGS_SCAN_MAX)
}

async function loadIndexedDocuments(
  db: AppDatabase,
  env: AppEnv,
  workspaceId: string,
) {
  const config = resolveEmbeddingsConfig(env)
  if (config === null) return []
  return db
    .select({
      id: embedding.targetId,
      title: artifact.title,
      vector: embedding.vector,
    })
    .from(embedding)
    .innerJoin(
      artifact,
      and(
        eq(artifact.id, embedding.targetId),
        // Same rule as the issue join: one workspace on both sides.
        eq(artifact.workspaceId, embedding.workspaceId),
      ),
    )
    .where(
      and(
        eq(embedding.workspaceId, workspaceId),
        eq(embedding.targetType, "artifact"),
        eq(embedding.model, config.model),
        eq(embedding.dimensions, config.dimensions),
        // Trashed documents stay out (deleted artifacts have no restore in
        // the command menu; the row is kept for the trash view).
        isNull(artifact.deletedAt),
      ),
    )
    .orderBy(desc(artifact.updatedAt), asc(artifact.id))
    .limit(EMBEDDINGS_SCAN_MAX)
}

export interface SemanticDocumentHit {
  id: string
  score: number
  title: string
}

export interface SemanticSearchResult {
  documents: SemanticDocumentHit[]
  issues: SemanticIssueHit[]
}

/**
 * The single deadline-bound semantic read: one query embedding
 * (`prompt_name: "query"`) started in parallel with the eligible lazy
 * refresh (own budget and controller — see `beginLazyRefresh`), and a
 * cosine scan over the issue and document indexes above the similarity
 * floor. The first scan returns immediately when it has valid hits; only
 * an empty first scan waits for the in-flight refresh — strictly inside
 * the total deadline — and scans once more. When the deadline trips, the
 * read settles with no hits and the query's `AbortSignal` is aborted, but
 * the refresh keeps running on its own budget, so the next search can find
 * the rows it writes. Never fails the caller: no embedding endpoint (or
 * any provider error) means no hits, and a refresh failure does not erase
 * the hot index.
 */
export async function searchSemanticHits(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  q: string,
  options: SemanticSearchOptions & { documentLimit?: number } = {},
): Promise<SemanticSearchResult> {
  const query = q.trim()
  if (!query) return { documents: [], issues: [] }
  if (resolveEmbeddingsConfig(env) === null) {
    return { documents: [], issues: [] }
  }
  const controller = new AbortController()
  // The refresh has its own controller and budget: the query deadline must
  // never cancel it, so the rows it writes survive for the next search.
  const refresh = beginLazyRefresh(
    db,
    env,
    actor.workspaceId,
    options.fetchImpl,
  )
  const work = (async () => {
    const [queryVector] = await embedTexts(env, [query], "query", {
      fetchImpl: options.fetchImpl,
      signal: controller.signal,
    })
    const first = await scoreSemanticHits(
      db,
      env,
      actor.workspaceId,
      queryVector,
      options,
    )
    if (first.issues.length > 0 || first.documents.length > 0) return first
    // Empty first scan: the in-flight refresh may have written exactly the
    // rows the scan missed. Wait for it only inside the deadline and scan
    // once more.
    if (refresh === null) return first
    await refresh
    return scoreSemanticHits(db, env, actor.workspaceId, queryVector, options)
  })()
  // The loser of the race must not become an unhandled rejection, and the
  // timer dies with the work when the work wins.
  work.catch(() => undefined)
  const deadline = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      controller.abort()
      reject(new Error("semantic search deadline"))
    }, SEMANTIC_DEADLINE_MS)
    const clear = () => clearTimeout(timer)
    work.then(clear, clear)
  })
  try {
    return await Promise.race([work, deadline])
  } catch {
    return { documents: [], issues: [] }
  }
}

/** The capped cosine scan over both indexes, with the shared filters. */
async function scoreSemanticHits(
  db: AppDatabase,
  env: AppEnv,
  workspaceId: string,
  queryVector: Float32Array,
  options: SemanticSearchOptions & { documentLimit?: number },
): Promise<SemanticSearchResult> {
  const [issueRows, documentRows] = await Promise.all([
    loadIndexedIssues(db, env, workspaceId, options),
    loadIndexedDocuments(db, env, workspaceId),
  ])
  const exclude = new Set(options.excludeIds ?? [])
  const threshold = options.threshold ?? SEMANTIC_SEARCH_MIN
  const issueLimit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? SEMANTIC_TOP_MAX)),
    SEMANTIC_TOP_MAX,
  )
  const documentLimit = Math.min(
    Math.max(1, Math.trunc(options.documentLimit ?? SEMANTIC_TOP_MAX)),
    SEMANTIC_TOP_MAX,
  )
  const issues = issueRows
    .map((row) => ({
      id: row.id,
      key: row.key,
      score: cosineSimilarity(queryVector, blobToFloat32(row.vector)),
      title: row.title,
    }))
    .filter((hit) => !exclude.has(hit.id) && hit.score >= threshold)
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, issueLimit)
  const documents = documentRows
    .map((row) => ({
      id: row.id,
      score: cosineSimilarity(queryVector, blobToFloat32(row.vector)),
      title: row.title,
    }))
    .filter((hit) => !exclude.has(hit.id) && hit.score >= threshold)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, documentLimit)
  return { documents, issues }
}

/**
 * Workspace-scoped semantic issue search: the deadline-bound read over the
 * issue index. Never fails the caller: no embedding endpoint (or any
 * provider error) means no hits.
 */
export async function searchSemanticIssues(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  q: string,
  options: SemanticSearchOptions = {},
): Promise<SemanticIssueHit[]> {
  const result = await searchSemanticHits(db, env, actor, q, options)
  return result.issues
}

/** Workspace-scoped semantic document (artifact) search, for the menu. */
export async function searchSemanticDocuments(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  q: string,
  options: { documentLimit?: number; excludeIds?: readonly string[] } = {},
): Promise<SemanticDocumentHit[]> {
  const result = await searchSemanticHits(db, env, actor, q, options)
  return result.documents
}

/** Similar open issues for the composers ("Possíveis duplicadas"), max 3. */
export async function findSimilarIssues(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  text: string,
): Promise<SemanticIssueHit[]> {
  return searchSemanticIssues(db, env, actor, text, {
    limit: 3,
    openOnly: true,
    // Duplicate hints use the stricter floor (DJA-182): the composer must
    // warn only on real paraphrases, not on related work.
    threshold: SEMANTIC_DUPLICATE_MIN,
  })
}

export interface SemanticTargetHit {
  body: string
  id: string
  key: string | null
  score: number
  title: string
  type: EmbeddingTargetType
}

/**
 * Top related issues and documents for the AI run context: one query
 * embedding, cosine over both target types, trashed targets excluded, the
 * context target itself excluded. Uses the search floor (DJA-182): the
 * context wants related work, not near-duplicates. Returns the title plus
 * a short excerpt.
 */
export async function searchRelatedTargets(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  query: string,
  limit = 5,
  options: { excludeIds?: readonly string[] } = {},
): Promise<SemanticTargetHit[]> {
  const text = query.trim()
  if (!text) return []
  const config = resolveEmbeddingsConfig(env)
  if (config === null) return []
  let queryVector: Float32Array
  try {
    // The same deduplicated, budgeted lazy refresh as the search: it never
    // rejects (a failure resolves to null), and a full capacity skips it.
    await beginLazyRefresh(db, env, actor.workspaceId, undefined)
    ;[queryVector] = await embedTexts(env, [text], "query")
  } catch {
    return []
  }
  const exclude = new Set(options.excludeIds ?? [])
  const rows = await db
    .select({
      body: sql<string>`substr(
        case when ${embedding.targetType} = 'issue'
          then coalesce(${issue.description}, '')
          else coalesce(${artifact.bodyMarkdown}, '')
        end, 1, ${CONTEXT_EXCERPT_MAX})`,
      id: embedding.targetId,
      key: issue.key,
      title: sql<string>`case when ${embedding.targetType} = 'issue'
        then ${issue.title}
        else ${artifact.title}
      end`,
      type: embedding.targetType,
      vector: embedding.vector,
    })
    .from(embedding)
    .leftJoin(
      issue,
      and(
        eq(issue.id, embedding.targetId),
        eq(issue.workspaceId, embedding.workspaceId),
        sql`${embedding.targetType} = 'issue'`,
      ),
    )
    .leftJoin(
      artifact,
      and(
        eq(artifact.id, embedding.targetId),
        eq(artifact.workspaceId, embedding.workspaceId),
        sql`${embedding.targetType} = 'artifact'`,
      ),
    )
    .where(
      and(
        eq(embedding.workspaceId, actor.workspaceId),
        eq(embedding.model, config.model),
        eq(embedding.dimensions, config.dimensions),
        // Trashed or vanished targets stay out: the join side of the row's
        // type must exist and be live. A physically deleted target leaves
        // the join columns NULL, and `deletedAt IS NULL` alone would admit
        // that orphan row.
        or(
          and(
            sql`${embedding.targetType} = 'issue'`,
            isNotNull(issue.id),
            isNull(issue.deletedAt),
          ),
          and(
            sql`${embedding.targetType} = 'artifact'`,
            isNotNull(artifact.id),
            isNull(artifact.deletedAt),
          ),
        ),
      ),
    )
    .orderBy(desc(embedding.updatedAt), asc(embedding.id))
    .limit(EMBEDDINGS_SCAN_MAX)

  return rows
    .flatMap((row): SemanticTargetHit[] => {
      const type: EmbeddingTargetType =
        row.type === "artifact" ? "artifact" : "issue"
      const hit: SemanticTargetHit = {
        body: row.body ?? "",
        id: row.id,
        key: type === "issue" ? (row.key ?? null) : null,
        score: cosineSimilarity(queryVector, blobToFloat32(row.vector)),
        title: typeof row.title === "string" ? row.title : "",
        type,
      }
      return hit.score >= SEMANTIC_SEARCH_MIN && !exclude.has(hit.id)
        ? [hit]
        : []
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, Math.max(1, Math.trunc(limit)))
}
