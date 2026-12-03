import { beforeAll, describe, expect, it } from "vitest"
import { createGithubAppAdapter, GithubError } from "./api"
import type { GithubAppConfig } from "./config"

/**
 * The adapter is tested against an injected fake fetch only: no socket
 * leaves the process. Hostile payloads carry harmless sentinels
 * (`ghs_SECRETTOKENleakme`, `https://leak.example`) so any leak of the
 * upstream token, URL or body into a returned value or an error message is
 * greppable. The clock is injected, so retry instants are exact.
 */

const APP_ID = "42"
const WORKSPACE = "0f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"
const WORKSPACE_B = "1f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"
const PR_NUMBER = 12
const HEAD_SHA = "3c8e1f0a9b7d6e5c4b3a29180f1e2d3c4b5a6978"
const TOKEN_SECRET = "ghs_SECRETTOKENleakme"
const LEAK = "https://leak.example/x"
const NOW = 1_764_758_400_000 // 2025-12-03T10:00:00Z

const PR_PATH = `/repos/acme/widget/pulls/${PR_NUMBER}`
const RUNS_PATH = `/repos/acme/widget/commits/${HEAD_SHA}/check-runs`
const STATUS_PATH = `/repos/acme/widget/commits/${HEAD_SHA}/status`
const TOKEN_PATH = "/app/installations/777/access_tokens"
const TOKEN_PATH_B = "/app/installations/888/access_tokens"

