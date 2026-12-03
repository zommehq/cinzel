/**
 * The read-only GitHub App adapter for CIN-139. For one bound
 * (workspace, repository) pair it authenticates the workspace's installation
 * with a synthetic-scoped token, reads the pull request and summarizes the
 * checks at the head sha that response disclosed. It is independent of the
 * domain and the scheduler: it stores nothing, caches nothing, retries
 * nothing, and its transport and clock are injected.
 *
 * Closed by construction: `api.github.com` is the fixed destination, built
 * only from ids and names the config parser validated (never a URL found in
 * a payload), redirects are refused, every call runs under a deadline with a
 * capped body read, and pagination stops at a ceiling. No token, private
 * key, upstream URL or response prose ever reaches a returned record or an
 * error message: failures carry short codes and, for rate limits, one retry
 * instant.
 *
 * Summary rule (the stable domain strings): `failure` outranks `pending`
 * and both outrank `success`; `neutral` only speaks when nothing else does.
 * `none` is reserved for two complete endpoint answers that confirm zero
 * check runs and zero statuses together — a joint absence is neither green
 * nor missing information. Any answer this adapter cannot fully trust
 * (unusable body, unknown enum, refused access, a 404 that may hide a
 * private resource or a fork ref, or the pagination ceiling) is `unknown`,
 * never `succeeded`. When the pull request answered and the checks API then
 * fails, the returned record still carries the PR and its fresh head sha
 * beside `unknown` checks.
 */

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

const MAX_PULL_REQUEST_NUMBER = 2 ** 31 - 1

/** GitHub object ids: 40-hex (SHA-1) or 64-hex (SHA-256 repositories). */
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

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

function base64UrlDecode(segment: string): string {
  return atob(segment.replace(/-/g, "+").replace(/_/g, "/"))
}

/** The retry instant of a rate limit, hostile headers unable to bypass the bounds. */
function retryInstantMs(headers: Headers, nowMs: number): number {
  const candidates = [nowMs + MIN_RETRY_FLOOR_MS]
  const retryAfter = headers.get("retry-after")
  if (retryAfter !== null && /^[0-9]{1,5}$/.test(retryAfter)) {
    const seconds = Number(retryAfter)
    if (seconds >= 1 && seconds <= 86_400) {
      candidates.push(nowMs + seconds * 1_000)
    }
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

/** Reads the body capped, so a hostile stream cannot outrun the deadline's trust. */
async function readCappedText(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) {
    throw new GithubError("temporary")
  }
  const chunks: Uint8Array[] = []
  let total = 0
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
      await reader.cancel().catch(() => undefined)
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
  return new TextDecoder("utf-8", { fatal: true }).decode(merged)
}

/**
 * One authenticated round trip under the shared deadline. A confirmed
 * status is never rewritten by a body that then fails to read or parse: the
 * rate limit keeps its meaning (and its reset header) without a body; a 2xx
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
  let status = 0
  let responseHeaders = new Headers()
  let bodyText: string | undefined
  let fetchThrew = false
  try {
    const response = await withAbort(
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
    status = response.status
    responseHeaders = response.headers
    if (response.body !== null) {
      bodyText = await readCappedText(response, controller.signal).catch(
        (error: unknown) => {
          if (
            error instanceof GithubError &&
            error.code === "invalid_response"
          ) {
            return undefined
          }
          throw error
        },
      )
    }
  } catch {
    fetchThrew = true
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  if (fetchThrew) {
    throw new GithubError("temporary")
  }
  if (status === 429) {
    throw new GithubError(
      "rate_limited",
      retryInstantMs(responseHeaders, deps.now()),
    )
  }
  if (status === 403 && responseHeaders.get("x-ratelimit-remaining") === "0") {
    throw new GithubError(
      "rate_limited",
      retryInstantMs(responseHeaders, deps.now()),
    )
  }
  if (status === 401 || status === 403 || status === 404) {
    // A 404 is treated as refused access: for a private resource or a fork
    // ref GitHub may answer 404 for data that exists. The caller decides
    // what the refusal means; a check endpoint folds it into `unknown`.
    throw new GithubError("access_denied")
  }
  if (status >= 300 && status < 400) {
    throw new GithubError("temporary")
  }
  if (status >= 400 && status < 500) {
    throw new GithubError("invalid_response")
  }
  if (status >= 500) {
    throw new GithubError("temporary")
  }
  if (status === 204) {
    return { json: undefined, absent: true }
  }
  if (bodyText === undefined) {
    throw new GithubError("invalid_response")
  }
  let json: unknown
  try {
    json = JSON.parse(bodyText)
  } catch {
    throw new GithubError("invalid_response")
  }
  return { json, absent: false }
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

async function readCheckRuns(
  deps: AdapterDeps,
  token: string,
  owner: string,
  repo: string,
  sha: string,
): Promise<EndpointReading> {
  const signals: Signal[] = []
  let collected = 0
  for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
    const outcome = await githubRequest(deps, {
      method: "GET",
      path: `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=${PER_PAGE}&page=${page}`,
      token,
    })
    if (outcome.absent) {
      return page === 1 ? { kind: "absent" } : { kind: "signals", signals }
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
      !Array.isArray(items)
    ) {
      return { kind: "incomplete" }
    }
    if (page === 1 && total === 0 && items.length === 0) {
      return { kind: "absent" }
    }
    for (const item of items) {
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
  const state = outcome.json.state
  if (typeof state !== "string" || !COMBINED_STATES.has(state)) {
    return { kind: "incomplete" }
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
        permissions: { pulls: "read", checks: "read", statuses: "read" },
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
        pullRequestNumber > MAX_PULL_REQUEST_NUMBER
      ) {
        throw new GithubError("invalid_response")
      }
      const token = await installationToken(binding)
      const [owner, repo] = binding.fullName.split("/")
      const prOutcome = await githubRequest(adapterDeps, {
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullRequestNumber}`,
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
      if (
        !isPlainObject(baseRepo) ||
        normalizeDecimalId(baseRepo.id) !== binding.repositoryId ||
        baseRepo.full_name !== binding.fullName
      ) {
        // The answer is not about the repository this grant covers: refuse
        // before consulting any check for it.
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
        baseRepoFullName: binding.fullName,
        pullRequestNumber,
        pullRequestState,
        headSha,
        checks,
      }
    },
  }
}
