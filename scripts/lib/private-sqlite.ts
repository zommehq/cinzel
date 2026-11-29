/**
 * Local SQLite files are created at mode 0600 before the client opens
 * them. `open` applies the umask, so a 022 umask would leave 0644; `chmod`
 * does not. `-wal` and `-shm` are left alone (only the main file).
 */
import { chmodSync, closeSync, mkdirSync, openSync, statSync } from "node:fs"
import { dirname } from "node:path"

const FILE_MODE = 0o600
const DIR_MODE = 0o700

/**
 * Path libSQL opens for a `file:` URL, or null for anything else
 * (`http:`, `libsql:`, `:memory:`). Query and fragment are not part of
 * the file. `file:/abs`, `file:///abs` and `file://localhost/abs` are
 * absolute; `file:relative.db` stays relative.
 */
export function sqliteFilePath(url: string): string | null {
  const trimmed = url.trim()
  const colon = trimmed.indexOf(":")
  if (colon <= 0) return null
  if (trimmed.slice(0, colon).toLowerCase() !== "file") return null
  let rest = trimmed.slice(colon + 1)
  const hash = rest.indexOf("#")
  if (hash !== -1) rest = rest.slice(0, hash)
  const query = rest.indexOf("?")
  if (query !== -1) rest = rest.slice(0, query)
  if (rest.startsWith("//")) {
    const after = rest.slice(2)
    const slash = after.indexOf("/")
    if (slash === -1) return null
    const host = after.slice(0, slash)
    if (host !== "" && host.toLowerCase() !== "localhost") return null
    rest = after.slice(slash)
  }
  let path: string
  try {
    path = decodeURIComponent(rest)
  } catch {
    return null
  }
  if (path.length === 0 || path === ":memory:" || path.startsWith(":memory:")) {
    return null
  }
  return path
}

export function ensurePrivateSqliteFile(url: string): void {
  const path = sqliteFilePath(url)
  if (!path) return
  const parent = dirname(path)
  if (parent.length > 0) mkdirSync(parent, { recursive: true })
  const fd = openSync(path, "a", FILE_MODE)
  closeSync(fd)
  chmodSync(path, FILE_MODE)
  const mode = statSync(path).mode & 0o777
  if (mode !== FILE_MODE) {
    throw new Error(`${path} mode is ${mode.toString(8)}, expected 600`)
  }
}

/** `sqld --db-path` is a directory. 0700 so other users cannot traverse it. */
export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: DIR_MODE })
  chmodSync(path, DIR_MODE)
  const mode = statSync(path).mode & 0o777
  if (mode !== DIR_MODE) {
    throw new Error(`${path} mode is ${mode.toString(8)}, expected 700`)
  }
}
