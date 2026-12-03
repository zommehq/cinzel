/**
 * The read-only GitHub App adapter for CIN-139. For one bound
 * (workspace, repository) pair it authenticates the workspace's installation
 * with a synthetic-scoped token, reads the pull request and summarizes the
 * checks at the head sha that response disclosed. It is independent of the
 * domain and the scheduler: it stores nothing, caches nothing, retries
 * nothing, and its transport and clock are injected.
 *
 * Closed by construction: `api.github.com` is the fixed destination, built
 * only from ids and names the config parser canonicalized (never a URL found
 * in a payload), redirects are refused, every call runs under a deadline,
 * and pagination stops at a ceiling. Status and headers are classified
 * before the body is read, so a provider that answers slow or never on the
 * body cannot erase a confirmed rate limit, and stream cleanup is never
 * awaited: a transport whose `cancel` hangs still ends the call inside the
 * deadline. No token, private key, upstream URL or response prose ever
 * reaches a returned record or an error message: failures carry short codes
 * and, for rate limits, one retry instant.
 *
 * Summary rule (the stable domain strings): `failed` outranks `pending`
 * and both outrank `succeeded`; `neutral` only speaks when nothing else
 * does. `none` is reserved for two complete endpoint answers that confirm
 * zero check runs and zero statuses together — the combined status saying
 * `pending` over zero containers is that same zero, not a pending CI. Any
 * signal this adapter cannot tie to the observed head (missing or foreign
 * `head_sha`/`sha`, unknown enum, duplicated id, lost or shrinking total,
 * refused access, a 404 that may hide a private resource or a fork ref, the
 * pagination ceiling) is `unknown`, never `succeeded`. The head itself must
 * be the 40-hex lowercase form the persistence CHECK stores. When the pull
 * request answered and the checks API then fails, the returned record still
 * carries the PR and its fresh head sha beside `unknown` checks.
 */

import { githubPrNumberMax, normalizeGithubRepoFullName } from "@/lib/github-pr"
import { signGithubAppJwt } from "./app-auth"
import {
  findGithubBinding,
  type GithubAppConfig,
  type GithubBindingPair,
} from "./config"

/** The single API host; built once, never derived from input. */
const API_ORIGIN = "https://api.github.com"

const API_VERSION = "2026-03-10"

/** Hostile bodies stop here; one full 100-item check-run page fits well under. */
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024

const DEFAULT_DEADLINE_MS = 10_000
const MAX_DEADLINE_MS = 60_000

/** Check-run paging: 100 items, at most 3 pages, then the ceiling answer. */
const PER_PAGE = 100
const MAX_CHECK_PAGES = 3

/** Rate-limit retry: prudent floor when headers are unhelpful, ceiling always. */
const MIN_RETRY_FLOOR_MS = 60_000
const MAX_RETRY_WINDOW_MS = 86_400_000
const MAX_RETRY_AFTER_SECONDS = 86_400

/**
 * The only sha the CIN-139 cache can persist: 40 lowercase hex, the exact
 * shape of the `issue_github_pr` CHECK constraint. A SHA-256 object id is
 * refused here rather than written and rejected downstream.
 */
const SHA_PATTERN = /^[0-9a-f]{40}$/

const RUN_STATUSES = new Set(["queued", "in_progress", "completed"])
const FAILURE_CONCLUSIONS = new Set([
  "action_required",
  "failure",
  "startup_failure",
  "timed_out",
])
const NEUTRAL_CONCLUSIONS = new Set([
  "cancelled",
  "neutral",
  "skipped",
  "stale",
])
const COMBINED_STATES = new Set(["error", "failure", "pending", "success"])

/** The six stable summary strings, shared in shape with the domain slice. */
export type GithubChecksState =
  | "none"
  | "pending"
  | "failed"
  | "succeeded"
  | "neutral"
  | "unknown"

export type GithubPullRequestState = "open" | "closed" | "merged"

