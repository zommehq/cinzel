/** Offline break-glass. Defaults to a read-only preview; never creates the target user. */
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createClient } from "@libsql/client"
import { expandConfig } from "@libsql/core/config"
import { drizzle } from "drizzle-orm/libsql"
import {
  OwnerRecoveryError,
  type RecoverOwnerInput,
  recoverWorkspaceOwner,
} from "@/server/commands/recover-owner"
import * as schema from "@/server/db/schema"
import { ensurePrivateSqliteFile, sqliteFilePath } from "./lib/private-sqlite"
import { redactSecrets } from "./lib/redact"

const usage =
  "usage: bun run db:recover-owner -- --workspace <slug|id> --email <e-mail> [--apply]"

const localArtifactSuffixes = ["", "-wal", "-shm", "-journal"] as const
const readonlySnapshotPrefix = "cinzel-recover-owner-readonly-"
const privateFileMode = 0o600
const privateDirectoryMode = 0o700

type LocalArtifactFingerprint = {
  suffix: (typeof localArtifactSuffixes)[number]
  dev: number
  ino: number
  mode: number
  size: number
  mtimeMs: number
  ctimeMs: number
  hash: string
}

type ReadonlySnapshot = {
  url: string
  cleanup: () => void
}

function captureLocalArtifacts(path: string): LocalArtifactFingerprint[] {
  const artifacts: LocalArtifactFingerprint[] = []
  for (const suffix of localArtifactSuffixes) {
    const candidate = `${path}${suffix}`
    let stats: ReturnType<typeof lstatSync>
    try {
      stats = lstatSync(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw new OwnerRecoveryError("Unable to inspect the local database files")
    }
    if (!stats.isFile()) {
      throw new OwnerRecoveryError("Local database files must be regular files")
    }
    if (suffix === "-journal" && stats.size > 0) {
      throw new OwnerRecoveryError(
        "A non-empty rollback journal is present; retry after recovery completes",
      )
    }
    artifacts.push({
      suffix,
      dev: stats.dev,
      ino: stats.ino,
      mode: stats.mode & 0o777,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      hash: createHash("sha256").update(readFileSync(candidate)).digest("hex"),
    })
  }
  return artifacts
}

function sameLocalArtifacts(
  before: LocalArtifactFingerprint[],
  after: LocalArtifactFingerprint[],
): boolean {
  return JSON.stringify(before) === JSON.stringify(after)
}

function isWithinDirectory(directory: string, candidate: string): boolean {
  const path = relative(directory, candidate)
  return (
    path === "" ||
    (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
  )
}

// The owner may be the current user or root (Linux /tmp is root:1777), never
// another user; a group/other-writable parent needs the sticky bit.
export function isTrustedSnapshotParent(
  stats: { isDirectory(): boolean; uid: number; mode: number },
  uid: number | undefined,
): boolean {
  return (
    stats.isDirectory() &&
    uid !== undefined &&
    (stats.uid === uid || stats.uid === 0) &&
    ((stats.mode & 0o022) === 0 || (stats.mode & 0o1000) !== 0)
  )
}

function trustedSnapshotParent(parent: string): string {
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(parent)
  } catch {
    throw new OwnerRecoveryError(
      "The temporary parent directory is not trusted",
    )
  }
  if (!isTrustedSnapshotParent(stats, process.getuid?.())) {
    throw new OwnerRecoveryError(
      "The temporary parent directory is not trusted",
    )
  }
  return realpathSync(parent)
}

function readonlySnapshotParent(sourcePath: string): string {
  const sourceDirectory = realpathSync(dirname(resolve(sourcePath)))
  const preferred = trustedSnapshotParent(resolve(tmpdir()))
  if (!isWithinDirectory(sourceDirectory, preferred)) return preferred
  const parent = dirname(sourceDirectory)
  if (parent === sourceDirectory) {
    throw new OwnerRecoveryError(
      "The temporary parent directory is not trusted",
    )
  }
  return trustedSnapshotParent(parent)
}

function verifySnapshotArtifact(
  path: string,
  artifact: LocalArtifactFingerprint,
): void {
  const stats = statSync(path)
  const hash = createHash("sha256").update(readFileSync(path)).digest("hex")
  if (
    (stats.mode & 0o777) !== privateFileMode ||
    stats.size !== artifact.size ||
    hash !== artifact.hash
  ) {
    throw new OwnerRecoveryError(
      "The local database changed while preparing the read-only preview",
    )
  }
}

function createReadonlySnapshot(path: string): ReadonlySnapshot {
  const before = captureLocalArtifacts(path)
  const directory = mkdtempSync(
    join(readonlySnapshotParent(path), readonlySnapshotPrefix),
  )
  try {
    chmodSync(directory, privateDirectoryMode)
    if ((statSync(directory).mode & 0o777) !== privateDirectoryMode) {
      throw new OwnerRecoveryError(
        "Unable to create a private snapshot outside the database directory",
      )
    }
    for (const artifact of before) {
      if (artifact.suffix !== "" && artifact.suffix !== "-wal") continue
      const destination = join(directory, `database.db${artifact.suffix}`)
      copyFileSync(`${path}${artifact.suffix}`, destination)
      chmodSync(destination, privateFileMode)
      verifySnapshotArtifact(destination, artifact)
    }
    const after = captureLocalArtifacts(path)
    if (!sameLocalArtifacts(before, after)) {
      throw new OwnerRecoveryError(
        "The local database changed while preparing the read-only preview",
      )
    }
    return {
      url: pathToFileURL(join(directory, "database.db")).href,
      cleanup: () => rmSync(directory, { recursive: true, force: true }),
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
}

export function parseRecoverOwnerArgs(
  argv: readonly string[],
): RecoverOwnerInput {
  const input: RecoverOwnerInput = { apply: false, email: "", workspace: "" }
  const args = argv.slice(2)
  const seen = new Set<string>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--") continue
    if (arg === "--apply") {
      if (seen.has(arg))
        throw new OwnerRecoveryError(`Repeated --apply argument\n${usage}`)
      seen.add(arg)
      input.apply = true
      continue
    }
    const eq = arg.indexOf("=")
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    if (flag !== "--workspace" && flag !== "--email") {
      throw new OwnerRecoveryError(`Unknown argument\n${usage}`)
    }
    if (seen.has(flag))
      throw new OwnerRecoveryError(`Repeated ${flag} argument\n${usage}`)
    seen.add(flag)
    if (value === undefined) value = args[++index]
    if (
      value === undefined ||
      (flag === "--workspace" && value.startsWith("--")) ||
      !value.trim()
    ) {
      throw new OwnerRecoveryError(`A value for ${flag} is required\n${usage}`)
    }
    if (flag === "--workspace") input.workspace = value.trim()
    else input.email = value.trim().toLowerCase()
  }
  if (!input.workspace)
    throw new OwnerRecoveryError(`--workspace is required\n${usage}`)
  if (
    input.email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)
  ) {
    throw new OwnerRecoveryError(`--email must be a valid e-mail\n${usage}`)
  }
  return input
}

function isCliEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  const input = parseRecoverOwnerArgs(process.argv)
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new OwnerRecoveryError("DATABASE_URL is required")
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase()
  const path = scheme === "file" ? sqliteFilePath(url) : null
  if (scheme === "file" && !path) {
    throw new OwnerRecoveryError("Unsupported local database URL")
  }
  // The native driver reads a name that starts with "file:" as another URI,
  // so a colon in the path could make the apply open a different file than
  // the one the preview copied.
  if (path?.includes(":")) {
    throw new OwnerRecoveryError("Unsupported local database URL")
  }
  if (scheme === "file") {
    try {
      // Use the driver's pure parser before snapshotting or protecting the source.
      expandConfig({ url }, true)
    } catch {
      throw new OwnerRecoveryError("Unsupported local database URL")
    }
  }
  if (
    scheme !== "file" &&
    !["http", "https", "libsql", "ws", "wss"].includes(scheme ?? "")
  ) {
    throw new OwnerRecoveryError("Unsupported database URL scheme")
  }
  if (path) {
    // Neither preview nor a refused recovery should create an empty database.
    try {
      if (!statSync(path).isFile()) throw new Error()
    } catch {
      throw new OwnerRecoveryError("The database file must already exist")
    }
  }
  const snapshot = path ? createReadonlySnapshot(path) : null
  const authToken = process.env.DATABASE_AUTH_TOKEN?.trim()
  let client: ReturnType<typeof createClient> | undefined
  try {
    client = createClient({
      url: snapshot?.url ?? url,
      ...(authToken ? { authToken } : {}),
    })
    let result = await recoverWorkspaceOwner(drizzle(client, { schema }), {
      ...input,
      apply: path ? false : input.apply,
    })
    if (path && input.apply && result.previousRole !== "owner") {
      // Validate local refusals on the private copy before chmod/open on source.
      client.close()
      client = undefined
      ensurePrivateSqliteFile(url)
      client = createClient({ url, ...(authToken ? { authToken } : {}) })
      result = await recoverWorkspaceOwner(drizzle(client, { schema }), {
        apply: true,
        email: input.email,
        workspaceId: result.workspaceId,
      })
    }
    console.log(JSON.stringify(result))
  } finally {
    try {
      client?.close()
    } finally {
      snapshot?.cleanup()
    }
  }
}

if (isCliEntry()) {
  main().catch((error: unknown) => {
    const message =
      error instanceof OwnerRecoveryError
        ? error.message
        : "Owner recovery failed"
    console.error(redactSecrets(message, process.env))
    process.exitCode = 1
  })
}
