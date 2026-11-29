/**
 * Shared resolution of the local SQLite database that e2e specs seed and
 * clean directly (bypassing the dev server's own pool).
 *
 * - `E2E_DATABASE_URL` (dedicated, opt-in) selects the database. The
 *   generic `DATABASE_URL` is ignored, so a value inherited from the
 *   shell or `.env` can never redirect the seeds or the cleanup.
 *   The variable is documented for the private e2e recipe only: that
 *   recipe exports `DATABASE_URL` and `E2E_DATABASE_URL` to the same
 *   disposable URL so the specs and the dev server agree on one file.
 * - Absent → `file:.data/cinzel-e2e.db`, the suite's conventional file.
 *   Defined but empty/whitespace → refused; never a silent fallback.
 * - Only local `file:` URLs without an authority: `file:rel`,
 *   `file:/abs`, `file:///abs`, percent-encoded. A `file://…` URL with
 *   any authority (including `file://localhost`) is refused before any
 *   access — WHATWG parsing reports an empty hostname for
 *   `file://localhost/…`, which would extract a divergent path.
 *   Raw `?`/`#` delimiters (even empty), backslashes (WHATWG folds
 *   them into `/`), query, fragment, remote host, whitespace, control
 *   characters and invalid percent-escapes are all refused before any
 *   access. Errors name the offending class, never the whole URL.
 * - The path is percent-decoded the way libSQL decodes it, so the seed
 *   (libSQL) and the cleanup (better-sqlite3) always open the same
 *   file. A form the helper cannot map to that exact file is refused,
 *   never opened as a different database.
 */

/** The suite's conventional e2e database (the one `scripts/e2e.ts` migrates). */
export const DEFAULT_E2E_DATABASE_URL = "file:.data/cinzel-e2e.db"

/**
 * The `file:` URL the e2e specs must share with the dev server they
 * test: `E2E_DATABASE_URL` when defined (validated as local), or the
 * conventional path when absent. Throws — without connecting — when
 * `E2E_DATABASE_URL` is set to whitespace or names anything but a
 * local `file:` database.
 */
export function resolveE2eDatabaseUrl(): string {
  const override = process.env.E2E_DATABASE_URL
  if (override === undefined) return DEFAULT_E2E_DATABASE_URL
  const trimmed = override.trim()
  if (trimmed.length === 0) {
    throw new Error(
      "E2E_DATABASE_URL is set but empty; unset it or point it at a local file: SQLite database",
    )
  }
  localFilePath(trimmed)
  return trimmed
}

/**
 * Validates that `url` names a local SQLite `file:` database. Throws
 * before any access, without ever echoing the URL (it may embed
 * credentials).
 */
export function assertLocalFileDatabaseUrl(url: string): void {
  const trimmed = url.trim()
  if (trimmed.length === 0) {
    throw new Error("E2E database URL must name a non-empty local file: path")
  }
  localFilePath(trimmed)
}

/**
 * The filesystem path behind the resolved e2e database URL, for drivers
 * that take a path instead of a URL (better-sqlite3): `file:///abs/x.db`
 * → `/abs/x.db`; the relative form `file:rel/x.db` keeps the path as
 * written, resolved against the process cwd — the same rule the libSQL
 * client applies, including percent-decoding.
 */
export function e2eDatabasePath(): string {
  return localFilePath(resolveE2eDatabaseUrl())
}

function localFilePath(url: string): string {
  if (/[\p{C}\s]/u.test(url)) {
    throw new Error(
      "E2E database URL must be plain text; whitespace and control characters are refused",
    )
  }
  // Raw delimiters WHATWG normalization can hide: an empty `?` or `#`
  // vanishes from `search`/`hash`, and a backslash is folded into `/`
  // in the parsed path. Refuse them on the raw text.
  if (url.includes("?") || url.includes("#")) {
    throw new Error("E2E database URL must not carry a query or a fragment")
  }
  if (url.includes("\\")) {
    throw new Error(
      "E2E database URL must not contain a backslash; only plain file: paths are accepted",
    )
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(
      "E2E database URL is not a valid URL; refusing it before any access",
    )
  }
  if (parsed.protocol !== "file:") {
    throw new Error(
      `E2E database URL must be a local SQLite file: URL; refusing scheme "${parsed.protocol.slice(0, -1)}"`,
    )
  }
  if (parsed.hostname !== "") {
    throw new Error(
      "E2E database URL must not name a host; only local file: paths are accepted",
    )
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error("E2E database URL must not carry a query or a fragment")
  }
  // `file:rel` and `file:/abs` keep the path as written; `file:///abs`
  // drops the empty host. WHATWG `pathname` would turn `file:rel` into
  // an absolute `/.data/...`, so the raw tail after `file:` is the path.
  const rest = url.slice("file:".length)
  // WHATWG reports an empty hostname even for `file://localhost/…`, so
  // the raw form decides: only the empty-authority form (`file:///abs`)
  // is accepted; any other authority is refused before access.
  if (rest.startsWith("//")) {
    const next = rest.indexOf("/", 2)
    const authority = next === -1 ? rest.slice(2) : rest.slice(2, next)
    if (authority !== "") {
      throw new Error(
        "E2E database URL must not name a host; only local file: paths are accepted",
      )
    }
  }
  const path = rest.startsWith("//") ? rest.slice(2) : rest
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    throw new Error(
      "E2E database URL has an invalid percent-escape in its path; refusing before any access",
    )
  }
  if (/\p{C}/u.test(decoded)) {
    throw new Error("E2E database path must not contain control characters")
  }
  if (decoded.length === 0) {
    throw new Error("E2E database URL must name a non-empty local file: path")
  }
  return decoded
}