/** The sanitized failure of one adapter call: a short code, nothing else. */
export type GithubErrorCode =
  | "access_denied"
  | "invalid_response"
  | "rate_limited"
  | "temporary"

/**
 * Carries no URL, token or upstream body. `retryAtMs` (epoch milliseconds)
 * exists exactly on `rate_limited`: the later of `Retry-After` and
 * `x-ratelimit-reset` over the injected clock, floored at 60 seconds.
 */
export class GithubError extends Error {
  readonly code: GithubErrorCode
  readonly retryAtMs: number | undefined

  constructor(code: GithubErrorCode, retryAtMs?: number) {
    super(`github ${code}`)
    this.name = "GithubError"
    this.code = code
    this.retryAtMs = retryAtMs
  }
}

/** Checks summary; `retryAtMs` is present when a rate limit set the instant. */
export interface GithubChecksView {
  readonly state: GithubChecksState
  readonly retryAtMs?: number
}

/** One inspection: the PR as answered, plus the checks summary at its head. */
export interface GithubInspection {
  readonly repositoryId: string
  readonly baseRepoFullName: string
  readonly pullRequestNumber: number
  readonly pullRequestState: GithubPullRequestState
  readonly headSha: string
  readonly checks: GithubChecksView
}

export interface GithubAppAdapterDeps {
  /** Injectable transport; production uses the global fetch. */
  fetchImpl?: typeof fetch
  /** Injectable clock, epoch milliseconds (JWT dates and retry instants). */
  now?: () => number
  /** Local deadline covering fetch and body read; default 10 s, max 60 s. */
  deadlineMs?: number
}

export interface GithubAppAdapter {
  /**
   * Reads one pull request of one bound repository. Throws `GithubError`
   * (`access_denied` for an unbound pair before any network call) up to and
   * including the pull request read; check-endpoint failures never throw —
   * they answer `unknown` checks beside the valid PR snapshot.
   */
  inspectPullRequest(input: {
    workspaceId: string
    repositoryId: string
    pullRequestNumber: number
  }): Promise<GithubInspection>
}

interface AdapterDeps {
  fetchImpl: typeof fetch
  now: () => number
  deadlineMs: number
}

interface RequestOutcome {
  /** Parsed JSON body; absent answers (204) carry no json. */
  readonly json: unknown
  /** True only for 204: a complete answer with no content. */
  readonly absent: boolean
}

type Signal = "pending" | "failed" | "succeeded" | "neutral"
type EndpointReading =
  | { readonly kind: "absent" }
  | { readonly kind: "signals"; readonly signals: Signal[] }
  | { readonly kind: "incomplete" }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (value === null || !/^[0-9]{1,5}$/.test(value)) {
    return undefined
  }
  const seconds = Number(value)
  return seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS
    ? seconds
    : undefined
}

/** The retry instant of a rate limit, hostile headers unable to bypass the bounds. */
function retryInstantMs(headers: Headers, nowMs: number): number {
  const candidates = [nowMs + MIN_RETRY_FLOOR_MS]
  const retryAfter = parseRetryAfterSeconds(headers.get("retry-after"))
  if (retryAfter !== undefined) {
    candidates.push(nowMs + retryAfter * 1_000)
  }
  const reset = headers.get("x-ratelimit-reset")
  if (reset !== null && /^[0-9]{1,12}$/.test(reset)) {
    const epochMs = Number(reset) * 1_000
    // A reset older than an hour is not a usable answer for this call.
    if (epochMs >= nowMs - 3_600_000) {
      candidates.push(epochMs)
    }
  }
  const best = Math.max(...candidates)
  return Math.min(best, nowMs + MAX_RETRY_WINDOW_MS)
}

/** Rejects at the deadline even when the underlying promise ignores the signal. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new GithubError("temporary"))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new GithubError("temporary"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Schedules the stream cleanup without awaiting it (F8): a transport whose
 * `cancel` never settles must not extend the call, and a cleanup rejection
 * never adds data to the failure. Only valid while the body is still
 * unlocked — an answer the headers already decided, before any reader.
 */
