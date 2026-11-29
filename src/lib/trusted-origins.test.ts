import { describe, expect, test } from "vitest"
import { isTrustedOrigin, resolveTrustedOrigins } from "./trusted-origins"

describe("trusted origins", () => {
  test("local env includes LAN wildcards; production does not", () => {
    // Mutation captured: pushing wildcards when ENV is production.
    const local = resolveTrustedOrigins({
      APP_URL: "http://localhost:3000",
      ENV: "local",
    })
    expect(local).toContain("http://localhost:*")
    expect(local).toContain("http://192.168.*:*")

    const production = resolveTrustedOrigins({
      APP_URL: "https://cinzel.example",
      ENV: "production",
      TRUSTED_ORIGINS: "https://cinzel.example",
    })
    expect(production).toEqual(["https://cinzel.example"])
  })
})

describe("isTrustedOrigin", () => {
  const local = resolveTrustedOrigins({
    APP_URL: "http://localhost:3000",
    ENV: "local",
  })

  test("accepts the exact APP_URL origin and local wildcard ports", () => {
    expect(isTrustedOrigin("http://localhost:3000", local)).toBe(true)
    // MCP Inspector runs on its own port; `http://localhost:*` must cover it.
    expect(isTrustedOrigin("http://localhost:6274", local)).toBe(true)
    expect(isTrustedOrigin("http://192.168.0.12:5173", local)).toBe(true)
  })

  test("rejects foreign, malformed and scheme-mismatched origins", () => {
    expect(isTrustedOrigin("https://attacker.example", local)).toBe(false)
    // Mutation captured: matching by substring would let a suffix through.
    expect(
      isTrustedOrigin("http://localhost:3000.attacker.example", local),
    ).toBe(false)
    expect(isTrustedOrigin("https://localhost:3000", local)).toBe(false)
    expect(isTrustedOrigin("not a url", local)).toBe(false)
    expect(isTrustedOrigin("null", local)).toBe(false)
  })

  test("LAN wildcards match numeric IPv4 hosts only, never DNS names", () => {
    expect(isTrustedOrigin("http://10.0.0.5:5173", local)).toBe(true)
    expect(isTrustedOrigin("http://192.168.1.10:3000", local)).toBe(true)
    expect(isTrustedOrigin("http://10.0.0.5", local)).toBe(true)
    // Mutation captured (SEC-F23-03): expanding `*` to `[^/]*` let a DNS
    // name owned by a third party satisfy the "private LAN" rule.
    expect(isTrustedOrigin("http://10.attacker.example:5173", local)).toBe(
      false,
    )
    expect(isTrustedOrigin("http://192.168.attacker.example", local)).toBe(
      false,
    )
    expect(isTrustedOrigin("http://10.0.0.999:5173", local)).toBe(false)
    expect(isTrustedOrigin("http://100.0.0.5:5173", local)).toBe(false)
    expect(isTrustedOrigin("http://192.169.0.5:5173", local)).toBe(false)
    expect(isTrustedOrigin("https://10.0.0.5:5173", local)).toBe(false)
  })

  test("localhost and 127.0.0.1 are matched by exact hostname", () => {
    expect(isTrustedOrigin("http://127.0.0.1:8787", local)).toBe(true)
    expect(isTrustedOrigin("http://localhost", local)).toBe(true)
    expect(
      isTrustedOrigin("http://localhost.attacker.example:3000", local),
    ).toBe(false)
    expect(isTrustedOrigin("http://127.0.0.1.attacker.example", local)).toBe(
      false,
    )
    expect(isTrustedOrigin("https://evil.example", local)).toBe(false)
  })

  test("production trusts only the explicit list", () => {
    const production = resolveTrustedOrigins({
      APP_URL: "https://cinzel.example",
      ENV: "production",
    })
    expect(isTrustedOrigin("https://cinzel.example", production)).toBe(true)
    expect(isTrustedOrigin("http://localhost:3000", production)).toBe(false)
  })
})
