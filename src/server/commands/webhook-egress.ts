/**
 * The EdgeR egress guard path of webhook delivery (DJA-612).
 *
 * When the guard is armed, the delivery does not reach its destination
 * directly: the app POSTs to `http://<EDGER_EGRESS_HOST>/` over a unix
 * socket (`Deno.createHttpClient`), naming the destination in the
 * `x-edger-egress-url` header. The guard revalidates the destination (and
 * every redirect hop) against its block tables and answers a refusal with
 * the `x-edger-egress-error` code plus the status its contract gives that
 * code. Without the guard — and outside `ENV=local` — the delivery fails
 * closed instead of falling back to a direct fetch.
 *
 * The spawn that arms the guard injects `EDGER_EGRESS_SOCKET` and
 * `EDGER_EGRESS_HOST` (reserved names a manifest cannot set) and runs the
 * bundle on Deno; all other runtimes lack the socket and/or the `Deno`
 * global, so their presence is the documented signal that the guard exists.
 */

/** Where the guard's unix socket listens and which fake authority to use. */
export interface EgressGuard {
  /** `EDGER_EGRESS_HOST`: the authority every guard request targets. */
  host: string
  /** `EDGER_EGRESS_SOCKET`: the guard's unix socket path. */
  socket: string
}

/** Builds (or reuses) the fetch client the guard requests ride on. */
export type EgressClientFactory = (guard: EgressGuard) => unknown

/**
 * The contract status each `x-edger-egress-error` code carries (EdgeR
 * egress guard, EDG-38). A response is a guard refusal only when the
 * header names one of these codes, its status is the one the contract
 * gives that code **and** its body is the contract JSON (see
 * `egressRefusalError`): the destination's own headers pass through the
 * guard, so a 2xx (or any off-contract status or body) is never a
 * refusal.
 */
export const EGRESS_REFUSAL_STATUSES: Readonly<Record<string, number>> = {
  EGRESS_BAD_TARGET: 400,
  EGRESS_PORT_BLOCKED: 403,
  EGRESS_HOST_BLOCKED: 403,
  EGRESS_DNS_ERROR: 502,
  EGRESS_UPSTREAM_ERROR: 502,
  EGRESS_TOO_MANY_REDIRECTS: 502,
  EGRESS_RESPONSE_TOO_LARGE: 502,
  EGRESS_TIMEOUT: 504,
  EGRESS_LIMIT: 429,
  EGRESS_REQUEST_TOO_LARGE: 413,
}

/**
 * Refusals that mean the destination itself cannot be reached: policy, not
 * a transient fault, so the delivery is final (`egress_blocked`) instead
 * of retried.
 */
const EGRESS_BLOCKED_CODES: ReadonlySet<string> = new Set([
  "EGRESS_HOST_BLOCKED",
  "EGRESS_PORT_BLOCKED",
  "EGRESS_BAD_TARGET",
])

export type EgressRefusal =
  | "egress_blocked"
  | "egress_busy"
  | "network_error"
  | "timeout"
  | null

/**
 * The guard's refusal bodies are small JSON answers: at most this many
 * bytes are read to check one, and a body beyond the cap is the
 * destination's, not the guard's.
 */
export const egressRefusalBodyMaxBytes = 4096

/**
 * The delivery error a guard refusal maps to, or `null` when the response
 * is not a guard refusal and the destination's rules apply instead.
 *
 * Three conditions must hold together (the EdgeR orchestrator's rule while
 * EDG-51 keeps `x-edger-egress-*` on destination answers): the header names
 * a known code, the status is the one the contract gives that code, and
 * the body is the guard's JSON `{"error": <the same code>,
 * "message": <string>}` — exactly those two keys. The body is read only
 * when the first two match, at most `egressRefusalBodyMaxBytes` bytes;
 * the caller cancels the body of a non-refusal, as it always did.
 */