function discardBody(response: Response): void {
  const cancelling = response.body?.cancel()
  if (cancelling !== undefined) {
    void cancelling.catch(() => undefined)
  }
}

/**
 * The same cleanup once a reader exists (F5): the reader holds the lock, so
 * `response.body.cancel()` would only reject; the stream is cancelled
 * through the reader, still never awaited and never re-raised.
 */
function discardReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader.cancel().catch(() => undefined)
}

/**
 * Reads the body capped, so a hostile stream cannot outrun the deadline's
 * trust. Every failure path after the reader opened cleans up through the
 * reader itself (F5); invalid UTF-8 is an invalid answer, not a transport
 * event (F2); a stream that breaks mid-body fails raw here and the caller
 * maps it to the short contract.
 */
async function readCappedText(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  const body = response.body
  if (!body) {
    throw new GithubError("temporary")
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const read = await withAbort(reader.read(), signal)
      if (read.done) {
        break
      }
      const value = read.value
      if (value === undefined) {
        continue
      }
      total += value.byteLength
      if (total > RESPONSE_MAX_BYTES) {
        throw new GithubError("invalid_response")
      }
      chunks.push(value)
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(merged)
    } catch {
      throw new GithubError("invalid_response")
    }
  } catch (error) {
    discardReader(reader)
    throw error
  }
}

/**
 * Decides the outcome from the confirmed status and headers alone, before
 * any body byte is read (F7): 429 always limits, a 403 limits when the
 * primary quota is zero or a valid `Retry-After` is present, and every
 * other failure answer needs no body at all. Returns `null` only when a
 * 2xx body must be read and parsed.
 */
function classifyAnswer(
  response: Response,
  deps: AdapterDeps,
): GithubError | { absent: true } | null {
  const { status, headers } = response
  if (status === 204) {
    return { absent: true }
  }
  if (status === 429) {
    return new GithubError("rate_limited", retryInstantMs(headers, deps.now()))
  }
  if (
    status === 403 &&
    (headers.get("x-ratelimit-remaining") === "0" ||
      parseRetryAfterSeconds(headers.get("retry-after")) !== undefined)
  ) {
    return new GithubError("rate_limited", retryInstantMs(headers, deps.now()))
  }
  if (status === 401 || status === 403 || status === 404) {
    // A 404 is treated as refused access: for a private resource or a fork
    // ref GitHub may answer 404 for data that exists. The caller decides
    // what the refusal means; a check endpoint folds it into `unknown`.
    return new GithubError("access_denied")
  }
  if (status >= 300 && status < 400) {
    return new GithubError("temporary")
  }
  if (status >= 400 && status < 500) {
    return new GithubError("invalid_response")
  }
  if (status >= 500) {
    return new GithubError("temporary")
  }
  return null
}

/**
 * One authenticated round trip under the shared deadline. Status and headers
 * are classified before the body is read, and an answer they already decide
 * never waits on the body: the rate limit keeps its meaning and its retry
 * instant even when the body is late, unreadable or never ends. A 2xx
 * without a usable body is `invalid_response`, never a silent success.
 */
