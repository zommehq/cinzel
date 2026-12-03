import { generateKeyPairSync } from "node:crypto"
import { eq } from "drizzle-orm"
import { expect, test, vi } from "vitest"
import { linkGithubPr } from "@/server/commands/github-pr"
import { createIssue } from "@/server/commands/issue"
import { issueGithubPr } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { handleGithubPrCronRequest, startGithubPrCron } from "./github-pr-cron"

const now = new Date("2026-12-03T12:00:00Z")
const headSha = "a".repeat(40)
const grant = { installationId: "123", repositoryId: "456" }

function localEnv(): AppEnv {
  return {
    APP_URL: "http://127.0.0.1:3000",
    BETTER_AUTH_SECRET: "isolated-cron-test",
    DATABASE_URL: "file::memory:",
    ENV: "test",
  }
}

function cronRequest(
  method = "POST",
  headers: HeadersInit = { "x-edger-internal": "true" },
) {
  return new Request("https://cinzel.example/_internal/github-pr/tick", {
    headers,
    method,
  })
}

async function fixture() {
  const db = createMemoryDb()
  const { actor, teamId } = await seedOwner(db, { now })
  const issue = await createIssue(db, {
    actor,
    now,
    teamId,
    title: "Validate the packaged refresh",
  })
  const link = await linkGithubPr(db, {
    actor,
    issueId: issue.id,
    now,
    readGrant: async () => grant,
    url: "https://github.com/acme/widgets/pull/42",
    verify: async () => ({ prNumber: 42, repositoryId: grant.repositoryId }),
  })
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  })
  const env: AppEnv = {
    ...localEnv(),
    GITHUB_APP_ID: "789",
    GITHUB_APP_BINDINGS: JSON.stringify([
      {
        installationId: grant.installationId,
        repositories: [{ fullName: "acme/widgets", id: grant.repositoryId }],
        workspaceId: actor.workspaceId,
      },
    ]),
    GITHUB_APP_PRIVATE_KEY: privateKey,
  }
  return { db, env, link }
}

function syntheticResponse(input: Parameters<typeof fetch>[0]): Response {
  const url = new URL(input instanceof Request ? input.url : String(input))
  expect(url.origin).toBe("https://api.github.com")
  switch (url.pathname) {
    case "/app/installations/123/access_tokens":
      return Response.json({ token: "fixture-installation-token" })
    case "/repos/acme/widgets/pulls/42":
      return Response.json({
        base: { repo: { full_name: "acme/widgets", id: 456 } },
        head: { sha: headSha },
        merged_at: null,
        number: 42,
        state: "open",
      })
    case `/repos/acme/widgets/commits/${headSha}/check-runs`:
      return Response.json({
        check_runs: [
          {
            conclusion: "success",
            head_sha: headSha,
            id: 1,
            status: "completed",
          },
        ],
        total_count: 1,
      })
    case `/repos/acme/widgets/commits/${headSha}/status`:
      return new Response(null, { status: 204 })
    default:
      throw new Error("Unexpected address in the synthetic transport")
  }
}

test("the runtime boundary refuses web requests before reading configuration or the database", async () => {
  const env = vi.fn(localEnv)
  const getDatabase = vi.fn(() => {
    throw new Error("Unexpected database lookup")
  })
  const deps = { env, getDatabase }
  const refused = [
    await handleGithubPrCronRequest(cronRequest(), {
      ...deps,
      edgerBundle: false,
    }),
    await handleGithubPrCronRequest(cronRequest(), deps),
    await handleGithubPrCronRequest(cronRequest("POST", {}), {
      ...deps,
      edgerBundle: true,
    }),
    await handleGithubPrCronRequest(
      cronRequest("POST", {
        "x-edger-internal": "true",
        "x-forwarded-for": "192.0.2.1",
      }),
      { ...deps, edgerBundle: true },
    ),
  ]
  expect(refused.map((response) => response.status)).toEqual([
    404, 404, 404, 404,
  ])
  const wrongMethod = await handleGithubPrCronRequest(cronRequest("GET"), {
    ...deps,
    edgerBundle: true,
  })
  expect(wrongMethod.status).toBe(405)
  expect(wrongMethod.headers.get("allow")).toBe("POST")
  expect(env).not.toHaveBeenCalled()
  expect(getDatabase).not.toHaveBeenCalled()
})

