// CIN-139 issue-card surface: the three server functions run the real domain
// commands over a real in-memory SQLite (loaded from `drizzle/*.sql`), on the
// real GitHub App adapter; only the session, the env, the provider and the
// transport are held down. The transport is imitated at `fetch`: every route
// answers through the recorded fixture routes, and every call is recorded by
// method and pathname, so the order of reads and the absence of network are
// both provable.
import { and, eq, inArray } from "drizzle-orm"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest"
import {
  GITHUB_PR_LINKED_EVENT,
  GITHUB_PR_UNLINKED_EVENT,
} from "@/server/commands/github-pr"
import { createIssue } from "@/server/commands/issue"
import type { AppDatabase } from "@/server/commands/types"
import { activityEvent, issueGithubPr } from "@/server/db/schema"
import { UnauthorizedError } from "@/server/errors"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"

const { envState, getDb, requireWorkspaceMember, fetchCalls, removeCalls } =
  vi.hoisted(() => ({
    /** Mutable env behind the mocked `@/server/env`: tests set the keys. */
    envState: {} as Record<string, string>,
    getDb: vi.fn(),
    requireWorkspaceMember: vi.fn(),
    /** `METHOD /pathname` per transport call, in call order. */
    fetchCalls: [] as string[],
    /** Every input the removal handler forwarded to the command. */
    removeCalls: [] as Array<Record<string, unknown>>,
  }))

vi.mock("@tanstack/react-start", () => {
  const builder = {
    handler: (handler: unknown) => handler,
    validator: () => builder,
  }
  return { createServerFn: () => builder }
})
vi.mock("@/server/env", () => ({ getEnv: () => envState }))
vi.mock("@/server/db-provider", () => ({ getDb }))
vi.mock("@/server/session", () => ({ requireWorkspaceMember }))
// The commands run for real; the removal is only wrapped to record what the
// handler forwards (the amendment's `linkId` proof).
vi.mock("@/server/commands/github-pr", async (importOriginal) => {
  const mod =
    await importOriginal<typeof import("@/server/commands/github-pr")>()
  return {
    ...mod,
    removeGithubPrLink: (
      db: Parameters<typeof mod.removeGithubPrLink>[0],
      input: Parameters<typeof mod.removeGithubPrLink>[1],
    ) => {
      removeCalls.push({ ...input })
      return mod.removeGithubPrLink(db, input)
    },
  }
})

import {
  getIssueGithubPrFn,
  linkIssueGithubPrFn,
  linkIssueGithubPrInput,
  removeIssueGithubPrFn,
  removeIssueGithubPrInput,
} from "./github-pr-fns"

const TOKEN_SECRET = "ghs_fixture-token"
const HEAD_SHA = "f".repeat(40)
const PR_URL = "https://github.com/zomme/cinzel/pull/42"

let appKeyPem = ""

