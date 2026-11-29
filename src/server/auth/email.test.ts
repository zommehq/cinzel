import { describe, expect, test, vi } from "vitest"
import { deliverVerificationOtp } from "./email"

const baseEnv = {
  AUTH_EMAIL_FROM: "Cinzel <no-reply@example.com>",
  CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  CLOUDFLARE_EMAIL_API_TOKEN: "cf-email-token-should-never-print",
  ENV: "production",
}

function okFetch(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })
}

describe("deliverVerificationOtp (Cloudflare Email Service)", () => {
  test("does not send when ENV=local", async () => {
    const fetchImpl = okFetch({ success: true })
    await deliverVerificationOtp(
      { ...baseEnv, ENV: "local" },
      "a@example.com",
      "123456",
      "pt-BR",
      "email-verification",
      fetchImpl,
    )
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test("sends through the Cloudflare REST API on success", async () => {
    const fetchImpl = okFetch({ success: true, result: {} })
    await deliverVerificationOtp(
      baseEnv,
      "a@example.com",
      "123456",
      "pt-BR",
      "email-verification",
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
    expect(headers.Authorization).toBe(
      "Bearer cf-email-token-should-never-print",
    )
    const body = JSON.parse(options.body as string) as Record<string, string>
    expect(body.to).toBe("a@example.com")
    expect(body.from).toBe("Cinzel <no-reply@example.com>")
    expect(body.subject).toBe("Seu código de verificação do Cinzel")
    expect(body.text).toContain("123456")
    expect(body.html).toContain("123456")
  })

  test("fails when the envelope reports success:false, citing only numeric codes", async () => {
    const fetchImpl = okFetch({
      success: false,
      errors: [{ code: 1001, message: "detailed reason that must not leak" }],
    })
    let message = ""
    try {
      await deliverVerificationOtp(
        baseEnv,
        "a@example.com",
        "123456",
        "en",
        "email-verification",
        fetchImpl,
      )
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/failed/)
    expect(message).toContain("1001")
    expect(message).not.toContain("detailed reason that must not leak")
    expect(message).not.toContain("cf-email-token-should-never-print")
  })

  test("fails on HTTP 4xx without leaking the token", async () => {
    const fetchImpl = okFetch({ success: false, errors: [{ code: 9109 }] }, 403)
    let message = ""
    try {
      await deliverVerificationOtp(
        baseEnv,
        "a@example.com",
        "123456",
        "en",
        "email-verification",
        fetchImpl,
      )
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toContain("403")
    expect(message).toContain("9109")
    expect(message).not.toContain("cf-email-token-should-never-print")
  })

  test("requires the three env names outside local, naming only the names", async () => {
    const fetchImpl = okFetch({ success: true })
    let message = ""
    try {
      await deliverVerificationOtp(
        { ENV: "production" },
        "a@example.com",
        "123456",
        "en",
        "email-verification",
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
      deliverVerificationOtp(
        { ...baseEnv, CLOUDFLARE_ACCOUNT_ID: "../../user/tokens" },
        "user@cinzel.local",
        "123456",
        "pt-BR",
        "email-verification",
        fetchImpl,
      ),
    ).rejects.toThrow("32-character hex id")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test("uses the password-reset copy for forget-password OTPs", async () => {
    const fetchImpl = okFetch({ success: true, result: {} })
    await deliverVerificationOtp(
      baseEnv,
      "a@example.com",
      "123456",
      "en",
      "forget-password",
      fetchImpl,
    )
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [, options] = fetchImpl.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(options.body as string) as Record<string, string>
    expect(body.subject).toBe("Reset your Cinzel password")
    expect(body.text).toContain("123456")
    expect(body.text).not.toContain("verification code")
  })
})