test("an authorized EdgeR tick with no GitHub configuration never opens the database", async () => {
  const getDatabase = vi.fn(() => {
    throw new Error("Unexpected database lookup")
  })
  const fetchImpl = vi.fn<typeof fetch>()
  const response = await handleGithubPrCronRequest(cronRequest(), {
    edgerBundle: true,
    env: localEnv,
    fetchImpl,
    getDatabase,
  })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.json()).toEqual({ status: "off" })
  expect(getDatabase).not.toHaveBeenCalled()
  expect(fetchImpl).not.toHaveBeenCalled()
})

test("an authorized EdgeR tick persists PR and CI for the actual link", async () => {
  const { db, env, link } = await fixture()
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
    syntheticResponse(input),
  )
  const response = await handleGithubPrCronRequest(cronRequest(), {
    edgerBundle: true,
    env: () => env,
    fetchImpl: fetchImpl as typeof fetch,
    getDatabase: () => db,
    now: () => now,
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    inspected: 1,
    refreshed: 1,
    status: "ran",
  })
  const [saved] = await db
    .select()
    .from(issueGithubPr)
    .where(eq(issueGithubPr.id, link.id))
  expect(saved).toMatchObject({
    checkState: "succeeded",
    headSha,
    prState: "open",
  })
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})

test("EdgeR reports a sanitized refresh failure and retries on the next tick", async () => {
  const { db, env, link } = await fixture()
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
  const getDatabase = vi
    .fn(() => db)
    .mockImplementationOnce(() => {
      throw new Error("private-synthetic-database-detail")
    })
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
    syntheticResponse(input),
  )
  const deps = {
    edgerBundle: true,
    env: () => env,
    fetchImpl: fetchImpl as typeof fetch,
    getDatabase,
    now: () => now,
  }

  try {
    const failure = await handleGithubPrCronRequest(cronRequest(), deps)
    expect(failure.status).toBe(500)
    expect(failure.headers.get("cache-control")).toBe("no-store")
    expect(await failure.json()).toEqual({ status: "error" })
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "cinzel github PR refresh failed",
    )
    expect(fetchImpl).not.toHaveBeenCalled()

    const resumed = await handleGithubPrCronRequest(cronRequest(), deps)
    expect(resumed.status).toBe(200)
    const [saved] = await db
      .select()
      .from(issueGithubPr)
      .where(eq(issueGithubPr.id, link.id))
    expect(saved).toMatchObject({
      prState: "open",
      checkState: "succeeded",
      headSha,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  } finally {
    warning.mockRestore()
  }
})

test("Node schedules the same tick without piling up an interval that fires mid-refresh", async () => {
  const { db, env, link } = await fixture()
  const getDatabase = vi.fn(() => db)
  const timer = { unref: vi.fn() }
  const clearIntervalFn = vi.fn()
  const setIntervalFn = vi.fn((_fire: () => void, _ms: number) => timer)
  let releaseToken = () => {}
  const tokenGate = new Promise<void>((resolve) => {
    releaseToken = resolve
  })
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    await tokenGate
    return syntheticResponse(input)
  })
  const handle = startGithubPrCron({
    clearIntervalFn,
    env: () => env,
    fetchImpl: fetchImpl as typeof fetch,
    getDatabase,
    now: () => now,
    setIntervalFn,
  })
  try {
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    expect(setIntervalFn).toHaveBeenCalledWith(expect.any(Function), 15_000)
    expect(timer.unref).toHaveBeenCalledOnce()
    const fire = setIntervalFn.mock.calls[0]?.[0]
    expect(fire).toBeDefined()
    fire?.()
    expect(getDatabase).toHaveBeenCalledOnce()
    releaseToken()
    await vi.waitFor(async () => {
      const [saved] = await db
        .select()
        .from(issueGithubPr)
        .where(eq(issueGithubPr.id, link.id))
      expect(saved?.checkState).toBe("succeeded")
    })
    await vi.waitFor(() => {
      fire?.()
      expect(getDatabase).toHaveBeenCalledTimes(2)
    })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  } finally {
    releaseToken()
    handle.stop()
  }
  expect(clearIntervalFn).toHaveBeenCalledExactlyOnceWith(timer)
  setIntervalFn.mock.calls[0]?.[0]()
  expect(getDatabase).toHaveBeenCalledTimes(2)
})
