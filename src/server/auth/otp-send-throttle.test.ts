import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { otpSendThrottle } from "@/server/db/schema"
import { createMemoryDb } from "@/server/test/memory-db"
import {
  authEmailSchema,
  claimOtpSend,
  inviteSendKey,
  OTP_SEND_COOLDOWN_MS,
  OTP_SEND_DAILY_MAX,
  OTP_SEND_RESPONSE_FLOOR_MS,
  sendThrottledOtp,
} from "./otp-send-throttle"

const now = new Date("2026-09-22T10:00:00Z").getTime()

describe("claimOtpSend", () => {
  test("first send for an e-mail is allowed", async () => {
    const db = createMemoryDb()
    await expect(claimOtpSend(db, "user@cinzel.local", now)).resolves.toEqual({
      allowed: true,
    })
  })

  test("second send within 60s is skipped", async () => {
    const db = createMemoryDb()
    await claimOtpSend(db, "user@cinzel.local", now)
    await expect(
      claimOtpSend(db, "user@cinzel.local", now + 59_000),
    ).resolves.toEqual({ allowed: false })
  })

  test("send after 60s is allowed again", async () => {
    const db = createMemoryDb()
    await claimOtpSend(db, "user@cinzel.local", now)
    await expect(
      claimOtpSend(db, "user@cinzel.local", now + 60_000),
    ).resolves.toEqual({ allowed: true })
  })

  test("daily cap stops the 11th send", async () => {
    const db = createMemoryDb()
    const step = OTP_SEND_COOLDOWN_MS
    for (let index = 0; index < OTP_SEND_DAILY_MAX; index += 1) {
      await expect(
        claimOtpSend(db, "user@cinzel.local", now + index * step),
      ).resolves.toEqual({ allowed: true })
    }
    await expect(
      claimOtpSend(db, "user@cinzel.local", now + OTP_SEND_DAILY_MAX * step),
    ).resolves.toEqual({ allowed: false })
  })

  test("cap resets on the next UTC day", async () => {
    const db = createMemoryDb()
    const step = OTP_SEND_COOLDOWN_MS
    for (let index = 0; index < OTP_SEND_DAILY_MAX; index += 1) {
      await claimOtpSend(db, "user@cinzel.local", now + index * step)
    }
    const nextDay = now + 24 * 60 * 60 * 1000
    await expect(
      claimOtpSend(db, "user@cinzel.local", nextDay),
    ).resolves.toEqual({ allowed: true })
  })

  test("after the UTC rollover the counter restarts at 1", async () => {
    const db = createMemoryDb()
    const base = Date.UTC(2026, 8, 29, 0, 0, 0)
    for (let index = 0; index < OTP_SEND_DAILY_MAX; index += 1) {
      await claimOtpSend(db, "r@x.co", base + index * OTP_SEND_COOLDOWN_MS)
    }
    const next = Date.UTC(2026, 8, 30, 0, 0, 0)
    expect((await claimOtpSend(db, "r@x.co", next)).allowed).toBe(true)
    const [row] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, "r@x.co"))
    expect(row?.dayCount).toBe(1)
    expect(
      (await claimOtpSend(db, "r@x.co", next + OTP_SEND_COOLDOWN_MS)).allowed,
    ).toBe(true)
  })

  test("one e-mail never throttles another", async () => {
    const db = createMemoryDb()
    await claimOtpSend(db, "a@cinzel.local", now)
    await expect(claimOtpSend(db, "b@cinzel.local", now)).resolves.toEqual({
      allowed: true,
    })
  })

  test("casing and whitespace share one bucket", async () => {
    const db = createMemoryDb()
    await claimOtpSend(db, "User@cinzel.local", now)
    await expect(
      claimOtpSend(db, "  user@CINZEL.local  ", now + 1_000),
    ).resolves.toEqual({ allowed: false })
  })
})

describe("inviteSendKey", () => {
  test("namespaces the normalized e-mail", () => {
    expect(inviteSendKey("  User@CINZEL.local ")).toBe(
      "invite:user@cinzel.local",
    )
  })

  test("the invite key and the bare-address OTP key are separate buckets", async () => {
    const db = createMemoryDb()
    await claimOtpSend(db, "user@cinzel.local", now)
    await expect(
      claimOtpSend(db, inviteSendKey("User@cinzel.local"), now + 1_000),
    ).resolves.toEqual({ allowed: true })
    const rows = await db
      .select({ key: otpSendThrottle.email })
      .from(otpSendThrottle)
    expect(rows.map((row) => row.key).sort()).toEqual([
      "invite:user@cinzel.local",
      "user@cinzel.local",
    ])
  })

  test("an invite claim does not consume the OTP budget of the same address", async () => {
    const db = createMemoryDb()
    await claimOtpSend(db, inviteSendKey("user@cinzel.local"), now)
    await expect(
      claimOtpSend(db, "user@cinzel.local", now + 1_000),
    ).resolves.toEqual({ allowed: true })
  })
})

