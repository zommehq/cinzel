import { createRequire } from "node:module"
import { expect, type Page, test } from "@playwright/test"
import { e2eDatabasePath } from "./helpers/local-database"

const require = createRequire(import.meta.url)
const Database = require("better-sqlite3") as typeof import("better-sqlite3")

/**
 * The exact session cookie names Better Auth 1.7.4 emits for this app:
 * `cookiePrefix: "cinzel"` (`src/server/auth/index.ts`) + the library's
 * default `session_token` name, with the `__Secure-` variant on secure
 * (https) requests — the https form is asserted by
 * `src/server/auth/root-token.workers.test.ts`. No other name is copied
 * into the browser context.
 */
const SESSION_COOKIE_NAMES = new Set([
  "cinzel.session_token",
  "__Secure-cinzel.session_token",
])

const rootEmail = "root@cinzel.local"
const ROOT_TOKEN_ENDPOINT = "/auth/root-token/sign-in"
// WHATWG `URL` reports an IPv6 hostname with brackets (`http://[::1]:x`
// → hostname `[::1]`), so the bracketed form is the accepted one.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"])

/**
 * Deletes the membership of the synthetic root user so the token session
 * starts without a workspace and lands on onboarding. It runs against the
 * resolved local e2e database (see `helpers/local-database`, which reads
 * only `E2E_DATABASE_URL` — the inherited `DATABASE_URL` is ignored — and
 * refuses anything but a local `file:` database before any access),
 * touches only that user's membership rows, and never deletes the
 * database itself.
 */
function clearRootMembership(): void {
  const db = new Database(e2eDatabasePath())
  try {
    db.pragma("foreign_keys = ON")
    db.prepare(
      `delete from workspace_membership
       where userId in (select id from user where email = ?)`,
    ).run(rootEmail)
  } finally {
    db.close()
  }
}

/**
 * The root-token sign-in is a local break-glass route. The test refuses to
 * run — and to clean the membership — unless the Playwright baseURL points
 * to loopback, so the token is never sent to a network server. Returns the
 * origin used for the endpoint and the `Origin` header.
 */
function loopbackOrigin(baseURL: string | undefined): string {
  let url: URL
  try {
    url = new URL(baseURL ?? "")
  } catch {
    throw new Error(
      "Playwright baseURL is not a valid URL; the root-token e2e refuses to run",
    )
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      `root-token e2e requires a loopback Playwright baseURL (localhost, 127.0.0.1 or [::1]); refusing host "${url.hostname}"`,
    )
  }
  return url.origin
}

/**
 * The token is mandatory (at least 32 characters, the same rule the
 * server applies) and is read only from this process's environment —
 * never a fallback default, never printed.
 */
function rootToken(): string {
  const token = process.env.CINZEL_ROOT_TOKEN?.trim() ?? ""
  if (token.length < 32) {
    throw new Error(
      "CINZEL_ROOT_TOKEN must be set with at least 32 characters for the root-token e2e",
    )
  }
  return token
}

/**
 * The session cookies Better Auth can set (the exact names in
 * `SESSION_COOKIE_NAMES`), the only names this test copies into the
 * browser context. The domain derives from the validated baseURL; the
 * `Set-Cookie` attributes (`path`, `secure`, `httponly`, `samesite`)
 * are preserved, unknown attributes are dropped.
 */
function sessionCookies(
  setCookieHeaders: string[],
  origin: string,
): Array<{
  domain: string
  httpOnly: boolean
  name: string
  path: string
  sameSite: "Strict" | "Lax" | "None"
  secure: boolean
  value: string
}> {
  const domain = new URL(origin).hostname
  const cookies: Array<{
    domain: string
    httpOnly: boolean
    name: string
    path: string
    sameSite: "Strict" | "Lax" | "None"
    secure: boolean
    value: string
  }> = []
  for (const header of setCookieHeaders) {
    const parts = header.split(";").map((part) => part.trim())
    const first = parts[0] ?? ""
    const eq = first.indexOf("=")
    const name = first.slice(0, eq)
    if (eq < 1 || !SESSION_COOKIE_NAMES.has(name)) continue
    let path = "/"
    let secure = false
    let httpOnly = false
    let sameSite: "Strict" | "Lax" | "None" | undefined
    for (const attribute of parts.slice(1)) {
      const at = attribute.indexOf("=")
      const key = (at < 0 ? attribute : attribute.slice(0, at)).toLowerCase()
      const value = at < 0 ? "" : attribute.slice(at + 1)
      if (key === "path" && value.length > 0) path = value
      else if (key === "secure") secure = true
      else if (key === "httponly") httpOnly = true
      else if (key === "samesite") {
        const site = value.toLowerCase()
        if (site === "strict") sameSite = "Strict"
        else if (site === "lax") sameSite = "Lax"
        else if (site === "none") sameSite = "None"
      }
    }
    cookies.push({
      domain,
      httpOnly,
      name,
      path,
      sameSite: sameSite ?? "Lax",
      secure,
      value: first.slice(eq + 1),
    })
  }
  return cookies
}

async function signInAsRoot(page: Page, origin: string) {
  const token = rootToken()
  clearRootMembership()
  // Native `fetch`, not `page.request`: the APIRequest body (with the
  // token) would be recorded in the trace retained on failure; `fetch`
  // runs outside the traced context and the session cookie is copied
  // into the browser context instead.
  const response = await fetch(`${origin}${ROOT_TOKEN_ENDPOINT}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
    },
    body: JSON.stringify({ token }),
  })
  expect(response.status, "root-token sign-in").toBe(200)
  const cookies = sessionCookies(response.headers.getSetCookie(), origin)
  expect(
    cookies.length,
    "session cookie in the sign-in response",
  ).toBeGreaterThan(0)
  await page.context().addCookies(cookies)
  const jar = await page.context().cookies(origin)
  expect(
    jar.some((cookie) => SESSION_COOKIE_NAMES.has(cookie.name)),
    "session cookie in the browser context",
  ).toBe(true)
}

test("entra por token, abre / como root e conclui o onboarding", async ({
  baseURL,
  page,
}) => {
  // Loopback host is validated before authenticating or cleaning the
  // membership; the endpoint and the Origin header derive from the same
  // Playwright baseURL.
  const origin = loopbackOrigin(baseURL)
  await signInAsRoot(page, origin)
  await page.goto("/")
  await page.locator("html[data-hydrated]").waitFor()
  await expect(page).toHaveURL(/\/onboarding$/)
  await expect(
    page.getByRole("heading", { name: "Criar workspace" }),
  ).toBeVisible()

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  await page
    .getByRole("textbox", { name: "Nome do workspace" })
    .fill(`Root workspace ${suffix}`)
  await page.getByRole("button", { name: "Continuar" }).click()

  await expect(page).toHaveURL(/\/issues$/)
  // DJA-288: the switcher trigger shows the workspace; the signed-in user
  // is shown by the user menu in the sidebar footer.
  const switcher = page.getByTestId("workspace-switcher").first()
  await expect(switcher).toContainText(`Root workspace ${suffix}`)
  await page.getByTestId("user-menu").first().click()
  await expect(
    page.getByRole("menu").getByText("Conectado como Root", { exact: true }),
  ).toBeVisible()
})
