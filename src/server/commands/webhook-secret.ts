/**
 * Webhook signing secrets at rest (DJA-383). A secret is minted here
 * (`whsec_` + 32 random bytes, base64url), returned once by the create
 * call, and stored only as AES-256-GCM ciphertext under a key derived by
 * HKDF-SHA256 from `BETTER_AUTH_SECRET` (info `cinzel-webhook-secret-v1`,
 * empty salt). The webhook id is the additional authenticated data, so a
 * ciphertext copied onto another row does not decrypt. Stored format:
 * `v1.<base64url iv>.<base64url ciphertext+tag>`. Nothing in this module
 * logs; callers must never log the plaintext or put it in a payload.
 */

const SECRET_PREFIX = "whsec_"
const CIPHERTEXT_VERSION = "v1"
const KEY_INFO = "cinzel-webhook-secret-v1"
const IV_BYTES = 12

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid base64url")
  const padded = value.replace(/-/g, "+").replace(/_/g, "/")
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4))
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** A fresh signing secret: `whsec_` + 32 random bytes in base64url. */
export function generateWebhookSecret(): string {
  return `${SECRET_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`
}

async function deriveSecretKey(authSecret: string): Promise<CryptoKey> {
  if (!authSecret) throw new Error("webhook secret key unavailable")
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(authSecret),
    "HKDF",
    false,
    ["deriveKey"],
  )
  return crypto.subtle.deriveKey(
    {
      hash: "SHA-256",
      info: encoder.encode(KEY_INFO),
      name: "HKDF",
      salt: new Uint8Array(0),
    },
    material,
    { length: 256, name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  )
}

export async function encryptWebhookSecret(input: {
  authSecret: string
  secret: string
  webhookId: string
}): Promise<string> {
  const key = await deriveSecretKey(input.authSecret)
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = await crypto.subtle.encrypt(
    {
      additionalData: encoder.encode(input.webhookId),
      iv,
      name: "AES-GCM",
    },
    key,
    encoder.encode(input.secret),
  )
  return `${CIPHERTEXT_VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`
}

/**
 * The plaintext secret of `webhookId`. Throws a constant message (never the
 * input) when the format, the key or the authentication tag does not match,
 * e.g. after `BETTER_AUTH_SECRET` was rotated.
 */
export async function decryptWebhookSecret(input: {
  authSecret: string
  ciphertext: string
  webhookId: string
}): Promise<string> {
  try {
    const [version, iv, sealed, ...rest] = input.ciphertext.split(".")
    if (version !== CIPHERTEXT_VERSION || !iv || !sealed || rest.length > 0) {
      throw new Error("format")
    }
    const key = await deriveSecretKey(input.authSecret)
    const opened = await crypto.subtle.decrypt(
      {
        additionalData: encoder.encode(input.webhookId),
        iv: fromBase64Url(iv),
        name: "AES-GCM",
      },
      key,
      fromBase64Url(sealed),
    )
    return decoder.decode(opened)
  } catch {
    throw new Error("webhook secret unavailable")
  }
}
