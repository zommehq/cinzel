import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  cookieNameForOrigin,
  establishRootSession,
  formatRootSessionError,
  type PlaywrightCookie,
  parseRootSessionArgs,
  repositoryRoot,
} from "./root-session"

const token = `t${"ok".repeat(20)}`
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-root-session-"))
  dirs.push(dir)
  return dir
}

function sessionResponse(): Response {
  const headers = new Headers()
  headers.append(
    "set-cookie",
    "cinzel.session_token=session-value; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800",
  )
  headers.append(
    "set-cookie",
    "cinzel.session_data=cache-value; Path=/; HttpOnly; SameSite=Lax; Max-Age=300",
  )
  headers.append("set-cookie", "other=ignore; Path=/")
  return new Response(JSON.stringify({ ok: true }), { headers, status: 200 })
}

describe("parseRootSessionArgs", () => {
  test("reads flags and defaults --out", () => {
    expect(
      parseRootSessionArgs([
        "bun",
        "root-session.ts",
        "--url",
        "http://127.0.0.1:13000/",
        "--host=cinzel.app",
        "--origin",
        "https://cinzel.app/",
      ]),
    ).toEqual({
      allowRemote: false,
      host: "cinzel.app",
      origin: "https://cinzel.app",
      out: ".data/root-storage-state.json",
      url: "http://127.0.0.1:13000",
    })
  })

  test("refuses a non-loopback --url unless --allow-remote", () => {
    // Mutation captured: posting CINZEL_ROOT_TOKEN to whatever --url the operator
    // typed sends the secret off the machine.
    const base = [
      "bun",
      "root-session.ts",
      "--host",
      "cinzel.app",
      "--origin",
      "https://cinzel.app",
    ]
    expect(() =>
      parseRootSessionArgs([...base, "--url", "https://cinzel.app"]),
    ).toThrow(/loopback/)
    expect(() =>
      parseRootSessionArgs([...base, "--url", "http://10.0.0.8:3000"]),
    ).toThrow(/loopback/)
    for (const url of [
      "http://127.0.0.1:13000",
      "http://localhost:3000",
      "http://[::1]:13000",
    ]) {
      expect(parseRootSessionArgs([...base, "--url", url]).url).toBe(url)
    }
    expect(
      parseRootSessionArgs([
        ...base,
        "--url",
        "https://cinzel.app",
        "--allow-remote",
      ]).allowRemote,
    ).toBe(true)
  })

  test("refuses an absolute --out outside the repository", () => {
    // Mutation captured: an absolute --out writes the session cookie
    // somewhere the repository gitignore does not cover.
    const base = [
      "bun",
      "root-session.ts",
      "--url",
      "http://127.0.0.1:13000",
      "--host",
      "cinzel.app",
      "--origin",
      "https://cinzel.app",
    ]
    expect(() =>
      parseRootSessionArgs([...base, "--out", "/tmp/root-storage-state.json"]),
    ).toThrow(/repository/)
    expect(() =>
      parseRootSessionArgs([...base, "--out", "../root-storage-state.json"]),
    ).toThrow(/repository/)
    const inside = join(repositoryRoot(), ".data", "root-storage-state.json")
    expect(parseRootSessionArgs([...base, "--out", inside]).out).toBe(inside)
  })

  test("refuses a missing flag without echoing values", () => {
    expect(() =>
      parseRootSessionArgs([
        "bun",
        "root-session.ts",
        "--url",
        "http://127.0.0.1:13000",
      ]),
    ).toThrow(/--host/)
  })
})

describe("cookieNameForOrigin", () => {
  test("adds __Secure- for https and strips it for http", () => {
    expect(
      cookieNameForOrigin("cinzel.session_token", "https://cinzel.app"),
    ).toBe("__Secure-cinzel.session_token")
    expect(
      cookieNameForOrigin(
        "__Secure-cinzel.session_token",
        "https://cinzel.app",
      ),
    ).toBe("__Secure-cinzel.session_token")
    expect(
      cookieNameForOrigin(
        "__Secure-cinzel.session_token",
        "http://127.0.0.1:3000",
      ),
    ).toBe("cinzel.session_token")
  })
})