let pem: string

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )
  const der = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  )
  let binary = ""
  for (const byte of der) {
    binary += String.fromCharCode(byte)
  }
  const body = btoa(binary)
    .replace(/(.{64})/g, "$1\n")
    .trimEnd()
  pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`
})

function testConfig(): GithubAppConfig {
  return {
    appId: APP_ID,
    privateKey: pem,
    bindings: [
      {
        workspaceId: WORKSPACE,
        installationId: "777",
        repositories: [{ id: "101", fullName: "acme/widget" }],
      },
      {
        workspaceId: WORKSPACE_B,
        installationId: "888",
        repositories: [{ id: "202", fullName: "globex/gadget" }],
      },
    ],
  }
}

interface Call {
  method: string
  url: string
  path: string
  search: string
  init: RequestInit
}

interface Scenario {
  token?: Response
  pr?: Response
  runs?: (call: Call) => Response
  status?: Response
}

function scenarioFetch(s: Scenario): {
  calls: Call[]
  fetchImpl: typeof fetch
} {
  const calls: Call[] = []
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input)
    const parsed = new URL(url)
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      path: parsed.pathname,
      search: parsed.search,
      init: init ?? {},
    }
    calls.push(call)
    const tokenPath = call.path === TOKEN_PATH || call.path === TOKEN_PATH_B
    if (call.method === "POST" && tokenPath) {
      return s.token ?? jsonResponse(200, { token: TOKEN_SECRET })
    }
    if (
      call.method === "GET" &&
      /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(call.path)
    ) {
      return s.pr ?? jsonResponse(200, prFixture())
    }
    if (call.method === "GET" && call.path.endsWith("/check-runs")) {
      return (
        s.runs?.(call) ??
        jsonResponse(200, runsFixture([["completed", "success"]]))
      )
    }
    if (call.method === "GET" && call.path.endsWith("/status")) {
      return s.status ?? jsonResponse(200, { state: "success", statuses: [] })
    }
    throw new Error(`unrouted ${call.method} ${call.path}`)
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function base64UrlJson(segment: string): string {
  return atob(segment.replace(/-/g, "+").replace(/_/g, "/"))
}

function jsonResponse(
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function prFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: PR_NUMBER,
    state: "open",
    merged_at: null,
    html_url: LEAK,
    head: {
      sha: HEAD_SHA,
      label: "leak.example:patch",
      repo: { id: 999, url: LEAK },
    },
    base: { repo: { id: 101, full_name: "acme/widget", url: LEAK } },
    ...overrides,
  }
}

function runsFixture(
  runs: Array<[string, string | null]>,
  total?: number,
): unknown {
  return {
    total_count: total ?? runs.length,
    check_runs: runs.map(([status, conclusion]) => ({
      status,
      conclusion,
      html_url: LEAK,
    })),
  }
}

function inspect(
  transport: { calls: Call[]; fetchImpl: typeof fetch },
  input?: {
    workspaceId?: string
    repositoryId?: string
    pullRequestNumber?: number
  },
  deps?: { deadlineMs?: number; now?: () => number },
) {
  const adapter = createGithubAppAdapter(testConfig(), {
    fetchImpl: transport.fetchImpl,
    now: () => NOW,
    ...deps,
  })
  return adapter.inspectPullRequest({
    workspaceId: WORKSPACE,
    repositoryId: "101",
    pullRequestNumber: PR_NUMBER,
    ...input,
  })
}

async function expectCode(
  promise: Promise<unknown>,
  code: "access_denied" | "temporary" | "invalid_response" | "rate_limited",
): Promise<GithubError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(GithubError)
  expect((error as GithubError).code).toBe(code)
  return error as GithubError
}

describe("pairing and network scope", () => {
  it.each([
    ["repository of the other workspace", { repositoryId: "202" }],
    ["unknown repository id", { repositoryId: "999" }],
    ["non canonical repository id", { repositoryId: "0101" }],
    [
      "unknown workspace",
      { workspaceId: "9f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d" },
    ],
    ["non canonical workspace id", { workspaceId: "main" }],
  ])("refuses %s before any network call", async (_label, input) => {
    const transport = scenarioFetch({})
    await expectCode(inspect(transport, input), "access_denied")
    expect(transport.calls).toHaveLength(0)
  })

  it("fetches a scoped installation token, then the PR, then checks in order", async () => {
    const transport = scenarioFetch({})
    await inspect(transport)
    expect(transport.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${TOKEN_PATH}`,
      `GET ${PR_PATH}`,
      `GET ${RUNS_PATH}`,
      `GET ${STATUS_PATH}`,
    ])
    const tokenCall = transport.calls[0]!
    expect(JSON.parse(String(tokenCall.init.body))).toEqual({
      repository_ids: [101],
      permissions: { pulls: "read", checks: "read", statuses: "read" },
    })
    for (const call of transport.calls) {
      const headers = call.init.headers as Record<string, string>
      expect(headers["x-github-api-version"]).toBe("2026-03-10")
      expect(call.init.redirect).toBe("error")
      expect(call.url.startsWith("https://api.github.com")).toBe(true)
      expect(call.url).not.toContain("leak.example")
    }
    // The JWT only authenticates the token exchange; the reads carry the
    // installation token, which never appears on the JWT call.
    const tokenHeaders = transport.calls[0]!.init.headers as Record<
      string,
      string
    >
    expect(tokenHeaders.authorization).toMatch(/^Bearer ey/)
    const jwt = tokenHeaders.authorization!.slice("Bearer ".length)
    expect(jwt.split(".")).toHaveLength(3)
    const payload = JSON.parse(base64UrlJson(jwt.split(".")[1]!))
    expect(payload.iss).toBe(APP_ID)
    for (const call of transport.calls.slice(1)) {
      const headers = call.init.headers as Record<string, string>
      expect(headers.authorization).toBe(`Bearer ${TOKEN_SECRET}`)
    }
  })

  it("uses the separate grant of each workspace (public and private repos)", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(200, {
        ...prFixture(),
        base: { repo: { id: 202, full_name: "globex/gadget" } },
      }),
    })
    await inspect(transport, { workspaceId: WORKSPACE_B, repositoryId: "202" })
    expect(transport.calls[0]!.path).toBe(TOKEN_PATH_B)
    expect(JSON.parse(String(transport.calls[0]!.init.body))).toEqual({
      repository_ids: [202],
      permissions: { pulls: "read", checks: "read", statuses: "read" },
    })
    expect(transport.calls[1]!.path).toBe(
      `/repos/globex/gadget/pulls/${PR_NUMBER}`,
    )
  })
})

