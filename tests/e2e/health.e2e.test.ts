import { expect, test } from "@playwright/test"

/**
 * Private app + database readiness probe (`GET /_health/ready`), real HTTP
 * surface of the route registered in `src/routes/[_]health.ready.ts`.
 *
 * Runs against the e2e dev server and its isolated database (node
 * provider): the ready answer is the exact fixed body with no-store
 * headers, and any proxy header is refused with 404 before env/SQL —
 * the app-side half of the privacy contract; the public IngressRoute
 * excludes `PathPrefix(/_health)` (IngressRoute `cinzel` in namespace `edger`,
 * managed by the EdgeR orchestrator).
 * Mutation captured: a proxy header that reaches `getEnv`/SQL (guard
 * removed) flips the second test from 404 to 200/503; a cacheable or
 * non-JSON ready answer (headers changed) flips the first.
 */
const READY_PATH = "/_health/ready"
const OK_BODY = '{"status":"ok"}'

test("readiness answers 200 with the exact fixed body and no-store headers", async ({
  request,
}) => {
  const res = await request.get(READY_PATH)
  expect(res.status()).toBe(200)
  expect(await res.text()).toBe(OK_BODY)
  expect(res.headers()["content-type"]).toBe("application/json")
  expect(res.headers()["cache-control"]).toBe("no-store")
})

test("a proxy header refuses 404 with an empty body before env and SQL", async ({
  request,
}) => {
  const res = await request.get(READY_PATH, {
    headers: { "x-forwarded-for": "203.0.113.7" },
  })
  expect(res.status()).toBe(404)
  expect(await res.text()).toBe("")
})

test("a non-GET method answers 405 with an empty body", async ({ request }) => {
  const res = await request.post(READY_PATH)
  expect(res.status()).toBe(405)
  expect(await res.text()).toBe("")
})
