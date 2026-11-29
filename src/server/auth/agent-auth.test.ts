import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { afterEach, describe, expect, test, vi } from "vitest"
import { inviteMember } from "@/server/commands/membership"
import {
  account,
  otpSendThrottle,
  session,
  user,
  workspaceInvite,
} from "@/server/db/schema"
import {
  createFileDb,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import { deliverVerificationOtp } from "./email"
import { createAuth } from "./index"
import { deliverInviteEmail, sendInviteEmail } from "./invite-email"
import {
  OTP_SEND_RESPONSE_FLOOR_MS,
  sendThrottledOtp,
} from "./otp-send-throttle"

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function scenario() {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-agent-auth-"))
  const file = join(dir, "auth.db")
  const fileDb = createFileDb(file)
  cleanups.push(() => {
    fileDb.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const env = {
    APP_URL: "https://cinzel.example",
    AUTH_EMAIL_FROM: "Cinzel <no-reply@example.com>",
    AUTH_SIGNUP: "open",
    BETTER_AUTH_SECRET: "agent-auth-test-secret-0123456789abcdef",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_EMAIL_API_TOKEN: "fixture-email-token",
    DATABASE_URL: `file:${file}`,
    ENV: "production",
  }
  const now = new Date()
  await fileDb.db.insert(user).values([
    {
      createdAt: now,
      email: "agent@example.com",
      emailVerified: true,
      id: "agent",
      kind: "agent",
      name: "Agent",
      updatedAt: now,
    },
    {
      createdAt: now,
      email: "human@example.com",
      emailVerified: true,
      id: "human",
      kind: "human",
      name: "Human",
      updatedAt: now,
    },
  ])
  const auth = createAuth(env)
  return { auth, db: fileDb.db, env }
}

describe("agent authentication boundaries", () => {
  // Mutation captured: removing the agent session guard persists a bot session.
  test("the real session adapter refuses an agent and keeps human sessions working", async () => {
    const { auth, db } = await scenario()
    const context = await auth.$context
    const agent = await context.internalAdapter.createSession("agent")
    expect(agent).toBeNull()
    expect(
      await db.select().from(session).where(eq(session.userId, "agent")),
    ).toEqual([])
    const human = await context.internalAdapter.createSession("human")
    expect(human?.userId).toBe("human")
    expect(
      (await db.select().from(session).where(eq(session.userId, "human")))
        .length,
    ).toBe(1)
  })

  // Mutation captured: removing the session hook lets planted bot credentials sign in.
  test("password sign-in cannot mint an agent session even if credentials were planted", async () => {
    const { auth, db } = await scenario()
    const context = await auth.$context
    const now = new Date()
    const password = "fixture-password-123"
    const hashed = await context.password.hash(password)
    for (const userId of ["agent", "human"]) {
      await db.insert(account).values({
        accountId: userId,
        createdAt: now,
        id: userId,
        password: hashed,
        providerId: "credential",
        updatedAt: now,
        userId,
      })
      const response = await auth.handler(
        new Request("https://cinzel.example/auth/sign-in/email", {
          body: JSON.stringify({ email: `${userId}@example.com`, password }),
          headers: {
            "content-type": "application/json",
            origin: "https://cinzel.example",
          },
          method: "POST",
        }),
      )
      if (userId === "agent") {
        expect(response.ok).toBe(false)
        expect(response.headers.get("set-cookie")).toBeNull()
        expect(
          await db.select().from(session).where(eq(session.userId, userId)),
        ).toEqual([])
      } else {
        expect(response.status).toBe(200)
        expect(response.headers.get("set-cookie")).toContain(
          "cinzel.session_token",
        )
      }
    }
  })

  // Mutation captured: removing the throttle eligibility check invokes the bot send.
  test("the public throttle consumes agent claims without invoking the send callback", async () => {
    const { db } = await scenario()
    const sends: string[] = []
    const clock = {
      now: () => 1_800_000_000_000,
      sleep: async (_ms: number) => {},
    }
    for (const email of [
      "agent@example.com",
      "agent-x@agents.cinzel.invalid",
    ]) {
      expect(
        await sendThrottledOtp(
          db,
          email,
          async (value) => {
            sends.push(value)
          },
          clock,
        ),
      ).toEqual({ ok: true })
      expect(
        (
          await db
            .select()
            .from(otpSendThrottle)
            .where(eq(otpSendThrottle.email, email))
        )[0]?.dayCount,
      ).toBe(1)
    }
    expect(sends).toEqual([])
    await sendThrottledOtp(
      db,
      "human@example.com",
      async (value) => {
        sends.push(value)
      },
      clock,
    )
    expect(sends).toEqual(["human@example.com"])
  })

  // Mutation captured: removing the invite domain guard reports a blocked delivery as sent.
  test("invitation adapters report the reserved domain as unsent even locally", async () => {
    const { db, env } = await scenario()
    for (const mode of ["local", "production"]) {
      expect(
        await sendInviteEmail(
          db,
          { ...env, ENV: mode },
          {
            actor: {
              email: "human@example.com",
              kind: "human",
              role: "owner",
              userId: "human",
              workspaceId: "w",
            },
            invite: {
              email: "agent-x@agents.cinzel.invalid",
              expiresAt: new Date(),
              role: "member",
            },
            locale: "en",
          },
        ),
      ).toEqual({ emailSent: false })
    }
  })

  // Mutation captured: removing the OTP callback check delivers mail to an agent.
  test.each(["email-verification", "sign-in", "forget-password"] as const)(
    "real OTP %s does not deliver to agent kind with a human-looking address",
    async (type) => {
      const { auth } = await scenario()
      const deliveries: string[] = []
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, init: RequestInit) => {
          deliveries.push(JSON.parse(String(init.body)).to)
          return new Response(JSON.stringify({ success: true }))
        }),
      )
      await auth.api.sendVerificationOTP({
        body: { email: "agent@example.com", type },
      })
      expect(deliveries).toEqual([])
      await auth.api.sendVerificationOTP({
        body: { email: "human@example.com", type },
      })
      expect(deliveries).toEqual(["human@example.com"])
    },
  )

  // Mutation captured: removing the kind check delivers reset mail to the agent.
  test("reset and verification sends retain the unknown-address response, floor and claim", async () => {
    const { auth, db } = await scenario()
    const deliveries: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init: RequestInit) => {
        deliveries.push(JSON.parse(String(init.body)).to)
        return new Response(JSON.stringify({ success: true }))
      }),
    )
    for (const send of [
      (email: string) =>
        auth.api.requestPasswordResetEmailOTP({ body: { email } }),
      (email: string) =>
        auth.api.sendVerificationOTP({
          body: { email, type: "email-verification" },
        }),
    ]) {
      for (const email of [
        "agent@example.com",
        "nobody@example.com",
        "agent-x@agents.cinzel.invalid",
      ]) {
        await db.delete(otpSendThrottle)
        const sleeps: number[] = []
        let time = 1_800_000_000_000
        const result = await sendThrottledOtp(db, email, send, {
          now: () => time,
          sleep: async (ms) => {
            sleeps.push(ms)
            time += ms
          },
        })
        expect(result).toEqual({ ok: true })
        expect(sleeps).toEqual([OTP_SEND_RESPONSE_FLOOR_MS])
        expect(await db.select().from(otpSendThrottle)).toMatchObject([
          { email, dayCount: 1 },
        ])
        expect(
          await sendThrottledOtp(db, email, send, {
            now: () => time,
            sleep: async (ms) => {
              time += ms
            },
          }),
        ).toEqual({ ok: true })
        expect((await db.select().from(otpSendThrottle))[0]?.dayCount).toBe(1)
      }
    }
    expect(deliveries).toEqual([])
  })

  // Mutation captured: removing the shared sender guard delivers OTP and invite mail.
  test.each([
    "agent-x@agents.cinzel.invalid",
    "  Agent-X@AGENTS.CINZEL.INVALID  ",
    "agent-x@agents.cinzel.invalid.",
    "  Agent-X@AGENTS.CINZEL.INVALID.  ",
  ])("OTP and invitation never deliver to %s", async (email) => {
    const { env } = await scenario()
    const deliveries: string[] = []
    const fetchImpl = vi.fn(async (_url, init) => {
      deliveries.push(JSON.parse(String(init?.body)).to)
      return new Response(JSON.stringify({ success: true }))
    })
    await deliverVerificationOtp(
      env,
      email,
      "123456",
      "en",
      "email-verification",
      fetchImpl,
    )
    await deliverInviteEmail(
      env,
      email,
      {
        expiresAt: new Date(),
        inviterName: "Owner",
        role: "member",
        workspaceName: "Workspace",
      },
      "en",
      fetchImpl,
    )
    expect(deliveries).toEqual([])
    await deliverVerificationOtp(
      env,
      "human@example.com",
      "123456",
      "en",
      "email-verification",
      fetchImpl,
    )
    expect(deliveries).toEqual(["human@example.com"])
  })
})

