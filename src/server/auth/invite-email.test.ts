import { eq, sql } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { inviteMember, revokeInvite } from "@/server/commands/membership"
import {
  activityEvent,
  otpSendThrottle,
  workspaceInvite,
} from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  deliverInviteEmail,
  inviteEmailCopy,
  sendInviteEmail,
} from "./invite-email"
import { claimOtpSend } from "./otp-send-throttle"

const baseEnv = {
  APP_URL: "https://cinzel.example",
  AUTH_EMAIL_FROM: "Cinzel <no-reply@example.com>",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  CLOUDFLARE_EMAIL_API_TOKEN: "cf-invite-token-must-not-print",
  ENV: "production",
}

const content = {
  expiresAt: new Date("2026-10-17T12:00:00Z"),
  inviterName: "Ana",
  role: "admin" as const,
  workspaceName: "Acme Engineering",
}

function okFetch(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue({
    json: async () => body,
    ok: status >= 200 && status < 300,
    status,
  })
}

function expiryOf(locale: "en" | "pt-BR", value: Date) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(value)
}

describe("inviteEmailCopy", () => {
  test("pt-BR: subject, inviter, workspace, role, expiry and the sign-up link", () => {
    const copy = inviteEmailCopy("pt-BR", content, baseEnv.APP_URL)
    expect(copy.subject).toBe("Convite para Acme Engineering no Cinzel")
    expect(copy.text).toBe(
      `Ana convidou você para o workspace Acme Engineering no Cinzel, com o papel Admin. O convite expira em ${expiryOf("pt-BR", content.expiresAt)}. Entre ou crie sua conta em https://cinzel.example/sign-up.`,
    )
    expect(copy.html).toContain(
      `<a href="https://cinzel.example/sign-up">Entre ou crie sua conta</a>`,
    )
  })

  test("en: subject, inviter, workspace, role, expiry and the sign-up link", () => {
    const copy = inviteEmailCopy("en", content, baseEnv.APP_URL)
    expect(copy.subject).toBe("Invitation to Acme Engineering on Cinzel")
    expect(copy.text).toBe(
      `Ana invited you to the Acme Engineering workspace on Cinzel with the role Admin. The invite expires on ${expiryOf("en", content.expiresAt)}. Sign in or create your account at https://cinzel.example/sign-up.`,
    )
    expect(copy.html).toContain(
      `<a href="https://cinzel.example/sign-up">Sign in or create your account</a>`,
    )
  })

  test("labels the role from the catalog for admin and member", () => {
    const admin = inviteEmailCopy("pt-BR", content, baseEnv.APP_URL)
    expect(admin.text).toContain("com o papel Admin.")
    const member = inviteEmailCopy(
      "en",
      { ...content, role: "member" },
      baseEnv.APP_URL,
    )
    expect(member.text).toContain("with the role Member.")
  })

  test("escapes a hostile workspace name and inviter name in the html only", () => {
    const copy = inviteEmailCopy(
      "en",
      {
        ...content,
        inviterName: "Ana <script>",
        workspaceName: "<img src=x onerror=alert(1)>",
      },
      baseEnv.APP_URL,
    )
    expect(copy.html).toContain("&lt;img src=x onerror=alert(1)&gt;")
    expect(copy.html).not.toContain("<img src=x onerror=alert(1)>")
    expect(copy.html).toContain("Ana &lt;script&gt;")
    expect(copy.html).not.toContain("<script>")
    // Subject and plain text are not HTML: the raw names stay raw there.
    expect(copy.subject).toContain("<img src=x onerror=alert(1)>")
    expect(copy.text).toContain("Ana <script>")
    expect(copy.text).toContain("<img src=x onerror=alert(1)>")
  })

  test("the link is the bare sign-up page: no e-mail, token or invite id in the URL", () => {
    const copy = inviteEmailCopy(
      "en",
      { ...content, inviterName: "Ana", workspaceName: "Acme" },
      baseEnv.APP_URL,
    )
    const href = /href="([^"]*)"/.exec(copy.html)?.[1]
    expect(href).toBe("https://cinzel.example/sign-up")
    expect(href).not.toContain("@")
    expect(href).not.toContain("inv_")
    expect(href).not.toContain("token")
  })

  test("the subject is a single line: CR/LF and control characters become spaces", () => {
    const copy = inviteEmailCopy(
      "en",
      {
        ...content,
        workspaceName: "workspace\r\nBcc: x@example.com",
      },
      baseEnv.APP_URL,
    )
    expect(copy.subject).toBe(
      "Invitation to workspace  Bcc: x@example.com on Cinzel",
    )
    expect(copy.subject).not.toContain("\r")
    expect(copy.subject).not.toContain("\n")
    expect(copy.subject).not.toContain("\u0000")
    // The text and html bodies keep the name as-is (escaping already applies
    // to the html): only the subject is forced onto one line.
    expect(copy.text).toContain("workspace\r\nBcc: x@example.com")
    expect(copy.html).toContain("workspace\r\nBcc: x@example.com")
  })
})