describe("pull request validation", () => {
  it("refuses an unexpected base repository id before consulting checks", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(
        200,
        prFixture({ base: { repo: { id: 999, full_name: "acme/widget" } } }),
      ),
    })
    await expectCode(inspect(transport), "invalid_response")
    expect(transport.calls.map((c) => c.path)).toEqual([TOKEN_PATH, PR_PATH])
  })

  it("refuses an inconsistent base full name", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(
        200,
        prFixture({ base: { repo: { id: 101, full_name: "evil/widget" } } }),
      ),
    })
    await expectCode(inspect(transport), "invalid_response")
  })

  it("refuses a response number that does not match the request", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(200, prFixture({ number: 13 })),
    })
    await expectCode(inspect(transport), "invalid_response")
  })

  it("refuses a malformed head sha before consulting checks", async () => {
    for (const sha of ["zzz", "abc12", "", HEAD_SHA + "g".repeat(40)]) {
      const transport = scenarioFetch({
        pr: jsonResponse(200, prFixture({ head: { sha } })),
      })
      await expectCode(inspect(transport), "invalid_response")
      expect(transport.calls.map((c) => c.path)).toEqual([TOKEN_PATH, PR_PATH])
    }
  })

  it("treats a missing pull request as refused access", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(404, { message: LEAK }),
    })
    await expectCode(inspect(transport), "access_denied")
    expect(transport.calls.map((c) => c.path)).toEqual([TOKEN_PATH, PR_PATH])
  })

  it.each([
    ["open", { state: "open", merged_at: null }, "open"],
    ["closed", { state: "closed", merged_at: null }, "closed"],
    [
      "merged",
      { state: "closed", merged_at: "2026-12-01T00:00:00Z" },
      "merged",
    ],
  ])("reports a %s pull request", async (_label, pr, expected) => {
    const transport = scenarioFetch({ pr: jsonResponse(200, prFixture(pr)) })
    const result = await inspect(transport)
    expect(result.pullRequestState).toBe(expected)
    expect(result.headSha).toBe(HEAD_SHA)
  })
})