async function githubRequest(
  deps: AdapterDeps,
  options: {
    method: "GET" | "POST"
    path: string
    token: string
    body?: unknown
  },
): Promise<RequestOutcome> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "cinzel",
    "x-github-api-version": API_VERSION,
    authorization: `Bearer ${options.token}`,
  }
  if (options.body !== undefined) {
    headers["content-type"] = "application/json"
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deps.deadlineMs)
  let response: Response
  try {
    response = await withAbort(
      deps.fetchImpl(`${API_ORIGIN}${options.path}`, {
        method: options.method,
        headers,
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
        signal: controller.signal,
        redirect: "error",
      }),
      controller.signal,
    )
  } catch {
    clearTimeout(timer)
    controller.abort()
    throw new GithubError("temporary")
  }
  const early = classifyAnswer(response, deps)
  if (early !== null) {
    discardBody(response)
    clearTimeout(timer)
    controller.abort()
    if (early instanceof GithubError) {
      throw early
    }
    return { json: undefined, absent: true }
  }
  try {
    const text = await readCappedText(response, controller.signal)
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new GithubError("invalid_response")
    }
    return { json, absent: false }
  } catch (error) {
    // Nothing raw leaves the 2xx path (F2): an already-classified
    // `GithubError` survives as written, and anything else the stream or
    // the decoder surfaced is a temporary transport failure. The reader
    // cleanup already ran inside `readCappedText` (F5), so the locked body
    // is not touched here.
    if (error instanceof GithubError) {
      throw error
    }
    throw new GithubError("temporary")
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

function runSignal(item: unknown): Signal | undefined {
  if (!isPlainObject(item) || typeof item.status !== "string") {
    return undefined
  }
  if (!RUN_STATUSES.has(item.status)) {
    return undefined
  }
  if (item.status === "queued" || item.status === "in_progress") {
    return "pending"
  }
  const conclusion = item.conclusion
  if (conclusion === null || conclusion === undefined) {
    return undefined
  }
  if (typeof conclusion !== "string") {
    return undefined
  }
  if (FAILURE_CONCLUSIONS.has(conclusion)) {
    return "failed"
  }
  if (conclusion === "success") {
    return "succeeded"
  }
  if (NEUTRAL_CONCLUSIONS.has(conclusion)) {
    return "neutral"
  }
  return undefined
}

/**
 * Reads the check-run pages of one sha. Every item must carry a unique id
 * and the `head_sha` just observed; the announced total must not shrink or
 * be outrun, and a 204 mid-sequence (after results were announced) is an
 * incomplete answer, not a partial one worth summarizing (F3).
 */
async function readCheckRuns(
  deps: AdapterDeps,
  token: string,
  owner: string,
  repo: string,
  sha: string,
): Promise<EndpointReading> {
  const signals: Signal[] = []
  const seenIds = new Set<number>()
  let collected = 0
  let announcedTotal: number | undefined
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const outcome = await githubRequest(deps, {
      method: "GET",
      path: `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=${PER_PAGE}&page=${page}`,
      token,
    })
    if (outcome.absent) {
      return page === 1 ? { kind: "absent" } : { kind: "incomplete" }
    }
    if (!isPlainObject(outcome.json)) {
      return { kind: "incomplete" }
    }
    const total = outcome.json.total_count
    const items = outcome.json.check_runs
    if (
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      !Array.isArray(items) ||
      (announcedTotal !== undefined && total < announcedTotal)
    ) {
      return { kind: "incomplete" }
    }
    announcedTotal = total
    if (page === 1 && total === 0 && items.length === 0) {
      return { kind: "absent" }
    }
    for (const item of items) {
      if (!isPlainObject(item)) {
        return { kind: "incomplete" }
      }
      const id = item.id
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        seenIds.has(id) ||
        item.head_sha !== sha
      ) {
        return { kind: "incomplete" }
      }
      seenIds.add(id)
      const signal = runSignal(item)
      if (signal === undefined) {
        return { kind: "incomplete" }
      }
      signals.push(signal)
    }
    collected += items.length
    if (collected > total) {
      return { kind: "incomplete" }
    }
    if (collected >= total) {
      return { kind: "signals", signals }
    }
  }
  // The ceiling was reached with pages still missing: never conclude green.
  return { kind: "incomplete" }
}

/**
 * Reads the combined legacy status. The answer must be complete and tied to
 * the observed sha: `total_count` and `statuses` must agree, the `sha` must
 * match, and the aggregate `state` must be one recognized value (F1) — the
 * state is checked before any absence is inferred. Zero statuses is the
 * provider's own "no status" answer only in the exact form observed (F2
 * observation): `pending` over zero containers. A summary that is missing,
 * foreign, mistyped, or claims a verdict with no statuses to back it
 * contradicts its own count, and is not trusted into absence.
 */
