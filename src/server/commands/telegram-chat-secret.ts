/**
 * Telegram chat ids at rest (CIN-76). A chat id is personal data: it is
 * stored only as AES-256-GCM ciphertext under a key derived by HKDF-SHA256
 * from the injected server secret with the Telegram-specific info
 * `cinzel-telegram-chat-v1` (empty salt), so a ciphertext from another
 * domain (e.g. a webhook secret) does not decrypt here. The connection id is
 * the additional authenticated data, so a ciphertext copied onto another
 * connection does not decrypt either. Stored format:
 * `v1.<base64url iv>.<base64url ciphertext+tag>`, the same shape as
 * `webhook-secret.ts`. Nothing here logs; callers must never put the
 * plaintext chat id in a log, an activity row or an error.
 */

const CIPHERTEXT_VERSION = "v1"
const KEY_INFO = "cinzel-telegram-chat-v1"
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

async function deriveChatKey(authSecret: string): Promise<CryptoKey> {
  if (!authSecret) throw new Error("telegram chat key unavailable")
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

/** The seal of `chatId` for `connectionId`. A fresh IV each call. */
export async function encryptTelegramChatId(input: {
  authSecret: string
  chatId: string
  connectionId: string
}): Promise<string> {
  const key = await deriveChatKey(input.authSecret)
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = await crypto.subtle.encrypt(
    {
      additionalData: encoder.encode(input.connectionId),
      iv,
      name: "AES-GCM",
    },
    key,
    encoder.encode(input.chatId),
  )
  return `${CIPHERTEXT_VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`
}

/**
 * The plaintext chat id of `connectionId`. Throws a constant message (never
 * the input) when the format, the key or the authentication tag does not
 * match — including a ciphertext copied onto another connection or sealed
 * under another domain's key.
 */
export async function decryptTelegramChatId(input: {
  authSecret: string
  ciphertext: string
  connectionId: string
}): Promise<string> {
  try {
    const [version, iv, sealed, ...rest] = input.ciphertext.split(".")
    if (version !== CIPHERTEXT_VERSION || !iv || !sealed || rest.length > 0) {
      throw new Error("format")
    }
    const key = await deriveChatKey(input.authSecret)
    const opened = await crypto.subtle.decrypt(
      {
        additionalData: encoder.encode(input.connectionId),
        iv: fromBase64Url(iv),
        name: "AES-GCM",
      },
      key,
      fromBase64Url(sealed),
    )
    return decoder.decode(opened)
  } catch {
    throw new Error("telegram chat unavailable")
  }
}