describe("claimOtpSend concurrency (one atomic claim)", () => {
  test("two simultaneous claims for the same e-mail: exactly one allowed", async () => {
    const db = createMemoryDb()
    const results = await Promise.all([
      claimOtpSend(db, "race@cinzel.local", now),
      claimOtpSend(db, "race@cinzel.local", now),
    ])
    expect(results.filter((claim) => claim.allowed)).toHaveLength(1)
    const [row] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, "race@cinzel.local"))
    expect(row?.dayCount).toBe(1)
  })

  test("concurrent eligible waves lose no count and never exceed the budget", async () => {
    const db = createMemoryDb()
    for (let index = 0; index < OTP_SEND_DAILY_MAX - 1; index += 1) {
      await expect(
        claimOtpSend(
          db,
          "budget@cinzel.local",
          now + index * OTP_SEND_COOLDOWN_MS,
        ),
      ).resolves.toEqual({ allowed: true })
    }
    const lastEligible = now + (OTP_SEND_DAILY_MAX - 1) * OTP_SEND_COOLDOWN_MS
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        claimOtpSend(db, "budget@cinzel.local", lastEligible),
      ),
    )
    expect(results.filter((claim) => claim.allowed)).toHaveLength(1)
    const [row] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, "budget@cinzel.local"))
    expect(row?.dayCount).toBe(OTP_SEND_DAILY_MAX)
    await expect(
      claimOtpSend(
        db,
        "budget@cinzel.local",
        lastEligible + OTP_SEND_COOLDOWN_MS,
      ),
    ).resolves.toEqual({ allowed: false })
  })
})

function fakeClock(start: number, elapsedMs: number) {
  const ticks = [start, start + elapsedMs]
  const sleeps: number[] = []
  return {
    clock: {
      now: () => ticks.shift() ?? start + elapsedMs,
      sleep: async (ms: number) => {
        sleeps.push(ms)
      },
    },
    sleeps,
  }
}

describe("sendThrottledOtp", () => {
  test("sends once per cooldown and answers ok either way", async () => {
    const db = createMemoryDb()
    const sent: string[] = []
    const send = async (email: string) => {
      sent.push(email)
    }
    await expect(
      sendThrottledOtp(
        db,
        " User@Cinzel.local ",
        send,
        fakeClock(now, 0).clock,
      ),
    ).resolves.toEqual({ ok: true })
    await expect(
      sendThrottledOtp(
        db,
        "user@cinzel.local",
        send,
        fakeClock(now + 1_000, 0).clock,
      ),
    ).resolves.toEqual({ ok: true })
    expect(sent).toEqual(["user@cinzel.local"])
  })

  test("a failed delivery still answers ok", async () => {
    const db = createMemoryDb()
    await expect(
      sendThrottledOtp(
        db,
        "user@cinzel.local",
        async () => {
          throw new Error("email API down")
        },
        fakeClock(now, 0).clock,
      ),
    ).resolves.toEqual({ ok: true })
  })

  test("pads a fast answer up to the response floor", async () => {
    const db = createMemoryDb()
    const { clock, sleeps } = fakeClock(now, 200)
    await sendThrottledOtp(db, "user@cinzel.local", async () => {}, clock)
    expect(sleeps).toEqual([OTP_SEND_RESPONSE_FLOOR_MS - 200])
  })

  test("does not wait when the send already took longer than the floor", async () => {
    const db = createMemoryDb()
    const { clock, sleeps } = fakeClock(now, OTP_SEND_RESPONSE_FLOOR_MS + 50)
    await sendThrottledOtp(db, "user@cinzel.local", async () => {}, clock)
    expect(sleeps).toEqual([])
  })
})

describe("authEmailSchema", () => {
  test("accepts a normal e-mail", () => {
    expect(authEmailSchema.safeParse("user@cinzel.local").success).toBe(true)
  })

  test("refuses an e-mail past 254 characters", () => {
    const long = `${"a".repeat(250)}@b.co`
    expect(long.length).toBeGreaterThan(254)
    expect(authEmailSchema.safeParse(long).success).toBe(false)
  })
})