async function readCombinedStatus(
  deps: AdapterDeps,
  token: string,
  owner: string,
  repo: string,
  sha: string,
): Promise<EndpointReading> {
  const outcome = await githubRequest(deps, {
    method: "GET",
    path: `/repos/${owner}/${repo}/commits/${sha}/status`,
    token,
  })
  if (outcome.absent) {
    return { kind: "absent" }
  }
  if (!isPlainObject(outcome.json)) {
    return { kind: "incomplete" }
  }
  const total = outcome.json.total_count
  const statuses = outcome.json.statuses
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Array.isArray(statuses) ||
    statuses.length !== total ||
    outcome.json.sha !== sha
  ) {
    return { kind: "incomplete" }
  }
  const state = outcome.json.state
  if (typeof state !== "string" || !COMBINED_STATES.has(state)) {
    return { kind: "incomplete" }
  }
  for (const item of statuses) {
    if (
      !isPlainObject(item) ||
      typeof item.state !== "string" ||
      !COMBINED_STATES.has(item.state)
    ) {
      return { kind: "incomplete" }
    }
  }
  if (statuses.length === 0) {
    // Only the observed zero-container `pending` means "no status" (F1);
    // a claimed verdict with nothing to back it contradicts the count.
    return state === "pending" ? { kind: "absent" } : { kind: "incomplete" }
  }
  if (state === "pending") {
    return { kind: "signals", signals: ["pending"] }
  }
  if (state === "success") {
    return { kind: "signals", signals: ["succeeded"] }
  }
  return { kind: "signals", signals: ["failed"] }
}

function summarize(
  runs: EndpointReading,
  status: EndpointReading,
): GithubChecksView {
  if (runs.kind === "incomplete" || status.kind === "incomplete") {
    return { state: "unknown" }
  }
  if (runs.kind === "absent" && status.kind === "absent") {
    return { state: "none" }
  }
  const signals = [
    ...(runs.kind === "signals" ? runs.signals : []),
    ...(status.kind === "signals" ? status.signals : []),
  ]
  if (signals.includes("failed")) {
    return { state: "failed" }
  }
  if (signals.includes("pending")) {
    return { state: "pending" }
  }
  if (signals.includes("succeeded")) {
    return { state: "succeeded" }
  }
  if (signals.includes("neutral")) {
    return { state: "neutral" }
  }
  return { state: "unknown" }
}

function normalizeDecimalId(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined
  }
  if (typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value)) {
    return Number.isSafeInteger(Number(value)) ? value : undefined
  }
  return undefined
}

/**
 * Creates the adapter over the parsed configuration and injected
 * dependencies. A missing pair is refused before any network call; every
 * secret stays inside the call that uses it.
 */
