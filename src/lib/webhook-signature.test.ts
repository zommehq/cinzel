import { createHmac } from "node:crypto"
import { describe, expect, test } from "vitest"
import { signCinzelWebhook, verifyCinzelWebhook } from "./webhook-signature"

const secret = "whsec_test-secret-value"
const rawBody = '{"id":"evt","type":"issue.commented"}'
const now = new Date(Date.UTC(2026, 9, 17, 12, 0, 0))
const timestamp = Math.floor(now.getTime() / 1000)

async function headersFor(input: { at?: number; body?: string; key?: string }) {
  const at = input.at ?? timestamp
  const signature = await signCinzelWebhook({
    rawBody: input.body ?? rawBody,
    secret: input.key ?? secret,
    timestamp: at,
  })
  return new Headers({
    "Cinzel-Webhook-Signature": `v1=${signature}`,
    "Cinzel-Webhook-Timestamp": String(at),
  })
}

describe("Cinzel webhook signature", () => {
  test("is the hex HMAC-SHA256 of timestamp.rawBody under the secret", async () => {
    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex")
    expect(await signCinzelWebhook({ rawBody, secret, timestamp })).toBe(
      expected,
    )
  })

  test("accepts a fresh, matching signature (Headers or a plain object)", async () => {
    const headers = await headersFor({})
    expect(
      await verifyCinzelWebhook({ headers, now, rawBody, secret }),
    ).toEqual({
      ok: true,
    })
    const plain = {
      "cinzel-webhook-signature": headers.get("Cinzel-Webhook-Signature") ?? "",
      "cinzel-webhook-timestamp": headers.get("Cinzel-Webhook-Timestamp") ?? "",
    }
    expect(
      await verifyCinzelWebhook({ headers: plain, now, rawBody, secret }),
    ).toEqual({ ok: true })
  })

  test("refuses a replay outside the tolerance, in either direction", async () => {
    const stale = await headersFor({ at: timestamp - 301 })
    expect(
      await verifyCinzelWebhook({ headers: stale, now, rawBody, secret }),
    ).toEqual({
      ok: false,
      reason: "stale",
    })
    const future = await headersFor({ at: timestamp + 301 })
    expect(
      await verifyCinzelWebhook({ headers: future, now, rawBody, secret }),
    ).toEqual({ ok: false, reason: "stale" })
    const edge = await headersFor({ at: timestamp - 300 })
    expect(
      await verifyCinzelWebhook({ headers: edge, now, rawBody, secret }),
    ).toEqual({
      ok: true,
    })
    expect(
      await verifyCinzelWebhook({
        headers: stale,
        now,
        rawBody,
        secret,
        toleranceSeconds: 600,
      }),
    ).toEqual({ ok: true })
    // A broken tolerance falls back to the default instead of skipping the
    // replay check.
    for (const toleranceSeconds of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        await verifyCinzelWebhook({
          headers: stale,
          now,
          rawBody,
          secret,
          toleranceSeconds,
        }),
      ).toEqual({ ok: false, reason: "stale" })
    }
  })

  test("refuses a tampered body, another secret or a moved timestamp", async () => {
    const headers = await headersFor({})
    expect(
      await verifyCinzelWebhook({
        headers,
        now,
        rawBody: `${rawBody} `,
        secret,
      }),
    ).toEqual({ ok: false, reason: "bad_signature" })
    expect(
      await verifyCinzelWebhook({
        headers,
        now,
        rawBody,
        secret: `${secret}x`,
      }),
    ).toEqual({ ok: false, reason: "bad_signature" })
    const moved = new Headers(headers)
    moved.set("Cinzel-Webhook-Timestamp", String(timestamp + 1))
    expect(
      await verifyCinzelWebhook({ headers: moved, now, rawBody, secret }),
    ).toEqual({
      ok: false,
      reason: "bad_signature",
    })
  })

  test("reports missing or malformed headers", async () => {
    const headers = await headersFor({})
    for (const broken of [
      new Headers(),
      new Headers({ "Cinzel-Webhook-Timestamp": String(timestamp) }),
      new Headers({
        "Cinzel-Webhook-Signature":
          headers.get("Cinzel-Webhook-Signature") ?? "",
      }),
      new Headers({
        "Cinzel-Webhook-Signature":
          headers.get("Cinzel-Webhook-Signature") ?? "",
        "Cinzel-Webhook-Timestamp": "soon",
      }),
      new Headers({
        "Cinzel-Webhook-Signature": "v0=abc",
        "Cinzel-Webhook-Timestamp": String(timestamp),
      }),
    ]) {
      expect(
        await verifyCinzelWebhook({ headers: broken, now, rawBody, secret }),
      ).toEqual({ ok: false, reason: "missing" })
    }
  })

  test("accepts any of several v1 entries (secret rotation)", async () => {
    const good = await headersFor({})
    const other = await headersFor({ key: "whsec_old" })
    const both = new Headers({
      "Cinzel-Webhook-Signature": `${other.get("Cinzel-Webhook-Signature")}, ${good.get("Cinzel-Webhook-Signature")}`,
      "Cinzel-Webhook-Timestamp": String(timestamp),
    })
    expect(
      await verifyCinzelWebhook({ headers: both, now, rawBody, secret }),
    ).toEqual({
      ok: true,
    })
  })
})
