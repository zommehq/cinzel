import { beforeAll, describe, expect, it } from "vitest"
import { githubPrNumberMax } from "@/lib/github-pr"
import { createGithubAppAdapter, GithubError } from "./api"
import type { GithubAppConfig } from "./config"

/**
 * The adapter is tested against an injected fake fetch only: no socket
 * leaves the process. Hostile payloads carry harmless sentinels
 * (`ghs_SECRETTOKENleakme`, `https://leak.example`) so any leak of the
 * upstream token, URL or body into a returned value or an error message is
 * greppable. The clock is injected, so retry instants are exact. Fixtures
 * carry the full provider shape (`id`, `head_sha`, `sha`, `total_count`,
 * `statuses`): the adapter validates it and refuses a signal it cannot tie
 * to the head it just observed.
 */

const APP_ID = "42"
const WORKSPACE = "0f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"
const WORKSPACE_B = "1f51a3c2-9a3d-4b1e-8c2f-6d4e0b1a2c3d"
const PR_NUMBER = 12
const HEAD_SHA = "3c8e1f0a9b7d6e5c4b3a29180f1e2d3c4b5a6978"
const OTHER_SHA = "ffffffffffffffffffffffffffffffffffffffff"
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

/** The exact token-exchange body the GitHub contract requires (F4). */
const SPEC_TOKEN_KEYS = ["checks", "pull_requests", "statuses"]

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
      if (s.token !== undefined) {
        return s.token
      }
      // The fake refuses a request the real API would refuse: a divergent
      // permission key or a repository list that is not the single bound id
      // never earns a token here (F4).
      const body = JSON.parse(String(init?.body)) as {
        repository_ids?: unknown
        permissions?: Record<string, unknown>
      }
      const ids = body.repository_ids
      const permissions = body.permissions
      const scoped =
        Array.isArray(ids) &&
        ids.length === 1 &&
        (ids[0] === 101 || ids[0] === 202) &&
        permissions !== undefined &&
        Object.keys(permissions).sort().join(",") ===
          SPEC_TOKEN_KEYS.join(",") &&
        Object.values(permissions).every((value) => value === "read")
      if (!scoped) {
        return jsonResponse(422, { message: "divergent token request" })
      }
      return jsonResponse(200, { token: TOKEN_SECRET })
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
      return s.status ?? jsonResponse(200, statusEmptyFixture())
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

function prFixture(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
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

interface RunsOptions {
  total?: number
  idStart?: number
  headSha?: string
}

function runsFixture(
  runs: Array<[string, string | null]>,
  options: RunsOptions = {},
): unknown {
  const idStart = options.idStart ?? 1
  return {
    total_count: options.total ?? runs.length,
    check_runs: runs.map(([status, conclusion], index) => ({
      id: idStart + index,
      head_sha: options.headSha ?? HEAD_SHA,
      status,
      conclusion,
      html_url: LEAK,
    })),
  }
}

/** A combined-status answer carrying `count` real statuses (state summarizes). */
function statusFixture(
  state: string,
  count = 1,
  sha = HEAD_SHA,
): Record<string, unknown> {
  return {
    state,
    sha,
    total_count: count,
    statuses: Array.from({ length: count }, () => ({ state, url: LEAK })),
  }
}

/**
 * The answer GitHub really sends when no status exists: the summary field
 * says pending while both containers are zero (F2 observation).
 */
function statusEmptyFixture(sha = HEAD_SHA): Record<string, unknown> {
  return { state: "pending", sha, total_count: 0, statuses: [] }
}

/** A body stream that never ends and whose cancel never resolves (F8). */
function uncooperativeBody(totalBytes: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const per = 1_048_576
      for (let sent = 0; sent < totalBytes; sent += per) {
        controller.enqueue(new Uint8Array(per))
      }
    },
    cancel: () => new Promise<undefined>(() => undefined),
  })
}