export function createGithubAppAdapter(
  config: GithubAppConfig,
  deps: GithubAppAdapterDeps = {},
): GithubAppAdapter {
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > MAX_DEADLINE_MS
  ) {
    throw new GithubError("invalid_response")
  }
  const adapterDeps: AdapterDeps = {
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    now: deps.now ?? ((): number => Date.now()),
    deadlineMs,
  }

  async function installationToken(
    binding: GithubBindingPair,
  ): Promise<string> {
    let jwt: string
    try {
      jwt = await signGithubAppJwt({
        appId: config.appId,
        privateKey: config.privateKey,
        now: adapterDeps.now,
      })
    } catch {
      // A key the envelope check passed but WebCrypto cannot use is an
      // unusable configuration; the message carries no key material.
      throw new GithubError("invalid_response")
    }
    const outcome = await githubRequest(adapterDeps, {
      method: "POST",
      path: `/app/installations/${binding.installationId}/access_tokens`,
      token: jwt,
      body: {
        repository_ids: [Number(binding.repositoryId)],
        // The REST permission key for pull requests is `pull_requests` (F4);
        // one repository id, three read permissions, nothing else.
        permissions: {
          pull_requests: "read",
          checks: "read",
          statuses: "read",
        },
      },
    })
    if (
      !isPlainObject(outcome.json) ||
      typeof outcome.json.token !== "string"
    ) {
      throw new GithubError("invalid_response")
    }
    if (outcome.json.token.length === 0) {
      throw new GithubError("invalid_response")
    }
    return outcome.json.token
  }

  return {
    async inspectPullRequest(input) {
      const binding = findGithubBinding(
        config,
        input.workspaceId,
        input.repositoryId,
      )
      if (binding === undefined) {
        throw new GithubError("access_denied")
      }
      const pullRequestNumber = input.pullRequestNumber
      if (
        !Number.isSafeInteger(pullRequestNumber) ||
        pullRequestNumber < 1 ||
        pullRequestNumber > githubPrNumberMax
      ) {
        throw new GithubError("invalid_response")
      }
      // One canonical identity for URL, grant and comparison (F5): the same
      // per-segment rule the PR-URL parser applies, case-insensitive input.
      const canonicalFullName = normalizeGithubRepoFullName(binding.fullName)
      if (canonicalFullName === null) {
        throw new GithubError("invalid_response")
      }
      const [owner, repo] = canonicalFullName.split("/")
      const token = await installationToken(binding)
      const prOutcome = await githubRequest(adapterDeps, {
        method: "GET",
        path: `/repos/${owner}/${repo}/pulls/${pullRequestNumber}`,
        token,
      })
      const pr = prOutcome.json
      if (
        prOutcome.absent ||
        !isPlainObject(pr) ||
        pr.number !== pullRequestNumber ||
        (pr.state !== "open" && pr.state !== "closed")
      ) {
        throw new GithubError("invalid_response")
      }
      const head = pr.head
      if (
        !isPlainObject(head) ||
        typeof head.sha !== "string" ||
        !SHA_PATTERN.test(head.sha)
      ) {
        throw new GithubError("invalid_response")
      }
      const base = pr.base
      const baseRepo = isPlainObject(base) ? base.repo : undefined
      const baseFullName =
        isPlainObject(baseRepo) && typeof baseRepo.full_name === "string"
          ? normalizeGithubRepoFullName(baseRepo.full_name)
          : null
      if (
        baseFullName === null ||
        !isPlainObject(baseRepo) ||
        normalizeDecimalId(baseRepo.id) !== binding.repositoryId ||
        baseFullName !== canonicalFullName
      ) {
        // The answer is not about the repository this grant covers: the
        // stable id must match and the name may only differ by case (F5).
        throw new GithubError("invalid_response")
      }
      const headSha = head.sha
      const merged = typeof pr.merged_at === "string"
      const pullRequestState: GithubPullRequestState = merged
        ? "merged"
        : pr.state === "closed"
          ? "closed"
          : "open"
      let checks: GithubChecksView
      try {
        const [runs, status] = [
          await readCheckRuns(adapterDeps, token, owner!, repo!, headSha),
          await readCombinedStatus(adapterDeps, token, owner!, repo!, headSha),
        ]
        checks = summarize(runs, status)
      } catch (error) {
        // Checks failed after the PR answered: the fresh head survives and
        // the summary says the information is unavailable, with the retry
        // instant when a rate limit gave one.
        checks = {
          state: "unknown",
          ...(error instanceof GithubError && error.retryAtMs !== undefined
            ? { retryAtMs: error.retryAtMs }
            : {}),
        }
      }
      return {
        repositoryId: binding.repositoryId,
        baseRepoFullName: canonicalFullName,
        pullRequestNumber,
        pullRequestState,
        headSha,
        checks,
      }
    },
  }
}
