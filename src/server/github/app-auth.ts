/**
 * The GitHub App JWT signer for CIN-139: an RS256 assertion built with plain
 * WebCrypto (no SDK), used only as the bearer credential that exchanges for
 * an installation token. The private key is PKCS#8 PEM text and stays inside
 * this function; the returned string is the only thing that leaves it.
 *
 * The clock is injected, so `iat`/`exp` are exact under test; the lifetime is
 * GitHub's own limit minus margin (under the 10-minute cap, single use). A
 * key whose bytes are not a usable PKCS#8 RSA key rejects — the caller turns
 * that into a sanitized adapter error.
 */

/** Signed-token lifetime, under GitHub's 10-minute JWT cap. */
const JWT_TTL_SECONDS = 540

export interface GithubJwtInput {
  /** The app id as the canonical decimal string (config parser output). */
  readonly appId: string
  /** PKCS#8 PEM text; the parser already checked the envelope shape. */
  readonly privateKey: string
  /** Injectable clock, epoch milliseconds. */
  readonly now: () => number
}

function base64url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** Strips the PEM armor and decodes the base64 body. */
function pkcs8Bytes(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "")
  const decoded = atob(body)
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i)
  }
  return bytes
}

/**
 * Signs one App JWT: `{iss, iat, exp}` with `RS256`. Throws (rejects) when
 * the key cannot be imported — never echoes the key material.
 */
export async function signGithubAppJwt(input: GithubJwtInput): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes(input.privateKey),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const issuedAt = Math.floor(input.now() / 1000)
  const header = base64url(
    new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
  )
  const payload = base64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: input.appId,
        iat: issuedAt,
        exp: issuedAt + JWT_TTL_SECONDS,
      }),
    ),
  )
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${payload}`),
  )
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`
}