describe("reserved agent namespace on every user creation path", () => {
  test.each(["open", "invite"])(
    "%s: password sign-up rejects reserved domain without users or accounts",
    async (policy) => {
      const { db, env } = await scenario()
      const auth = createAuth({ ...env, AUTH_SIGNUP: policy })
      for (const email of [
        "reserved@agents.cinzel.invalid",
        "Mixed@AGENTS.CINZEL.INVALID",
      ]) {
        const response = await auth.handler(
          new Request(`${env.APP_URL}/auth/sign-up/email`, {
            body: JSON.stringify({
              email,
              name: "Reserved",
              password: "fixture-password-123",
            }),
            headers: {
              "content-type": "application/json",
              origin: env.APP_URL,
            },
            method: "POST",
          }),
        )
        expect(response.ok).toBe(false)
        expect(
          await db
            .select()
            .from(user)
            .where(eq(user.email, email.toLowerCase())),
        ).toEqual([])
      }
      expect(await db.select().from(account)).toEqual([])
      if (policy === "open") {
        const response = await auth.handler(
          new Request(`${env.APP_URL}/auth/sign-up/email`, {
            body: JSON.stringify({
              email: "normal-signup@example.com",
              name: "Normal",
              password: "fixture-password-123",
            }),
            headers: {
              "content-type": "application/json",
              origin: env.APP_URL,
            },
            method: "POST",
          }),
        )
        expect(response.status).toBe(200)
        const human = await db.query.user.findFirst({
          where: eq(user.email, "normal-signup@example.com"),
        })
        expect(human?.kind).toBe("human")
        expect(
          await db
            .select()
            .from(account)
            .where(eq(account.userId, human?.id ?? "")),
        ).toHaveLength(1)
      }
    },
  )

  test("OTP auto-create rejects reserved domain even with a valid code and allows a normal human", async () => {
    const { auth, db, env } = await scenario()
    for (const email of [
      "otp-reserved@agents.cinzel.invalid",
      "otp-normal@example.com",
    ]) {
      const otp = await auth.api.createVerificationOTP({
        body: { email, type: "sign-in" },
      })
      const response = await auth.handler(
        new Request(`${env.APP_URL}/auth/sign-in/email-otp`, {
          body: JSON.stringify({ email, otp, name: "OTP human" }),
          headers: { "content-type": "application/json", origin: env.APP_URL },
          method: "POST",
        }),
      )
      if (email.includes("agents.cinzel.invalid")) {
        expect(response.ok).toBe(false)
        expect(
          await db.select().from(user).where(eq(user.email, email)),
        ).toEqual([])
        expect(await db.select().from(account)).toEqual([])
      } else {
        expect(response.status).toBe(200)
        expect(
          await db.query.user.findFirst({ where: eq(user.email, email) }),
        ).toMatchObject({ kind: "human", emailVerified: true })
      }
    }
  })
})

test("reserved absolute-domain invites are refused before persistence while human invitations still work", async () => {
  const db = createMemoryDb()
  const { actor } = await seedOwner(db)
  for (const email of [
    "orphan@agents.cinzel.invalid.",
    "  Case@AGENTS.CINZEL.INVALID.  ",
  ]) {
    await expect(
      inviteMember(db, { actor, email, role: "member" }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.invite.emailReserved",
    })
    expect(await db.select().from(workspaceInvite)).toEqual([])
  }
  const human = await inviteMember(db, {
    actor,
    email: "human-invite@example.com",
    role: "member",
  })
  expect(human.email).toBe("human-invite@example.com")
  expect(await db.select().from(workspaceInvite)).toHaveLength(1)
})
