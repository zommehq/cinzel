import { beforeAll, describe, expect, it } from "vitest"
import { signGithubAppJwt } from "./app-auth"

/**
 * The signer is proven against a synthetic RSA key generated in-process:
 * the signature is verified with WebCrypto itself, so no GitHub or fixture
 * key file is involved. The clock is injected, so `iat`/`exp` are exact.
 */

let pem: string
let publicKey: CryptoKey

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

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(atob(segment.replace(/-/g, "+").replace(/_/g, "/")))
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
  const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey)
  pem = derToPem(der)
  publicKey = pair.publicKey
})

const NOW_MS = 1_764_758_400_000 // 2025-12-03T10:00:00Z

describe("signGithubAppJwt", () => {
  it("produces an RS256 JWT whose signature verifies under the public key", async () => {
    const jwt = await signGithubAppJwt({
      appId: "42",
      privateKey: pem,
      now: () => NOW_MS,
    })
    const parts = jwt.split(".")
    expect(parts).toHaveLength(3)
    const header = decodeSegment(parts[0]!)
    expect(header).toEqual({ alg: "RS256", typ: "JWT" })
    const signature = Uint8Array.from(
      atob(parts[2]!.replace(/-/g, "+").replace(/_/g, "/")),
      (c) => c.charCodeAt(0),
    )
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      signature,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    )
    expect(ok).toBe(true)
  })

  it("carries the app id and the injected clock, within the 10-minute cap", async () => {
    const jwt = await signGithubAppJwt({
      appId: "42",
      privateKey: pem,
      now: () => NOW_MS,
    })
    const payload = decodeSegment(jwt.split(".")[1]!)
    expect(payload.iss).toBe("42")
    expect(payload.iat).toBe(NOW_MS / 1000)
    const iat = payload.iat as number
    const exp = payload.exp as number
    expect(exp - iat).toBeLessThanOrEqual(600)
    expect(exp - iat).toBeGreaterThanOrEqual(60)
  })

  it("follows the injected clock, not the wall clock", async () => {
    const later = await signGithubAppJwt({
      appId: "42",
      privateKey: pem,
      now: () => NOW_MS + 60_000,
    })
    const payload = decodeSegment(later.split(".")[1]!)
    expect(payload.iat).toBe(NOW_MS / 1000 + 60)
  })

  it("rejects a payload segment tampered with after signing", async () => {
    const jwt = await signGithubAppJwt({
      appId: "42",
      privateKey: pem,
      now: () => NOW_MS,
    })
    const [header, , signature] = jwt.split(".")
    const tampered = `${header}.${btoa('{"iss":"7","iat":1,"exp":2}')}.${signature}`
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      Uint8Array.from(
        atob(tampered.split(".")[2]!.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      ),
      new TextEncoder().encode(tampered.split(".").slice(0, 2).join(".")),
    )
    expect(ok).toBe(false)
  })

  it("rejects a key whose bytes are not a PKCS#8 RSA key", async () => {
    await expect(
      signGithubAppJwt({
        appId: "42",
        privateKey:
          "-----BEGIN PRIVATE KEY-----\nQUJDRA==\n-----END PRIVATE KEY-----",
        now: () => NOW_MS,
      }),
    ).rejects.toBeDefined()
  })

  it("rejects a private key outside the PKCS#8 envelope", async () => {
    await expect(
      signGithubAppJwt({
        appId: "42",
        privateKey:
          "-----BEGIN RSA PRIVATE KEY-----\nQUJD\n-----END RSA PRIVATE KEY-----",
        now: () => NOW_MS,
      }),
    ).rejects.toBeDefined()
  })
})