export async function egressRefusalError(response: {
  body?: ReadableStream<Uint8Array> | null
  headers: Pick<Headers, "get">
  status: number
}): Promise<EgressRefusal> {
  const code = response.headers.get("x-edger-egress-error")
  if (code === null) return null
  const contractStatus = EGRESS_REFUSAL_STATUSES[code]
  if (contractStatus === undefined || response.status !== contractStatus) {
    return null
  }
  const body = response.body
  if (body === null || body === undefined) return null
  const text = await guardRefusalBody(body)
  if (text === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const object = parsed as Record<string, unknown>
  if (
    Object.keys(object).length !== 2 ||
    object.error !== code ||
    typeof object.message !== "string"
  ) {
    return null
  }
  if (EGRESS_BLOCKED_CODES.has(code)) return "egress_blocked"
  if (code === "EGRESS_TIMEOUT") return "timeout"
  if (code === "EGRESS_LIMIT") return "egress_busy"
  return "network_error"
}

/**
 * The refusal body's text, at most `egressRefusalBodyMaxBytes` bytes, or
 * `null` when the body is larger, unreadable or not text: in every case
 * the stream is left for the caller to cancel, which releases the
 * connection.
 */
async function guardRefusalBody(
  body: ReadableStream<Uint8Array>,
): Promise<string | null> {
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > egressRefusalBodyMaxBytes) return null
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const joined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(joined)
}

/**
 * The app's share of the guard's per-version concurrency (DJA-612 fix):
 * the guard allows 8 in-flight sends per version with no queue, and the
 * worker runs 2 processes, so each process caps itself at 4 — the cron
 * and the kick of one process share it. A send that cannot take a slot
 * waits its turn inside the run (FIFO); it does not fail. The cap is a
 * process-local counter: the two processes never see each other's sends.
 *
 * A finished send hands its slot straight to the oldest waiter instead of
 * freeing it: the waiter resumes a microtask later, and a newcomer that
 * ran in between would otherwise see a free slot and push the process to
 * five sends.
 */
export const egressProcessConcurrencyLimit = 4

let egressInFlight = 0
const egressWaiters: Array<() => void> = []

export async function withEgressProcessSlot<T>(
  run: () => Promise<T>,
): Promise<T> {
  if (egressInFlight >= egressProcessConcurrencyLimit) {
    await new Promise<void>((resolve) => {
      egressWaiters.push(resolve)
    })
  } else {
    egressInFlight += 1
  }
  try {
    return await run()
  } finally {
    const next = egressWaiters.shift()
    if (next) next()
    else egressInFlight -= 1
  }
}

interface DenoLike {
  createHttpClient: (options: {
    proxy: { path: string; transport: "unix" }
  }) => unknown
}

function denoRuntime(): DenoLike | null {
  const candidate: unknown = (globalThis as { Deno?: unknown }).Deno
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof (candidate as DenoLike).createHttpClient === "function"
  ) {
    return candidate as DenoLike
  }
  return null
}

/**
 * The guard for this process, or `null`: both spawn-injected variables
 * must be present and the runtime must be Deno (the app's own builds never
 * create the socket). Tests inject a guard explicitly instead of stubbing
 * the environment.
 */
export function resolveEgressGuard(): EgressGuard | null {
  const host = process.env.EDGER_EGRESS_HOST?.trim()
  const socket = process.env.EDGER_EGRESS_SOCKET?.trim()
  if (!host || !socket || denoRuntime() === null) return null
  return { host, socket }
}

/**
 * One `Deno.createHttpClient` per process and per socket path: the client
 * is the only per-connection state the fetch options carry, and the guard
 * socket is per process workdir, so a second process (or a re-spawned
 * socket) never reuses a dead client.
 */
const egressClients = new Map<string, unknown>()

export const defaultEgressClientFactory: EgressClientFactory = (guard) => {
  const cached = egressClients.get(guard.socket)
  if (cached !== undefined) return cached
  // The factory is only called with an armed guard, which implies the
  // Deno runtime; refuse loudly rather than reuse a stale client.
  const runtime = denoRuntime()
  if (runtime === null) {
    throw new Error("cinzel webhook egress client requires the Deno runtime")
  }
  const client = runtime.createHttpClient({
    proxy: { path: guard.socket, transport: "unix" },
  })
  egressClients.set(guard.socket, client)
  return client
}
