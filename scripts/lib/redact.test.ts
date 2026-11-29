import { expect, test } from "vitest"
import { redactSecrets } from "./redact"

test("redacts a value that has surrounding space and a newline", () => {
  const token = "  secret-token\n"
  const message = `connect ${token} then secret-token`
  expect(redactSecrets(message, { DATABASE_AUTH_TOKEN: token })).toBe(
    "connect [redacted] then [redacted]",
  )
})

test("ignores empty and whitespace-only secrets", () => {
  const message = "status ok   \n"
  expect(
    redactSecrets(message, {
      DATABASE_URL: "",
      DATABASE_AUTH_TOKEN: "   ",
      BETTER_AUTH_SECRET: "\n",
      CLOUDFLARE_EMAIL_API_TOKEN: "\t",
    }),
  ).toBe(message)
})

test("redacts several secrets, including one nested in another", () => {
  const token = "super-secret-token"
  const url = `libsql://db.example?authToken=${token}`
  expect(
    redactSecrets(
      `connect ${url} with ${token} key=zen root=rootkey mail=cf-email-token api=cf-api-token account=cf-account-123`,
      {
        DATABASE_URL: url,
        DATABASE_AUTH_TOKEN: token,
        OPENCODE_CINZEL_API_KEY: "zen",
        ROOT_API_KEY: "rootkey",
        CINZEL_MCP_API_KEY: "",
        RESEND_API_KEY: "resend-key",
        CLOUDFLARE_ACCOUNT_ID: "cf-account-123",
        CLOUDFLARE_EMAIL_API_TOKEN: "cf-email-token",
        CLOUDFLARE_API_TOKEN: "cf-api-token",
        BETTER_AUTH_SECRET: "auth-secret",
      },
    ),
  ).toBe(
    "connect [redacted] with [redacted] key=[redacted] root=[redacted] mail=[redacted] api=[redacted] account=[redacted]",
  )
})

test("redacts a short secret and an extra generated value", () => {
  const generated = "generated-root-key-not-in-env\n"
  expect(
    redactSecrets(
      "dev and generated-root-key-not-in-env",
      { ROOT_API_KEY: "dev" },
      [generated],
    ),
  ).toBe("[redacted] and [redacted]")
})

// Mutation captured: leaving AI_API_KEY out of secretEnvNames would print
// the gateway key in installer and tooling output.
test("redacts the generic AI gateway key", () => {
  expect(
    redactSecrets("401 for gw-key-abc in request", {
      AI_API_KEY: "gw-key-abc",
    }),
  ).toBe("401 for [redacted] in request")
})

// Mutation captured: masking only the literal value lets a secret with a
// quote or a backslash through when a server echoes it inside JSON.
test("redacts the JSON-escaped spelling of a secret", () => {
  const key = 'gw"key\\with-escapes'
  const body = JSON.stringify({ message: `bad key ${key}` })
  const out = redactSecrets(body, { AI_API_KEY: key })
  expect(out).not.toContain(JSON.stringify(key).slice(1, -1))
  expect(out).toContain("[redacted]")
  expect(JSON.parse(out).message).toBe("bad key [redacted]")
})

test("redacts the Vercel Gateway credential from release diagnostics", () => {
  const key = "fixture-vercel-release-credential"
  expect(
    redactSecrets(`upstream echoed ${key}`, { AI_GATEWAY_API_KEY: key }),
  ).toBe("upstream echoed [redacted]")
})