function derToPem(der: ArrayBuffer): string {
  const bytes = new Uint8Array(der)
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  const body = btoa(binary)
    .replace(/(.{64})/g, "$1\n")
    .trimEnd()
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`
}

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
  appKeyPem = derToPem(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
})

interface Route {
  body?: unknown
  headers?: Record<string, string>
  status: number
}

let routes: Record<"checks" | "pr" | "status" | "token", Route>

function defaultRoutes(): typeof routes {
  return {
    checks: { body: { check_runs: [], total_count: 0 }, status: 200 },
    pr: {
      body: {
        head: { sha: HEAD_SHA },
        number: 42,
        state: "open",
        base: { repo: { full_name: "zomme/cinzel", id: 100 } },
      },
      status: 200,
    },
    status: { body: { state: "success" }, status: 200 },
    token: {
      body: { expires_at: "2026-12-03T00:00:00Z", token: TOKEN_SECRET },
      status: 200,
    },
  }
}

async function transport(
  url: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const path = new URL(String(url))
  fetchCalls.push(`${String(init?.method ?? "GET")} ${path.pathname}`)
  const route = path.pathname.endsWith("/access_tokens")
    ? routes.token
    : path.pathname.includes("/pulls/")
      ? routes.pr
      : path.pathname.endsWith("/check-runs")
        ? routes.checks
        : routes.status
  if (route.body === undefined) {
    return new Response(null, { headers: route.headers, status: route.status })
  }
  return new Response(JSON.stringify(route.body), {
    headers: route.headers,
    status: route.status,
  })
}

beforeEach(() => {
  routes = defaultRoutes()
  fetchCalls.length = 0
  removeCalls.length = 0
  vi.stubGlobal("fetch", transport)
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const key of Object.keys(envState)) delete envState[key]
  getDb.mockReset()
  requireWorkspaceMember.mockReset()
})

/** One workspace, one owner member, one issue; the config binds that repo. */
async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const issue = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Ship the PR link",
  })
  getDb.mockReturnValue(db)
  requireWorkspaceMember.mockResolvedValue({ actor: owner.actor })
  return { db, issue, owner }
}

function bindWorkspace(
  workspaceId: string,
  repositories: Array<{ fullName: string; id: string }>,
  installationId: string,
) {
  return { installationId, repositories, workspaceId }
}

function githubConfig(bindings: unknown) {
  envState.GITHUB_APP_ID = "777"
  envState.GITHUB_APP_PRIVATE_KEY = appKeyPem
  envState.GITHUB_APP_BINDINGS = JSON.stringify(bindings)
}

function boundAs(ownerWorkspaceId: string) {
  githubConfig([
    bindWorkspace(
      ownerWorkspaceId,
      [{ fullName: "zomme/cinzel", id: "100" }],
      "5001",
    ),
  ])
}

async function linkRows(db: AppDatabase) {
  return db.select().from(issueGithubPr)
}

/** The link-trail events of the issue, oldest first. */
async function prEventTypes(db: AppDatabase, issueId: string) {
  const rows = await db
    .select({ type: activityEvent.type })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.issueId, issueId),
        inArray(activityEvent.type, [
          GITHUB_PR_LINKED_EVENT,
          GITHUB_PR_UNLINKED_EVENT,
        ]),
      ),
    )
    .orderBy(activityEvent.createdAt, activityEvent.id)
  return rows.map((row) => row.type)
}

describe("getIssueGithubPrFn", () => {
  test("sem configuração válida a leitura vem desligada e nenhuma rede sai", async () => {
    const { db, issue } = await fixture()
    // Ausente: nenhum nome.
    await expect(
      getIssueGithubPrFn({ data: { issueId: issue.id } }),
    ).resolves.toEqual({
      enabled: false,
      link: null,
    })
    // Metade do trio: o parser recusa e a feature segue desligada.
    envState.GITHUB_APP_ID = "777"
    await expect(
      getIssueGithubPrFn({ data: { issueId: issue.id } }),
    ).resolves.toEqual({
      enabled: false,
      link: null,
    })
    // Terço malformed: bindings não-JSON.
    githubConfig("{no-json")
    await expect(
      getIssueGithubPrFn({ data: { issueId: issue.id } }),
    ).resolves.toEqual({
      enabled: false,
      link: null,
    })
    // Trio parseável, mas o workspace autenticado não consta dele.
    githubConfig([
      bindWorkspace(
        "00000000-0000-4000-8000-000000000000",
        [{ fullName: "other/repo", id: "200" }],
        "5002",
      ),
    ])
    await expect(
      getIssueGithubPrFn({ data: { issueId: issue.id } }),
    ).resolves.toEqual({
      enabled: false,
      link: null,
    })
    expect(await linkRows(db)).toEqual([])
    expect(fetchCalls).toEqual([])
  })

  test("a leitura nega quem não é membro antes de tocar o banco", async () => {
    const { issue } = await fixture()
    boundAs("00000000-0000-4000-8000-000000000000")
    requireWorkspaceMember.mockRejectedValueOnce(new UnauthorizedError())
    getDb.mockClear()
    await expect(
      getIssueGithubPrFn({ data: { issueId: issue.id } }),
    ).rejects.toMatchObject({
      key: "errors.common.unauthorized",
    })
    expect(getDb).not.toHaveBeenCalled()
    expect(fetchCalls).toEqual([])
  })

  test("a leitura nega outra conta de outro workspace antes de qualquer rede", async () => {
    const { db, issue, owner } = await fixture()
    const other = await seedOwner(db)
    boundAs(owner.workspaceId)
    requireWorkspaceMember.mockResolvedValue({ actor: other.actor })
    // Mutation captured: skipping the issue's workspace check would let a
    // foreign account read another workspace's link (and its cache).
    const error = await getIssueGithubPrFn({
      data: { issueId: issue.id },
    }).then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({ key: expect.stringMatching(/^errors\./) })
    expect([403, 404]).toContain((error as { status?: number })?.status)
    expect(fetchCalls).toEqual([])
  })

  test("leitura autorizada traz o cache do scheduler sem tocar a rede", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    const linked = await linkIssueGithubPrFn({
      data: {
        issueId: issue.id,
        url: "https://GitHub.com/Zomme/Cinzel/pull/42/?expand#top",
      },
    })
    expect(linked).toMatchObject({
      availability: "available",
      canonicalUrl: PR_URL,
      prNumber: 42,
    })
    // The scheduler's last good read, fixed so the read can be proven alone.
    const readAt = new Date(Date.UTC(2026, 11, 3, 11))
    const nextReadAt = new Date(Date.UTC(2026, 11, 3, 12))
    await db
      .update(issueGithubPr)
      .set({
        checkState: "failed",
        headSha: "a".repeat(40),
        lastReadAt: readAt,
        nextReadAt,
        prState: "open",
      })
      .where(eq(issueGithubPr.id, linked.id))
    fetchCalls.length = 0
    const view = await getIssueGithubPrFn({ data: { issueId: issue.id } })
    expect(view.enabled).toBe(true)
    expect(view.link).toMatchObject({
      availability: "available",
      canonicalUrl: PR_URL,
      checkState: "failed",
      headSha: "a".repeat(40),
      id: linked.id,
      prNumber: 42,
      prState: "open",
    })
    // [clock] the read keeps the freshness markers exactly as they were: no
    // refresh starts, nothing is rewritten by the read.
    expect(view.link).toMatchObject({ lastReadAt: readAt, nextReadAt })
    expect(fetchCalls).toEqual([])
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.lastReadAt).toEqual(readAt)
    expect(rows[0]?.nextReadAt).toEqual(nextReadAt)
  })

  test("vínculo com concessão revogada lê indisponível sem rede e pode ser removido", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    const linked = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    })
    // The grant is revoked: the workspace leaves the configuration.
    githubConfig([
      bindWorkspace(
        "00000000-0000-4000-8000-000000000000",
        [{ fullName: "other/repo", id: "200" }],
        "5002",
      ),
    ])
    fetchCalls.length = 0
    const view = await getIssueGithubPrFn({ data: { issueId: issue.id } })
    expect(view.enabled).toBe(false)
    // The opaque marker only: url, number and cache stay hidden.
    expect(view.link).toEqual({
      availability: "unavailable",
      linkId: linked.id,
    })
    expect(fetchCalls).toEqual([])
    // [lifetime] removal of an unavailable link stays authorized and refaz
    // nothing external.
    await expect(
      removeIssueGithubPrFn({ data: { issueId: issue.id, linkId: linked.id } }),
    ).resolves.toBeUndefined()
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_UNLINKED_EVENT,
    ])
    expect(fetchCalls).toEqual([])
    // Amendment: the handler forwards the whole validated input, linkId in.
    const forwarded = removeCalls.at(-1)
    expect(forwarded).toMatchObject({ issueId: issue.id, linkId: linked.id })
    expect(Object.keys(forwarded ?? {}).sort()).toEqual([
      "actor",
      "issueId",
      "linkId",
    ])
  })
})

describe("linkIssueGithubPrFn", () => {
  test("vincular autorizado só lê o GitHub, grava linha e evento único, e não vaza nada", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    const view = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    })
    // [crash] every call before persistence is a read of the provider, in
    // order: token exchange, the pull request, then the two check sources.
    expect(fetchCalls).toEqual([
      "POST /app/installations/5001/access_tokens",
      "GET /repos/zomme/cinzel/pulls/42",
      `GET /repos/zomme/cinzel/commits/${HEAD_SHA}/check-runs`,
      `GET /repos/zomme/cinzel/commits/${HEAD_SHA}/status`,
    ])
    const rows = await linkRows(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      availability: "available",
      installationId: "5001",
      issueId: issue.id,
      prNumber: 42,
      prUrl: PR_URL,
      repositoryId: "100",
      workspaceId: owner.workspaceId,
    })
    expect(await prEventTypes(db, issue.id)).toEqual([GITHUB_PR_LINKED_EVENT])
    expect(view).toMatchObject({
      availability: "available",
      canonicalUrl: PR_URL,
      checkState: null,
      headSha: null,
      prNumber: 42,
      prState: null,
    })
    // Nothing of the transport, the installation or the key crosses back.
    const serialized = JSON.stringify(view)
    expect(serialized).not.toContain(TOKEN_SECRET)
    expect(serialized).not.toContain("5001")
    expect(serialized).not.toContain("PRIVATE KEY")
    expect(serialized).not.toContain(appKeyPem.slice(33, 60))
    expect(view).not.toHaveProperty("installationId")
    expect(view).not.toHaveProperty("repositoryId")
  })

  test("repetição idempotente preserva vínculo, linha e atividade única", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    const first = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    })
    // [retry] a repeated link re-verifies and converges on the same row.
    const second = await linkIssueGithubPrFn({
      data: {
        issueId: issue.id,
        url: "https://github.com/zomme/cinzel/pull/42/",
      },
    })
    expect(second.id).toBe(first.id)
    expect(await linkRows(db)).toHaveLength(1)
    expect(await prEventTypes(db, issue.id)).toEqual([GITHUB_PR_LINKED_EVENT])
  })

  test("URL inválida recusa antes de rede e sem gravar nada", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    for (const url of [
      "https://gitlab.com/zomme/cinzel/pull/42", // wrong host
      "http://github.com/zomme/cinzel/pull/42", // not https
      "https://github.com:8443/zomme/cinzel/pull/42", // port
      "https://user@github.com/zomme/cinzel/pull/42", // userinfo
      "https://github.com/zomme/cinzel/pull/0", // zero
      "https://github.com/zomme/cinzel/pull/042", // zero-padded
      "https://github.com/zomme/cinzel/issues/42", // other route
      "https://github.com/zomme/cinzel/pull/42/files", // deeper route
      "not a url",
      "x".repeat(3001), // past the parser's cap
    ]) {
      await expect(
        linkIssueGithubPrFn({ data: { issueId: issue.id, url } }),
        url,
      ).rejects.toMatchObject({ key: "errors.githubPr.urlInvalid" })
    }
    expect(fetchCalls).toEqual([])
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([])
  })

  test("repositório sem concessão é negado antes de qualquer rede", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    await expect(
      linkIssueGithubPrFn({
        data: {
          issueId: issue.id,
          url: "https://github.com/other/repo/pull/7",
        },
      }),
    ).rejects.toMatchObject({ key: "errors.githubPr.repoNotGranted" })
    expect(fetchCalls).toEqual([])
    expect(await linkRows(db)).toEqual([])
  })

  test("a concessão é do workspace autenticado, não do pedido", async () => {
    const { db, owner } = await fixture()
    const second = await seedOwner(db)
    const secondIssue = await createIssue(db, {
      actor: second.actor,
      teamId: second.teamId,
      title: "Second workspace issue",
    })
    // The repository is bound — but to the OTHER workspace, through its own
    // installation. The request cannot borrow it by naming the url alone.
    githubConfig([
      bindWorkspace(
        owner.workspaceId,
        [{ fullName: "zomme/cinzel", id: "100" }],
        "5001",
      ),
      bindWorkspace(
        second.workspaceId,
        [{ fullName: "zomme/other", id: "200" }],
        "5002",
      ),
    ])
    requireWorkspaceMember.mockResolvedValue({ actor: second.actor })
    // Mutation captured: a grant reader that drops the workspace comparison
    // resolves the foreign binding here and reaches the network.
    await expect(
      linkIssueGithubPrFn({ data: { issueId: secondIssue.id, url: PR_URL } }),
    ).rejects.toMatchObject({ key: "errors.githubPr.repoNotGranted" })
    expect(fetchCalls).toEqual([])
    expect(await linkRows(db)).toEqual([])
  })

  test("checks desconhecidos não impedem o vínculo", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    routes.checks = { status: 500 }
    const view = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    })
    expect(view).toMatchObject({ availability: "available", checkState: null })
    expect(await linkRows(db)).toHaveLength(1)
    expect(
      fetchCalls.filter((call) => call.endsWith("/check-runs")),
    ).toHaveLength(1)
  })

  test("falha temporária vira erro recuperável sanitizado sem linha nem evento", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    // 5xx on the pull-request read: the answer never reaches the write.
    routes.pr = { status: 503 }
    await expect(
      linkIssueGithubPrFn({ data: { issueId: issue.id, url: PR_URL } }),
    ).rejects.toMatchObject({ key: "errors.common.timeout", status: 504 })
    // A malformed success answers the same, without echoing the body.
    routes = defaultRoutes()
    fetchCalls.length = 0
    routes.token = { body: { unexpected: true }, status: 200 }
    const error = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    }).then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({ key: "errors.common.timeout", status: 504 })
    expect(String(error)).not.toContain(TOKEN_SECRET)
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([])
  })

  test("recusa de acesso do provedor vira não encontrado sem rastro", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    routes.token = { status: 404 }
    const error = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    }).then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({
      key: "errors.githubPr.notFound",
      message: "errors.githubPr.notFound",
      status: 404,
    })
    expect(String(error)).not.toContain(TOKEN_SECRET)
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([])
  })

  test("rate limit orienta nova tentativa sem expor a origem", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    routes.token = {
      headers: { "retry-after": "30", "x-ratelimit-remaining": "0" },
      status: 403,
    }
    const error = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    }).then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({
      key: "errors.common.rateLimited",
      status: 429,
    })
    const retryAfterSeconds = (error as { retryAfterSeconds?: number })
      ?.retryAfterSeconds
    expect(retryAfterSeconds).toBeGreaterThanOrEqual(60)
    expect(retryAfterSeconds).toBeLessThanOrEqual(70)
    expect(String(error)).not.toContain("github")
    expect(String(error)).not.toContain(TOKEN_SECRET)
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([])
  })
})

describe("removeIssueGithubPrFn", () => {
  test("remover sem vínculo é no-op sem rede e sem evento", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    await expect(
      removeIssueGithubPrFn({
        data: {
          issueId: issue.id,
          linkId: "11111111-1111-4111-8111-111111111111",
        },
      }),
    ).resolves.toBeUndefined()
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([])
    expect(fetchCalls).toEqual([])
    // The handler forwarded the occurrence id the command will guard on.
    expect(removeCalls.at(-1)).toMatchObject({
      issueId: issue.id,
      linkId: "11111111-1111-4111-8111-111111111111",
    })
  })

  test("remover vínculo disponível grava o evento e apaga a linha", async () => {
    const { db, issue, owner } = await fixture()
    boundAs(owner.workspaceId)
    const linked = await linkIssueGithubPrFn({
      data: { issueId: issue.id, url: PR_URL },
    })
    fetchCalls.length = 0
    await expect(
      removeIssueGithubPrFn({ data: { issueId: issue.id, linkId: linked.id } }),
    ).resolves.toBeUndefined()
    expect(await linkRows(db)).toEqual([])
    expect(await prEventTypes(db, issue.id)).toEqual([
      GITHUB_PR_LINKED_EVENT,
      GITHUB_PR_UNLINKED_EVENT,
    ])
    expect(fetchCalls).toEqual([])
  })
})

describe("contratos de entrada", () => {
  test("o navegador não pode enviar workspace, instalação, papel ou endpoint", () => {
    expect(
      linkIssueGithubPrInput.safeParse({ issueId: "issue-1", url: PR_URL })
        .success,
    ).toBe(true)
    for (const extra of [
      { endpoint: "https://evil.test" },
      { installationId: "9" },
      { repositoryId: "9" },
      { role: "owner" },
      { workspaceId: "workspace-1" },
    ]) {
      expect(
        linkIssueGithubPrInput.safeParse({
          issueId: "issue-1",
          url: PR_URL,
          ...extra,
        }).success,
        JSON.stringify(extra),
      ).toBe(false)
    }
    expect(
      linkIssueGithubPrInput.safeParse({ issueId: "issue-1" }).success,
    ).toBe(false)
    expect(
      removeIssueGithubPrInput.safeParse({
        issueId: "issue-1",
        linkId: "link-1",
      }).success,
    ).toBe(true)
    expect(
      removeIssueGithubPrInput.safeParse({
        issueId: "issue-1",
        linkId: "link-1",
        url: PR_URL,
      }).success,
    ).toBe(false)
    // The ids share the length bound.
    expect(
      linkIssueGithubPrInput.safeParse({
        issueId: "i".repeat(65),
        url: PR_URL,
      }).success,
    ).toBe(false)
    expect(
      removeIssueGithubPrInput.safeParse({
        issueId: "i".repeat(65),
        linkId: "link-1",
      }).success,
    ).toBe(false)
    expect(
      removeIssueGithubPrInput.safeParse({
        issueId: "issue-1",
        linkId: "l".repeat(65),
      }).success,
    ).toBe(false)
  })
})
