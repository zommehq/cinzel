import { createAuthEndpoint } from "@better-auth/core/api"
import { APIError } from "better-auth"
import { setSessionCookie } from "better-auth/cookies"
import { z } from "zod"

/** Fixed break-glass account. It is a normal user: no password, no workspace. */
export const ROOT_USER_EMAIL = "root@cinzel.local"
export const ROOT_USER_NAME = "Root"

/** Shared identity for the HTTP and offline break-glass account creation. */
export function rootUserCreateInput() {
  return {
    email: ROOT_USER_EMAIL,
    emailVerified: true,
    name: ROOT_USER_NAME,
  }
}

/** Better Auth path (the `/auth` mount is added by `basePath`). */
export const ROOT_TOKEN_ENDPOINT_PATH = "/root-token/sign-in"

/** Public HTTP path, after `normalizeAuthPath`. */
export const ROOT_TOKEN_HTTP_PATH = "/auth/root-token/sign-in"

export const ROOT_TOKEN_MIN_LENGTH = 32

/** One live break-glass session, kept for 12 hours. */
export const ROOT_SESSION_TTL_SECONDS = 12 * 60 * 60

const PROXY_HEADERS = [
  "cf-connecting-ip",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
] as const

/**
 * A token shorter than 32 characters is treated as unset. The route then
 * answers 404, the same as a path that does not exist.
 */
export function configuredRootToken(
  token: string | undefined,
): string | undefined {
  const trimmed = token?.trim() ?? ""
  if (trimmed.length < ROOT_TOKEN_MIN_LENGTH) return undefined
  return trimmed
}

export function rootTokenConfigured(token: string | undefined): boolean {
  return configuredRootToken(token) !== undefined
}

/**
 * The signup-policy exception is this narrow on purpose: a configured token
 * must not let anyone register `root@cinzel.local` through sign-up.
 */
export function allowRootUserCreate(
  token: string | undefined,
  path: string | undefined,
): boolean {
  return rootTokenConfigured(token) && path === ROOT_TOKEN_ENDPOINT_PATH
}

/** True when any proxy header is present, including an empty value. */
export function requestCameThroughProxy(headers: Headers): boolean {
  return PROXY_HEADERS.some((name) => headers.has(name))
}

export function readRootToken(env: object): string | undefined {
  const value = (env as { CINZEL_ROOT_TOKEN?: unknown }).CINZEL_ROOT_TOKEN
  return typeof value === "string" ? value : undefined
}

/**
 * Headers the endpoint is allowed to trust. A real request wins, so a
 * caller cannot pass a clean `headers` bag next to a proxied `Request`.
 * `auth.api` with no request is refused until it passes a clean bag.
 */
export function headersForRootTokenGate(ctx: {
  headers?: HeadersInit | undefined
  request?: Request | undefined
}): Headers | undefined {
  if (ctx.request) return ctx.request.headers
  if (ctx.headers === undefined) return undefined
  return new Headers(ctx.headers)
}

/**
 * SHA-256 both sides, then XOR every digest byte. The loop never returns
 * early, so a mismatch on the first character takes the same compares as a
 * mismatch on the last. Works in Node, Deno, and Workers (`crypto.subtle`).
 */
export async function rootTokensMatch(
  provided: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder()
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ])
  const left = new Uint8Array(leftDigest)
  const right = new Uint8Array(rightDigest)
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0)
  }
  return diff === 0
}

export function rootTokenPlugin(options: { token: string | undefined }) {
  return {
    id: "root-token",
    endpoints: {
      signInRootToken: createAuthEndpoint(
        ROOT_TOKEN_ENDPOINT_PATH,
        {
          method: "POST",
          body: z.object({
            token: z.string(),
          }),
        },
        async (ctx) => {
          const expected = configuredRootToken(options.token)
          if (!expected) throw ctx.error("NOT_FOUND")

          const headers = headersForRootTokenGate(ctx)
          if (!headers || requestCameThroughProxy(headers)) {
            throw ctx.error("NOT_FOUND")
          }

          const matches = await rootTokensMatch(ctx.body.token, expected)
          if (!matches) {
            console.info("root-token sign-in denied")
            throw ctx.error("UNAUTHORIZED", { message: "Unauthorized" })
          }

          const adapter = ctx.context.internalAdapter
          let found = await adapter.findUserByEmail(ROOT_USER_EMAIL, {
            includeAccounts: true,
          })
          let user = found?.user
          if (!user) {
            try {
              user = await adapter.createUser(rootUserCreateInput(), {
                method: "root-token",
              })
              found = { accounts: [], user }
            } catch (error) {
              if (error instanceof APIError) throw error
              found = await adapter.findUserByEmail(ROOT_USER_EMAIL, {
                includeAccounts: true,
              })
              user = found?.user
              if (!user) throw error
            }
          }
          if ((found?.accounts.length ?? 0) > 0) {
            console.info("root-token sign-in denied (account exists)")
            throw ctx.error("UNAUTHORIZED", { message: "Unauthorized" })
          }
          if (!user) {
            throw ctx.error("UNAUTHORIZED", { message: "Unauthorized" })
          }

          // Drop every previous row first so a failed create cannot leave
          // two live sessions. overrideAll is required: this version of
          // createSession writes its own expiresAt after `override`.
          await adapter.deleteUserSessions(user.id)
          const session = await adapter.createSession(
            user.id,
            false,
            {
              expiresAt: new Date(Date.now() + ROOT_SESSION_TTL_SECONDS * 1000),
            },
            true,
          )
          if (!session) {
            throw ctx.error("UNAUTHORIZED", { message: "Unauthorized" })
          }
          await setSessionCookie(ctx, { session, user })
          console.info(`root-token sign-in ok ${user.id}`)
          return ctx.json({ ok: true })
        },
      ),
    },
  }
}