describe("checks summary", () => {
  async function summary(
    s: Scenario,
  ): Promise<{ state: string; retryAtMs?: number }> {
    const result = await inspect(scenarioFetch(s))
    return result.checks
  }

  it("reports none for a real joint absence (complete answers, zero each)", async () => {
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: new Response(null, { status: 204 }),
      }),
    ).resolves.toEqual({ state: "none" })
  })

  it("answers unknown, keeping the PR, when both check endpoints answer 404", async () => {
    const transport = scenarioFetch({
      runs: () => jsonResponse(404, { message: LEAK }),
      status: jsonResponse(404, { message: LEAK }),
    })
    const result = await inspect(transport)
    expect(result.checks).toEqual({ state: "unknown" })
    expect(result.headSha).toBe(HEAD_SHA)
    expect(result.pullRequestState).toBe("open")
    expect(result.pullRequestNumber).toBe(PR_NUMBER)
    expect(result.repositoryId).toBe("101")
    expect(result.baseRepoFullName).toBe("acme/widget")
  })

  it("answers unknown when only the check-runs endpoint answers 404", async () => {
    await expect(
      summary({ runs: () => jsonResponse(404, { message: LEAK }) }),
    ).resolves.toEqual({ state: "unknown" })
  })

  it("reports success when runs and status agree green", async () => {
    await expect(summary({})).resolves.toEqual({ state: "succeeded" })
  })

  it("lets failure prevail over pending and success", async () => {
    await expect(
      summary({
        runs: () =>
          jsonResponse(
            200,
            runsFixture([
              ["in_progress", null],
              ["completed", "success"],
              ["completed", "failure"],
            ]),
          ),
      }),
    ).resolves.toEqual({ state: "failed" })
  })

  it("lets pending prevail over success", async () => {
    await expect(
      summary({
        runs: () =>
          jsonResponse(
            200,
            runsFixture([
              ["queued", null],
              ["completed", "success"],
            ]),
          ),
      }),
    ).resolves.toEqual({ state: "pending" })
  })

  it("reports neutral when only neutral results exist", async () => {
    await expect(
      summary({
        runs: () =>
          jsonResponse(
            200,
            runsFixture([
              ["completed", "neutral"],
              ["completed", "skipped"],
            ]),
          ),
        status: new Response(null, { status: 204 }),
      }),
    ).resolves.toEqual({ state: "neutral" })
  })

  it("maps the legacy combined status, including error, on its own", async () => {
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, { state: "failure", statuses: [] }),
      }),
    ).resolves.toEqual({ state: "failed" })
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, { state: "error", statuses: [] }),
      }),
    ).resolves.toEqual({ state: "failed" })
  })

  it("lets the legacy pending state hold the line against green runs", async () => {
    await expect(
      summary({
        status: jsonResponse(200, { state: "pending", statuses: [] }),
      }),
    ).resolves.toEqual({ state: "pending" })
  })

  it("never concludes success on an unknown check-run shape", async () => {
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([["leaking", null]])),
      }),
    ).resolves.toEqual({ state: "unknown" })
    await expect(
      summary({
        runs: () => jsonResponse(200, { total_count: 1, check_runs: "leak" }),
      }),
    ).resolves.toEqual({ state: "unknown" })
  })

  it("never concludes success when the status response carries no signal", async () => {
    await expect(
      summary({ status: jsonResponse(200, { statuses: [] }) }),
    ).resolves.toEqual({ state: "unknown" })
  })

  it("caps pagination and answers unknown at the ceiling", async () => {
    const transport = scenarioFetch({
      runs: () =>
        jsonResponse(200, {
          total_count: 350,
          check_runs: Array.from({ length: 100 }, () => ({
            status: "completed",
            conclusion: "success",
            html_url: LEAK,
          })),
        }),
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
    expect(
      transport.calls.filter((c) => c.path.endsWith("/check-runs")),
    ).toHaveLength(3)
    expect(transport.calls.some((c) => c.search.includes("page=4"))).toBe(false)
  })

  it("follows pagination while it stays under the ceiling", async () => {
    const transport = scenarioFetch({
      runs: (call) => {
        const page = new URLSearchParams(call.search).get("page")
        return jsonResponse(
          200,
          page === "1"
            ? runsFixture([["completed", "success"]], 2)
            : runsFixture([["completed", "success"]], 2),
        )
      },
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("succeeded")
    expect(
      transport.calls.filter((c) => c.path.endsWith("/check-runs")),
    ).toHaveLength(2)
  })

  it("keeps the fresh head when the checks API fails after the PR answered", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(
        200,
        prFixture({ head: { sha: HEAD_SHA }, state: "open", merged_at: null }),
      ),
      runs: () => jsonResponse(500, { message: LEAK }),
    })
    const result = await inspect(transport)
    expect(result.headSha).toBe(HEAD_SHA)
    expect(result.pullRequestState).toBe("open")
    expect(result.checks.state).toBe("unknown")
  })

  it("carries the retry instant of a check-endpoint rate limit into the result", async () => {
    const result = await inspect(
      scenarioFetch({
        runs: () =>
          jsonResponse(
            403,
            { message: LEAK },
            {
              "x-ratelimit-remaining": "0",
              "retry-after": "120",
            },
          ),
      }),
    )
    expect(result.checks).toEqual({
      state: "unknown",
      retryAtMs: NOW + 120_000,
    })
  })

  it("answers unknown for a fork whose checks are refused", async () => {
    const result = await inspect(
      scenarioFetch({ runs: () => jsonResponse(403, { message: LEAK }) }),
    )
    expect(result.checks).toEqual({ state: "unknown" })
  })

  it("consults checks at the head sha and base repo the PR answered", async () => {
    const transport = scenarioFetch({})
    await inspect(transport)
    const paths = transport.calls.map((c) => c.path)
    expect(paths).toContain(RUNS_PATH)
    expect(paths).toContain(STATUS_PATH)
  })
})