describe("deliverInviteEmail (Cloudflare Email Service)", () => {
  test("does not send when ENV=local", async () => {
    const fetchImpl = okFetch({ success: true })
    await deliverInviteEmail(
      { ...baseEnv, ENV: "local" },
      "ana@cinzel.local",
      content,
      "pt-BR",
      fetchImpl,
    )
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test("posts the copy through the shared Cloudflare request", async () => {
    const fetchImpl = okFetch({ success: true, result: {} })
    await deliverInviteEmail(
      baseEnv,
      "ana@cinzel.local",
      content,
      "pt-BR",
      fetchImpl,
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, options] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/email/sending/send",
    )
    expect(options.method).toBe("POST")
    expect(options.redirect).toBe("error")
    const headers = options.headers as Record<string, string>
    expect(headers["Content-Type"]).toBe("application/json")
    expect(headers.Authorization).toBe("Bearer cf-invite-token-must-not-print")
    const body = JSON.parse(options.body as string) as Record<string, string>
    expect(body.to).toBe("ana@cinzel.local")
    expect(body.from).toBe("Cinzel <no-reply@example.com>")
    expect(body.subject).toBe("Convite para Acme Engineering no Cinzel")
    // The recipient's e-mail never travels in the message body.
    expect(body.html).not.toContain("ana@cinzel.local")
    expect(body.text).not.toContain("ana@cinzel.local")
    expect(body.html).toContain("https://cinzel.example/sign-up")
  })

  test("a hostile name stays escaped in the posted html", async () => {
    const fetchImpl = okFetch({ success: true, result: {} })
    await deliverInviteEmail(
      baseEnv,
      "ana@cinzel.local",
      { ...content, workspaceName: "<img src=x onerror=alert(1)>" },
      "en",
      fetchImpl,
    )
    const [, options] = fetchImpl.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(options.body as string) as Record<string, string>
    expect(body.html).toContain("&lt;img src=x onerror=alert(1)&gt;")
    expect(body.html).not.toContain("<img src=x onerror=alert(1)>")
  })

  test("fails when the envelope reports success:false, citing only numeric codes", async () => {
    const fetchImpl = okFetch({
      success: false,
      errors: [{ code: 1001, message: "detailed reason that must not leak" }],
    })
    let message = ""
    try {
      await deliverInviteEmail(
        baseEnv,
        "ana@cinzel.local",
        content,
        "en",
        fetchImpl,
      )
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/failed/)
    expect(message).toContain("1001")
    expect(message).not.toContain("detailed reason that must not leak")
    expect(message).not.toContain("cf-invite-token-must-not-print")
  })

  test("fails on HTTP 4xx without leaking the token or the address", async () => {
    const fetchImpl = okFetch({ success: false, errors: [{ code: 9109 }] }, 403)
    let message = ""
    try {
      await deliverInviteEmail(
        baseEnv,
        "ana@cinzel.local",
        content,
        "en",
        fetchImpl,
      )
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toContain("403")
    expect(message).toContain("9109")
    expect(message).not.toContain("cf-invite-token-must-not-print")
    expect(message).not.toContain("ana@cinzel.local")
  })

  test("requires the three env names outside local, naming only the names", async () => {
    const fetchImpl = okFetch({ success: true })
    let message = ""
    try {
      await deliverInviteEmail(
        { APP_URL: baseEnv.APP_URL, ENV: "production" },
        "ana@cinzel.local",
        content,
        "en",
        fetchImpl,
      )
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toContain("CLOUDFLARE_ACCOUNT_ID")
    expect(message).toContain("CLOUDFLARE_EMAIL_API_TOKEN")
    expect(message).toContain("AUTH_EMAIL_FROM")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test("refuses an account id that is not 32 hex characters", async () => {
    const fetchImpl = vi.fn()
    await expect(
      deliverInviteEmail(
        { ...baseEnv, CLOUDFLARE_ACCOUNT_ID: "../../user/tokens" },
        "ana@cinzel.local",
        content,
        "en",
        fetchImpl,
      ),
    ).rejects.toThrow("32-character hex id")
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

async function seeded() {
  const db = createMemoryDb()
  const seeded = await seedOwner(db, {
    email: "owner@cinzel.local",
    name: "Rita Owner",
  })
  return { ...seeded, db }
}

describe("sendInviteEmail (adapter: claim, names, delivery)", () => {
  test("mails the invite on success and records the namespaced throttle claim", async () => {
    const { actor, db } = await seeded()
    const invite = await inviteMember(db, {
      actor,
      email: "Ana.Silva@Cinzel.LOCAL",
      role: "member",
    })
    const fetchImpl = okFetch({ success: true, result: {} })
    const result = await sendInviteEmail(
      db,
      baseEnv,
      { actor, invite, locale: "pt-BR" },
      fetchImpl,
    )
    expect(result).toEqual({ emailSent: true })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [, options] = fetchImpl.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(options.body as string) as Record<string, string>
    expect(body.to).toBe("ana.silva@cinzel.local")
    expect(body.html).toContain("Rita Owner")
    expect(body.html).toContain("Acme Engineering")
    const [claim] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, "invite:ana.silva@cinzel.local"))
    expect(claim?.dayCount).toBe(1)
    const [row] = await db
      .select()
      .from(workspaceInvite)
      .where(eq(workspaceInvite.id, invite.id))
    expect(row?.acceptedAt).toBeNull()
    expect(row?.revokedAt).toBeNull()
  })

  test("a delivery failure keeps the invite and the activity, reports emailSent: false, and logs without address or token", async () => {
    const { actor, db } = await seeded()
    const invite = await inviteMember(db, {
      actor,
      email: "bia@cinzel.local",
      role: "member",
    })
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    let logged = ""
    try {
      const result = await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite, locale: "en" },
        okFetch(
          { success: false, errors: [{ code: 9109, message: "do not leak" }] },
          403,
        ),
      )
      expect(result).toEqual({ emailSent: false })
      // Capture before the restore: `mockRestore` clears the recorded calls.
      expect(spy).toHaveBeenCalledTimes(1)
      logged = spy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n")
    } finally {
      spy.mockRestore()
    }
    const [row] = await db
      .select()
      .from(workspaceInvite)
      .where(eq(workspaceInvite.id, invite.id))
    expect(row?.acceptedAt).toBeNull()
    expect(row?.revokedAt).toBeNull()
    const [event] = await db
      .select({ type: activityEvent.type })
      .from(activityEvent)
      .where(eq(activityEvent.targetId, invite.id))
    expect(event?.type).toBe("invite.created")
    expect(logged).not.toContain("bia@cinzel.local")
    expect(logged).not.toContain("cf-invite-token-must-not-print")
    expect(logged).toContain("403")
  })

  test("a revoked and reissued invite within the cooldown is created but not mailed", async () => {
    const { actor, db } = await seeded()
    const first = await inviteMember(db, {
      actor,
      email: "caio@cinzel.local",
      role: "member",
    })
    const fetchImpl = okFetch({ success: true, result: {} })
    expect(
      await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite: first, locale: "en" },
        fetchImpl,
      ),
    ).toEqual({ emailSent: true })
    await revokeInvite(db, { actor, inviteId: first.id })
    const second = await inviteMember(db, {
      actor,
      email: "caio@cinzel.local",
      role: "member",
    })
    expect(second.id).not.toBe(first.id)
    expect(
      await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite: second, locale: "en" },
        fetchImpl,
      ),
    ).toEqual({ emailSent: false })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const rows = await db
      .select({
        id: workspaceInvite.id,
        revokedAt: workspaceInvite.revokedAt,
      })
      .from(workspaceInvite)
      .where(eq(workspaceInvite.email, "caio@cinzel.local"))
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.id === first.id)?.revokedAt).not.toBeNull()
    expect(rows.find((row) => row.id === second.id)?.revokedAt).toBeNull()
  })

  test("the OTP budget of the raw address does not throttle the invite key", async () => {
    const { actor, db } = await seeded()
    await claimOtpSend(db, "dora@cinzel.local")
    const invite = await inviteMember(db, {
      actor,
      email: "dora@cinzel.local",
      role: "member",
    })
    const fetchImpl = okFetch({ success: true, result: {} })
    expect(
      await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite, locale: "en" },
        fetchImpl,
      ),
    ).toEqual({ emailSent: true })
    const rows = await db
      .select({ key: otpSendThrottle.email })
      .from(otpSendThrottle)
    expect(rows.map((row) => row.key).sort()).toEqual([
      "dora@cinzel.local",
      "invite:dora@cinzel.local",
    ])
  })

  test("one address never throttles another", async () => {
    const { actor, db } = await seeded()
    const fetchImpl = okFetch({ success: true, result: {} })
    const a = await inviteMember(db, {
      actor,
      email: "eva@cinzel.local",
      role: "member",
    })
    const b = await inviteMember(db, {
      actor,
      email: "fela@cinzel.local",
      role: "member",
    })
    expect(
      await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite: a, locale: "en" },
        fetchImpl,
      ),
    ).toEqual({ emailSent: true })
    expect(
      await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite: b, locale: "en" },
        fetchImpl,
      ),
    ).toEqual({ emailSent: true })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  test("ENV=local is a no-op: reported as sent, no fetch, no throttle row", async () => {
    const { actor, db } = await seeded()
    const invite = await inviteMember(db, {
      actor,
      email: "gustavo@cinzel.local",
      role: "member",
    })
    const fetchImpl = vi.fn()
    expect(
      await sendInviteEmail(
        db,
        { ...baseEnv, ENV: "local" },
        { actor, invite, locale: "en" },
        fetchImpl,
      ),
    ).toEqual({ emailSent: true })
    expect(fetchImpl).not.toHaveBeenCalled()
    const rows = await db.select().from(otpSendThrottle)
    expect(rows).toEqual([])
  })

  test("a network rejection logs the fixed message only: no recipient, token or body", async () => {
    const { actor, db } = await seeded()
    const invite = await inviteMember(db, {
      actor,
      email: "nia@cinzel.local",
      role: "member",
    })
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    let logged = ""
    try {
      const result = await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite, locale: "en" },
        vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
          throw new Error(
            `request failed ${invite.email} ${baseEnv.CLOUDFLARE_EMAIL_API_TOKEN} ${init.body}`,
          )
        }),
      )
      expect(result).toEqual({ emailSent: false })
      expect(spy).toHaveBeenCalledTimes(1)
      // Capture before the restore: `mockRestore` clears the recorded calls.
      logged = spy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n")
    } finally {
      spy.mockRestore()
    }
    // A rejection is not the sender's sanitized failure: the fixed message
    // stands alone — never the arbitrary error's message, stack or object.
    expect(logged).toBe("invite email delivery failed")
  })

  test("a claim storage failure after the persisted invite sends nothing and reports emailSent: false", async () => {
    const { actor, db } = await seeded()
    const invite = await inviteMember(db, {
      actor,
      email: "ota@cinzel.local",
      role: "member",
    })
    // Refuse the throttle reservation's INSERT: the claim fails after the
    // invite row already exists.
    await db.run(
      sql.raw(
        "CREATE TRIGGER reject_invite_claim BEFORE INSERT ON otp_send_throttle BEGIN SELECT RAISE(ABORT, 'synthetic throttle fault'); END",
      ),
    )
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const fetchImpl = okFetch({ success: true, result: {} })
    let logged = ""
    try {
      const result = await sendInviteEmail(
        db,
        baseEnv,
        { actor, invite, locale: "en" },
        fetchImpl,
      )
      expect(result).toEqual({ emailSent: false })
      expect(spy).toHaveBeenCalledTimes(1)
      logged = spy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n")
    } finally {
      spy.mockRestore()
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    const [row] = await db
      .select()
      .from(workspaceInvite)
      .where(eq(workspaceInvite.id, invite.id))
    expect(row?.acceptedAt).toBeNull()
    expect(row?.revokedAt).toBeNull()
    // The fault text is the trigger's own; the log stays a fixed message
    // without the recipient address.
    expect(logged).toBe("invite email delivery failed")
    expect(logged).not.toContain("ota@cinzel.local")
  })
})