describe("establishRootSession", () => {
  test("keeps the EdgeR name-route prefix of --url", async () => {
    const dir = scratch()
    const spy = vi.spyOn(console, "log").mockImplementation(() => {})
    const urls: string[] = []
    const hosts: (string | null)[] = []
    try {
      for (const url of [
        "http://127.0.0.1:13000/cinzel",
        "http://127.0.0.1:13000/cinzel/",
        "http://127.0.0.1:13000/cinzel?x=1#f",
      ]) {
        await establishRootSession({
          fetchImpl: async (input, init) => {
            urls.push(String(input))
            hosts.push(new Headers(init?.headers).get("host"))
            return sessionResponse()
          },
          host: "cinzel.app",
          origin: "https://cinzel.app",
          out: join(dir, "state.json"),
          token,
          url,
        })
      }
    } finally {
      spy.mockRestore()
    }
    expect(urls).toEqual([
      "http://127.0.0.1:13000/cinzel/auth/root-token/sign-in",
      "http://127.0.0.1:13000/cinzel/auth/root-token/sign-in",
      "http://127.0.0.1:13000/cinzel/auth/root-token/sign-in",
    ])
    // A host route of an older version must not capture the name route.
    expect(hosts).toEqual([null, null, null])
  })

  test("writes an https storage state and does not print the token", async () => {
    const dir = scratch()
    const out = join(dir, "state.json")
    const logs: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line))
    })
    const seen: { headers: Headers; body: string }[] = []
    try {
      await establishRootSession({
        fetchImpl: async (input, init) => {
          seen.push({
            body: String(init?.body ?? ""),
            headers: new Headers(init?.headers),
          })
          expect(String(input)).toBe(
            "http://127.0.0.1:13000/auth/root-token/sign-in",
          )
          return sessionResponse()
        },
        host: "cinzel.app",
        now: Date.UTC(2026, 8, 22, 0, 0, 0),
        origin: "https://cinzel.app",
        out,
        token,
        url: "http://127.0.0.1:13000",
      })
    } finally {
      spy.mockRestore()
    }

    expect(seen).toHaveLength(1)
    const headers = seen[0]?.headers
    expect(headers?.get("host")).toBe("cinzel.app")
    expect(headers?.get("origin")).toBe("https://cinzel.app")
    expect(headers?.has("x-forwarded-for")).toBe(false)
    expect(headers?.has("x-real-ip")).toBe(false)
    expect(headers?.has("forwarded")).toBe(false)
    expect(headers?.has("cf-connecting-ip")).toBe(false)
    expect(seen[0]?.body).toContain(token)

    expect(logs).toEqual([`root session written to ${out}`])
    expect(logs.join("\n")).not.toContain(token)
    expect(statSync(out).mode & 0o777).toBe(0o600)

    const state = JSON.parse(readFileSync(out, "utf8")) as {
      cookies: PlaywrightCookie[]
      origins: unknown[]
    }
    expect(state.origins).toEqual([])
    expect(state.cookies.map((cookie) => cookie.name).sort()).toEqual([
      "__Secure-cinzel.session_data",
      "__Secure-cinzel.session_token",
    ])
    const session = state.cookies.find((cookie) =>
      cookie.name.endsWith("session_token"),
    )
    expect(session).toMatchObject({
      domain: "cinzel.app",
      expires: Math.floor(Date.UTC(2026, 8, 22) / 1000) + 604800,
      httpOnly: true,
      secure: true,
      value: "session-value",
    })
  })

  test("a 401 stays a static denial and a leaked token is redacted", async () => {
    await expect(
      establishRootSession({
        fetchImpl: async () => new Response("nope", { status: 401 }),
        host: "cinzel.app",
        origin: "https://cinzel.app",
        out: join(scratch(), "state.json"),
        token,
        url: "http://127.0.0.1:13000",
      }),
    ).rejects.toThrow("root-token sign-in denied")

    const leaked = formatRootSessionError(new Error(`boom ${token}`), {
      CINZEL_ROOT_TOKEN: token,
    })
    expect(leaked).not.toContain(token)
    expect(leaked).toContain("[redacted]")
  })
})