describe("errors and limits", () => {
  it("maps a server error to a temporary failure without origin data", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(500, { message: LEAK }),
    })
    const error = await expectCode(inspect(transport), "temporary")
    expect(error.message).not.toContain(LEAK)
    expect(error.message).not.toContain("acme/widget")
    expect(error.message).not.toContain(TOKEN_SECRET)
    expect(error.message).not.toContain("Bearer")
  })

  it("maps a refused installation to access_denied", async () => {
    const transport = scenarioFetch({
      token: jsonResponse(403, { message: LEAK }),
    })
    await expectCode(inspect(transport), "access_denied")
  })

  it("maps a redirect answer to a temporary failure", async () => {
    const transport = scenarioFetch({
      token: new Response(null, { status: 302 }),
    })
    await expectCode(inspect(transport), "temporary")
  })

  it("maps an undecodable body to invalid_response", async () => {
    const transport = scenarioFetch({
      pr: new Response("{not json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    })
    await expectCode(inspect(transport), "invalid_response")
  })

  it("refuses a body above the response cap instead of concluding success", async () => {
    const transport = scenarioFetch({
      pr: new Response(JSON.stringify("x".repeat(3_000_000)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    })
    await expectCode(inspect(transport), "invalid_response")
  })

  it("gives up at the deadline even when the transport ignores the signal", async () => {
    const transport = scenarioFetch({})
    const never: Promise<Response> = new Promise(() => undefined)
    const hanging = {
      calls: transport.calls,
      fetchImpl: (async () => never) as unknown as typeof fetch,
    }
    await expectCode(
      inspect(hanging, undefined, { deadlineMs: 50 }),
      "temporary",
    )
  })

  it("computes the rate-limit retry instant from the headers over the injected clock", async () => {
    const floor = await expectCode(
      inspect(scenarioFetch({ token: jsonResponse(429, { message: LEAK }) })),
      "rate_limited",
    )
    expect(floor.retryAtMs).toBe(NOW + 60_000)

    const byReset = await expectCode(
      inspect(
        scenarioFetch({
          token: jsonResponse(
            429,
            { message: LEAK },
            {
              "x-ratelimit-reset": String(NOW / 1000 + 90),
            },
          ),
        }),
      ),
      "rate_limited",
    )
    expect(byReset.retryAtMs).toBe(NOW + 90_000)

    const byBoth = await expectCode(
      inspect(
        scenarioFetch({
          token: jsonResponse(
            429,
            { message: LEAK },
            {
              "retry-after": "30",
              "x-ratelimit-reset": String(NOW / 1000 + 300),
            },
          ),
        }),
      ),
      "rate_limited",
    )
    expect(byBoth.retryAtMs).toBe(NOW + 300_000)
  })

  it("ignores hostile retry headers and keeps the 60-second floor", async () => {
    const hostile: Array<Record<string, string>> = [
      { "retry-after": "abc" },
      { "retry-after": "100000000" },
      { "x-ratelimit-reset": "not-a-date" },
      { "x-ratelimit-reset": "1" },
      { "retry-after": "-5" },
    ]
    for (const headers of hostile) {
      const error = await expectCode(
        inspect(
          scenarioFetch({
            token: jsonResponse(429, { message: LEAK }, headers),
          }),
        ),
        "rate_limited",
      )
      expect(error.retryAtMs).toBe(NOW + 60_000)
    }
  })

  it("returns the inspection without the installation token or upstream prose", async () => {
    const result = await inspect(scenarioFetch({}))
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(TOKEN_SECRET)
    expect(serialized).not.toContain(LEAK)
    expect(serialized).not.toContain("Bearer")
    expect(Object.keys(result).sort()).toEqual([
      "baseRepoFullName",
      "checks",
      "headSha",
      "pullRequestNumber",
      "pullRequestState",
      "repositoryId",
    ])
    expect(result).toEqual({
      repositoryId: "101",
      baseRepoFullName: "acme/widget",
      pullRequestNumber: PR_NUMBER,
      pullRequestState: "open",
      headSha: HEAD_SHA,
      checks: { state: "succeeded" },
    })
  })
})
