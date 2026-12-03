/**
 * The pure configuration parser for the CIN-139 GitHub App integration. It
 * reads the three settings only from the record passed to it (the environment
 * reader is a later slice) and never touches network, storage or a clock.
 * Anything absent or malformed parses to `null`: the integration is off, and
 * a consumer that gets `null` must not run a query or a fetch.
 *
 * Identifier rule: an id parses from a positive safe decimal integer at the
 * JSON boundary or from a decimal string without leading zeros whose value
 * stays safe, and always normalizes to the canonical decimal string — that
 * string form is the documented output representation. `workspaceId` is the
 * canonical lowercase uuid issued by `generateId()`. `fullName` is the
 * canonical `owner/repo` pair: exactly one slash, GitHub's name charset, no
 * `.` or `..` segment, no surrounding space.
 *
 * One installation per workspace: a repeated workspace, or one installation
 * reused by two bindings, is an invalid configuration, not shared wiring.
 * There is no wildcard repository and no fallback concession: every allowed
 * repository is listed with its stable id and full name.
 *
 * `fullName` canonicalization is shared with the PR-URL parser through
 * `normalizeGithubRepoFullName`: case is the only accepted variation, so two
 * grants of one workspace that differ only by case are the same duplicate
 * the lowercase set already refuses.
 */

import { normalizeGithubRepoFullName } from "@/lib/github-pr"

/** The three settings, exactly as an env reader would hand them over. */
export interface GithubAppConfigInput {
  GITHUB_APP_ID?: string | null | undefined
  GITHUB_APP_PRIVATE_KEY?: string | null | undefined
  GITHUB_APP_BINDINGS?: string | null | undefined
}

/** One allowed repository: the stable id is the pairing anchor. */
export interface GithubRepoBinding {
  readonly id: string
  readonly fullName: string
}

/** One workspace's wiring: its installation and the repositories it may read. */
export interface GithubWorkspaceBinding {
  readonly workspaceId: string
  readonly installationId: string
  readonly repositories: readonly GithubRepoBinding[]
}

/** The parsed integration; `privateKey` is the trimmed PKCS#8 PEM text. */
export interface GithubAppConfig {
  readonly appId: string
  readonly privateKey: string
  readonly bindings: readonly GithubWorkspaceBinding[]
}

/** The pair the adapter runs on; returned by `findGithubBinding`. */
export interface GithubBindingPair {
  readonly installationId: string
  readonly repositoryId: string
  readonly fullName: string
}

/** Canonical decimal id: no leading zero, safe-integer value. */
const DECIMAL_ID_PATTERN = /^[1-9][0-9]{0,15}$/

/** The uuid shape `generateId()` issues, lowercase. */
const WORKSPACE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The PKCS#8 envelope shape; `app-auth.ts` proves the bytes on import. */
const PKCS8_SHAPE =
  /^-----BEGIN PRIVATE KEY-----[A-Za-z0-9+/\s=-]+-----END PRIVATE KEY-----$/

function normalizeDecimalId(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 1) {
      return undefined
    }
    return String(value)
  }
  if (typeof value === "string" && DECIMAL_ID_PATTERN.test(value)) {
    return Number.isSafeInteger(Number(value)) ? value : undefined
  }
  return undefined
}

function canonicalFullName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  // The per-segment rule lives once, in `@/lib/github-pr` (F5): an input
  // that survives is stored in its lowercase canonical form, so a
  // case-only duplicate collides in the set below like any other.
  return normalizeGithubRepoFullName(value) ?? undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Entry keys must be exactly the declared ones: a typo is invalid config. */
function hasExactKeys(entry: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(entry)
  return (
    actual.length === keys.length &&
    keys.every((key) => entry[key] !== undefined)
  )
}

/**
 * Parses the whole integration, or returns `null` when it is absent or
 * malformed: no network pairing may be guessed from a half configuration.
 * An empty binding list is valid — the integration is on with nothing bound.
 */
export function parseGithubAppConfig(
  input: GithubAppConfigInput,
): GithubAppConfig | null {
  const appId = normalizeDecimalId(input.GITHUB_APP_ID?.trim())
  const rawKey = input.GITHUB_APP_PRIVATE_KEY?.trim()
  const rawBindings = input.GITHUB_APP_BINDINGS?.trim()
  if (
    appId === undefined ||
    rawKey === undefined ||
    rawKey.length === 0 ||
    !PKCS8_SHAPE.test(rawKey) ||
    rawBindings === undefined ||
    rawBindings.length === 0
  ) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBindings)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) {
    return null
  }
  const seenWorkspaces = new Set<string>()
  const seenInstallations = new Set<string>()
  const bindings: GithubWorkspaceBinding[] = []
  for (const entry of parsed) {
    if (
      !isPlainObject(entry) ||
      !hasExactKeys(entry, ["workspaceId", "installationId", "repositories"])
    ) {
      return null
    }
    const workspaceId = entry.workspaceId
    if (
      typeof workspaceId !== "string" ||
      !WORKSPACE_ID_PATTERN.test(workspaceId) ||
      seenWorkspaces.has(workspaceId)
    ) {
      return null
    }
    const installationId = normalizeDecimalId(entry.installationId)
    if (installationId === undefined || seenInstallations.has(installationId)) {
      return null
    }
    if (!Array.isArray(entry.repositories) || entry.repositories.length === 0) {
      return null
    }
    const seenRepoIds = new Set<string>()
    const seenFullNames = new Set<string>()
    const repositories: GithubRepoBinding[] = []
    for (const repo of entry.repositories) {
      if (!isPlainObject(repo) || !hasExactKeys(repo, ["id", "fullName"])) {
        return null
      }
      const id = normalizeDecimalId(repo.id)
      const fullName = canonicalFullName(repo.fullName)
      if (
        id === undefined ||
        fullName === undefined ||
        seenRepoIds.has(id) ||
        seenFullNames.has(fullName)
      ) {
        return null
      }
      seenRepoIds.add(id)
      seenFullNames.add(fullName)
      repositories.push({ id, fullName })
    }
    seenWorkspaces.add(workspaceId)
    seenInstallations.add(installationId)
    bindings.push({ workspaceId, installationId, repositories })
  }
  return { appId, privateKey: rawKey, bindings }
}

/**
 * The explicit pairing for one (workspace, repository) request, or
 * `undefined` when the pair is not bound. Both ids must be in the canonical
 * form the parser emits; anything else is a miss, never a wildcard.
 */
export function findGithubBinding(
  config: GithubAppConfig,
  workspaceId: string,
  repositoryId: string,
): GithubBindingPair | undefined {
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    return undefined
  }
  const repository = normalizeDecimalId(repositoryId)
  if (repository === undefined) {
    return undefined
  }
  for (const binding of config.bindings) {
    if (binding.workspaceId !== workspaceId) {
      continue
    }
    for (const repo of binding.repositories) {
      if (repo.id === repository) {
        return {
          installationId: binding.installationId,
          repositoryId: repository,
          fullName: repo.fullName,
        }
      }
    }
    return undefined
  }
  return undefined
}