/**
 * A capped-path stream that counts its own cancellation, so a cleanup that
 * never reaches the locked stream is visible (F5). `hangAfterBytes` stalls
 * the second read to exercise the deadline path; `rejectCancel` makes the
 * cleanup itself reject.
 */
function trackingBody(
  totalBytes: number,
  options: { rejectCancel?: boolean; hangAfterBytes?: boolean } = {},
): { stream: ReadableStream<Uint8Array>; cancelCalls: { value: number } } {
  const cancelCalls = { value: 0 }
  const cancel = (): Promise<undefined> => {
    cancelCalls.value += 1
    if (options.rejectCancel === true) {
      return Promise.reject(new Error("leakme-cancel-me"))
    }
    return new Promise<undefined>(() => undefined)
  }
  const stream = new ReadableStream<Uint8Array>(
    options.hangAfterBytes === true
      ? {
          start(controller) {
            controller.enqueue(new Uint8Array(64))
          },
          pull: () => new Promise<undefined>(() => undefined),
          cancel,
        }
      : {
          start(controller) {
            const per = 1_048_576
            for (let sent = 0; sent < totalBytes; sent += per) {
              controller.enqueue(new Uint8Array(per))
            }
          },
          cancel,
        },
  )
  return { stream, cancelCalls }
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
    // The exact provider contract: one repository id and the three read
    // permissions under their real REST keys (F4). The fake refuses any
    // divergence with a 422 before minting a token.
    expect(JSON.parse(String(tokenCall.init.body))).toEqual({
      repository_ids: [101],
      permissions: {
        pull_requests: "read",
        checks: "read",
        statuses: "read",
      },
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
      permissions: {
        pull_requests: "read",
        checks: "read",
        statuses: "read",
      },
    })
    expect(transport.calls[1]!.path).toBe(
      `/repos/globex/gadget/pulls/${PR_NUMBER}`,
    )
  })

  it("accepts the base repository name in another case when the id matches (F5)", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(
        200,
        prFixture({ base: { repo: { id: 101, full_name: "Acme/Widget" } } }),
      ),
    })
    const result = await inspect(transport)
    expect(result.baseRepoFullName).toBe("acme/widget")
    expect(result.checks.state).toBe("succeeded")
  })

  it("accepts the shared twelve-digit PR number at the bound", async () => {
    const transport = scenarioFetch({
      pr: jsonResponse(200, prFixture({ number: githubPrNumberMax })),
    })
    const result = await inspect(transport, {
      pullRequestNumber: githubPrNumberMax,
    })
    expect(transport.calls[1]!.path).toBe(
      `/repos/acme/widget/pulls/${githubPrNumberMax}`,
    )
    expect(result.pullRequestNumber).toBe(githubPrNumberMax)
  })

  it.each([
    ["zero", 0],
    ["above the twelve-digit bound", githubPrNumberMax + 1],
    ["fractional", 1.5],
  ])(
    "refuses PR number %s without any network call",
    async (_label, number) => {
      const transport = scenarioFetch({})
      await expectCode(
        inspect(transport, { pullRequestNumber: number }),
        "invalid_response",
      )
      expect(transport.calls).toHaveLength(0)
    },
  )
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

  it("refuses a 64-hex sha the persistence contract cannot store (F6)", async () => {
    const sha64 = "ab".repeat(32)
    expect(sha64).toHaveLength(64)
    const transport = scenarioFetch({
      pr: jsonResponse(200, prFixture({ head: { sha: sha64 } })),
    })
    await expectCode(inspect(transport), "invalid_response")
    expect(transport.calls.map((c) => c.path)).toEqual([TOKEN_PATH, PR_PATH])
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

  it("reports none when the status answers the observed zero-status shape", async () => {
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, statusEmptyFixture()),
      }),
    ).resolves.toEqual({ state: "none" })
  })

  it("reads zero statuses beside green runs as green, not pending (F2)", async () => {
    await expect(
      summary({ status: jsonResponse(200, statusEmptyFixture()) }),
    ).resolves.toEqual({ state: "succeeded" })
  })

  it("keeps a real pending status over green runs (F2 control)", async () => {
    await expect(
      summary({ status: jsonResponse(200, statusFixture("pending")) }),
    ).resolves.toEqual({ state: "pending" })
  })

  it("refuses zero-status absence when the aggregate state is not a usable pending (F1)", async () => {
    // The observed zero answer is exactly `pending` over zero containers.
    // A missing, foreign or mistyped summary — or one claiming a verdict
    // with nothing to back it — is a contradictory envelope, not an
    // absence, even beside green runs.
    for (const state of [undefined, "leaking", true, "success"]) {
      await expect(
        summary({
          status: jsonResponse(200, {
            ...statusEmptyFixture(),
            state,
          }),
        }),
      ).resolves.toEqual({ state: "unknown" })
    }
  })

  it("keeps the PR and head when the zero-status envelope contradicts its state (F1)", async () => {
    const transport = scenarioFetch({
      status: jsonResponse(200, {
        ...statusEmptyFixture(),
        state: "success",
      }),
    })
    const result = await inspect(transport)
    expect(result.checks).toEqual({ state: "unknown" })
    expect(result.headSha).toBe(HEAD_SHA)
    expect(result.pullRequestState).toBe("open")
  })

  it("maps a legacy green over zero runs on its own (F3)", async () => {
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, statusFixture("success")),
      }),
    ).resolves.toEqual({ state: "succeeded" })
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
        status: jsonResponse(200, statusFixture("failure")),
      }),
    ).resolves.toEqual({ state: "failed" })
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, statusFixture("error")),
      }),
    ).resolves.toEqual({ state: "failed" })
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

  it("never concludes success when the status response omits its shape", async () => {
    // No total_count, no usable state: the answer cannot be trusted.
    await expect(
      summary({ status: jsonResponse(200, { statuses: [], sha: HEAD_SHA }) }),
    ).resolves.toEqual({ state: "unknown" })
    await expect(
      summary({
        status: jsonResponse(200, {
          state: "success",
          sha: HEAD_SHA,
          total_count: 1,
          statuses: [{ context: "no-state" }],
        }),
      }),
    ).resolves.toEqual({ state: "unknown" })
  })

  it("answers unknown when the legacy status count disagrees with valid items", async () => {
    await expect(
      summary({
        status: jsonResponse(200, {
          ...statusFixture("success"),
          total_count: 2,
        }),
      }),
    ).resolves.toEqual({ state: "unknown" })
  })

  it.each(["failure", "error", "pending"])(
    "never trusts an aggregate success with a legacy status of %s",
    async (state) => {
      await expect(
        summary({
          status: jsonResponse(200, {
            ...statusFixture("success"),
            statuses: [{ state }],
          }),
        }),
      ).resolves.toEqual({ state: "unknown" })
    },
  )

  it.each([
    { declared: "failure", items: ["failure", "pending"], expected: "failed" },
    { declared: "failure", items: ["pending", "failure"], expected: "failed" },
    { declared: "pending", items: ["pending", "success"], expected: "pending" },
    { declared: "pending", items: ["success", "pending"], expected: "pending" },
    { declared: "pending", items: ["failure", "pending"], expected: "unknown" },
  ])(
    "checks legacy precedence for $items with a declared $declared status",
    async ({ declared, items, expected }) => {
      await expect(
        summary({
          status: jsonResponse(200, {
            state: declared,
            sha: HEAD_SHA,
            total_count: items.length,
            statuses: items.map((state) => ({ state })),
          }),
        }),
      ).resolves.toEqual({ state: expected })
    },
  )

  it("refuses a green from a check run tied to another head (F3)", async () => {
    const transport = scenarioFetch({
      runs: () =>
        jsonResponse(
          200,
          runsFixture([["completed", "success"]], { headSha: OTHER_SHA }),
        ),
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
    expect(result.headSha).toBe(HEAD_SHA)
  })

  it("refuses a check run whose head_sha is missing or malformed (F3)", async () => {
    for (const broken of [
      { head_sha: OTHER_SHA },
      { head_sha: "abc" },
      { head_sha: undefined },
    ]) {
      const transport = scenarioFetch({
        runs: () => {
          const fixture = runsFixture([["completed", "success"]]) as {
            total_count: number
            check_runs: Array<Record<string, unknown>>
          }
          const item = fixture.check_runs[0]!
          delete item.head_sha
          Object.assign(item, broken)
          return jsonResponse(200, fixture)
        },
      })
      const result = await inspect(transport)
      expect(result.checks.state).toBe("unknown")
    }
  })

  it("refuses a combined status reported for another sha (F3)", async () => {
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, statusFixture("failure", 1, OTHER_SHA)),
      }),
    ).resolves.toEqual({ state: "unknown" })
    await expect(
      summary({
        runs: () => jsonResponse(200, runsFixture([])),
        status: jsonResponse(200, { ...statusEmptyFixture(), sha: undefined }),
      }),
    ).resolves.toEqual({ state: "unknown" })
  })

  it("answers unknown when page two is a 204 after results were announced (F3)", async () => {
    const transport = scenarioFetch({
      runs: (call) =>
        new URLSearchParams(call.search).get("page") === "1"
          ? jsonResponse(
              200,
              runsFixture([["completed", "success"]], { total: 2 }),
            )
          : new Response(null, { status: 204 }),
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
  })

  it("answers unknown on a check run id repeated across pages (F3)", async () => {
    const transport = scenarioFetch({
      // Both pages carry the same id: the provider lost its position.
      runs: () =>
        jsonResponse(
          200,
          runsFixture([["completed", "success"]], { total: 2, idStart: 1 }),
        ),
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
  })

  it("answers unknown when the announced total shrinks below what arrived (F3)", async () => {
    // Exactly two items arrive while the total is announced 3 then 2: the
    // only rule the answer breaks is the shrink itself, never the count.
    const transport = scenarioFetch({
      runs: (call) =>
        new URLSearchParams(call.search).get("page") === "1"
          ? jsonResponse(
              200,
              runsFixture(
                [
                  ["completed", "success"],
                  ["completed", "success"],
                ],
                { total: 3, idStart: 1 },
              ),
            )
          : jsonResponse(200, runsFixture([], { total: 2 })),
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
  })

  it("answers unknown when the page count diverges from the announced total (F3)", async () => {
    // Same head, unique ids, valid items: only the count contradicts.
    const transport = scenarioFetch({
      runs: () =>
        jsonResponse(
          200,
          runsFixture(
            [
              ["completed", "success"],
              ["completed", "success"],
            ],
            { total: 1 },
          ),
        ),
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
  })

  it("answers unknown on a check run with id zero (F3)", async () => {
    const transport = scenarioFetch({
      runs: () => {
        const fixture = runsFixture([["completed", "success"]]) as {
          total_count: number
          check_runs: Array<Record<string, unknown>>
        }
        fixture.check_runs[0]!.id = 0
        return jsonResponse(200, fixture)
      },
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
  })

  it("answers unknown on a check run without any state in a valid envelope (F3)", async () => {
    const transport = scenarioFetch({
      runs: () => {
        const fixture = runsFixture([["completed", "success"]]) as {
          total_count: number
          check_runs: Array<Record<string, unknown>>
        }
        delete fixture.check_runs[0]!.status
        delete fixture.check_runs[0]!.conclusion
        return jsonResponse(200, fixture)
      },
    })
    const result = await inspect(transport)
    expect(result.checks.state).toBe("unknown")
  })

  it("caps pagination and answers unknown at the ceiling", async () => {
    const transport = scenarioFetch({
      runs: (call) =>
        jsonResponse(200, {
          total_count: 350,
          check_runs: Array.from({ length: 100 }, (_unused, index) => ({
            id:
              (Number(new URLSearchParams(call.search).get("page")) - 1) * 100 +
              index +
              1,
            head_sha: HEAD_SHA,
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
      runs: (call) =>
        jsonResponse(
          200,
          runsFixture([["completed", "success"]], {
            total: 2,
            idStart:
              new URLSearchParams(call.search).get("page") === "1" ? 1 : 2,
          }),
        ),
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

  it("classifies a 403 with a valid Retry-After as rate limit over quota (F7)", async () => {
    const error = await expectCode(
      inspect(
        scenarioFetch({
          token: jsonResponse(
            403,
            { message: LEAK },
            { "retry-after": "90", "x-ratelimit-remaining": "50" },
          ),
        }),
      ),
      "rate_limited",
    )
    expect(error.retryAtMs).toBe(NOW + 90_000)
  })

  it("keeps the rate limit when the error body never arrives (F7, F8)", async () => {
    const started = Date.now()
    const error = await expectCode(
      inspect(
        scenarioFetch({
          token: new Response(uncooperativeBody(4_000_000), {
            status: 429,
            headers: { "retry-after": "120" },
          }),
        }),
      ),
      "rate_limited",
    )
    expect(error.retryAtMs).toBe(NOW + 120_000)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it("ends a temporary failure fast even when its body stream is uncooperative (F8)", async () => {
    const started = Date.now()
    await expectCode(
      inspect(
        scenarioFetch({
          token: new Response(uncooperativeBody(1_000), { status: 500 }),
        }),
      ),
      "temporary",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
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

  it("maps a mid-body stream failure to temporary without leaking the cause (F2)", async () => {
    const transport = scenarioFetch({
      pr: new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x7b]))
            controller.error(new Error("leakme-stream-cause"))
          },
        }),
        { status: 200 },
      ),
    })
    const error = await expectCode(inspect(transport), "temporary")
    expect(error.message).not.toContain("leakme")
  })

  it("maps invalid UTF-8 in a 200 body to invalid_response (F2)", async () => {
    const marker = "bad-utf8-fixture"
    const payload = JSON.stringify(prFixture({ html_url: marker }))
    const bytes = new TextEncoder().encode(payload)
    // Replace one character in an ignored string field. A lossy decoder
    // would still produce valid JSON and an otherwise authorized PR.
    bytes[payload.indexOf(marker)] = 0xff
    const transport = scenarioFetch({
      pr: new Response(bytes, { status: 200 }),
    })
    const error = await expectCode(inspect(transport), "invalid_response")
    expect(error.message).not.toContain("leakme")
  })

  it("cancels the locked stream through the reader on the cap path (F5)", async () => {
    const body = trackingBody(3_000_000)
    const transport = scenarioFetch({
      pr: new Response(body.stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    })
    await expectCode(inspect(transport), "invalid_response")
    expect(body.cancelCalls.value).toBe(1)
  })

  it("swallows a stream cleanup that rejects on the cap path (F5)", async () => {
    const body = trackingBody(3_000_000, { rejectCancel: true })
    const transport = scenarioFetch({
      pr: new Response(body.stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    })
    const error = await expectCode(inspect(transport), "invalid_response")
    expect(body.cancelCalls.value).toBe(1)
    expect(error.message).not.toContain("leakme")
  })

  it("cancels the locked stream when the read deadline fires (F5)", async () => {
    const body = trackingBody(0, { hangAfterBytes: true })
    const transport = scenarioFetch({
      pr: new Response(body.stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    })
    await expectCode(
      inspect(transport, undefined, { deadlineMs: 50 }),
      "temporary",
    )
    expect(body.cancelCalls.value).toBe(1)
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

  it("returns within the deadline when the capped body's cancel never resolves (F8)", async () => {
    const started = Date.now()
    await expectCode(
      inspect(
        scenarioFetch({
          pr: new Response(uncooperativeBody(3_000_000), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        }),
        undefined,
        { deadlineMs: 1_000 },
      ),
      "invalid_response",
    )
    expect(Date.now() - started).toBeLessThan(1_000)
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
