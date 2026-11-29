/**
 * Options for the `getDb` factories. The optional `signal` is a probe-level
 * cancellation (the health check's fixed deadline, P6). Only the libSQL
 * driver consumes it — it re-issues the driver's HTTP requests through an
 * injected `fetch` carrying a combined signal. The D1 driver ignores it:
 * the D1 binding has no cancellation parameter, so there the deadline only
 * bounds the response (a `Promise.race`), never the query itself.
 */
export interface GetDbOptions {
  signal?: AbortSignal
}

/**
 * A signal that aborts as soon as any input aborts, without dropping an
 * already-present signal. The libSQL `fetch` wrapper passes it to the
 * request it actually sends, so the probe deadline cancels the in-flight
 * HTTP request for real and an abort of the request's own signal still
 * propagates. Returns the single input as-is (no listener leak) and a
 * stable non-aborting signal when there are none.
 */
export function combineAbortSignals(
  ...signals: Array<AbortSignal | null | undefined>
): AbortSignal {
  const sources = signals.filter(
    (signal): signal is AbortSignal => signal !== null && signal !== undefined,
  )
  if (sources.length === 0) return new AbortController().signal
  const [first] = sources
  if (sources.length === 1 && first) return first
  const controller = new AbortController()
  for (const source of sources) {
    if (source.aborted) {
      controller.abort(source.reason)
      return controller.signal
    }
    source.addEventListener("abort", () => controller.abort(source.reason), {
      once: true,
    })
  }
  return controller.signal
}
