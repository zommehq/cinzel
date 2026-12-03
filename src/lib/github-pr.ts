// Canonical GitHub pull-request references (CIN-139). Shared by server and
// future adapters, holding no secret: the ref is the only shape a PR reaches
// the domain in, and the canonical URL is the only form ever persisted or
// sent to a fetch. The original user input never travels further than the
// parser.

import type {
  GithubPrCacheQuality,
  GithubPrProjection,
} from "@/server/commands/github-pr"

/**
 * The stable PR lifecycle states Cinzel mirrors. Anything else the provider
 * reports collapses into `githubPrStateUnknownReason`-free staleness on the
 * read side (the cache simply stays what it was).
 */
export const githubPrStates = ["open", "closed", "merged"] as const
export type GithubPrState = (typeof githubPrStates)[number]

/**
 * The aggregated check-run state of a PR: `none` means the head commit has
 * no check runs at all; `unknown` covers a read that could not aggregate one
 * (a partial or unrecognized response fails closed to `unknown`).
 */
export const githubCiStates = [
  "none",
  "pending",
  "failed",
  "succeeded",
  "neutral",
  "unknown",
] as const
export type GithubCiState = (typeof githubCiStates)[number]

export function isGithubPrState(value: string): value is GithubPrState {
  return (githubPrStates as readonly string[]).includes(value)
}

export function isGithubCiState(value: string): value is GithubCiState {
  return (githubCiStates as readonly string[]).includes(value)
}

/**
 * One pull request, reduced to what Cinzel stores and fetches with. `url` is
 * the canonical form built by `parseGithubPrUrl` — never the string the user
 * pasted — and `owner`/`repo` are its lowercase halves, the same identity a
 * fetch path segment or a grant lookup key uses.
 */
export type GithubPrRef = {
  /** Positive PR number as an integer (no leading zeros, no sign). */
  number: number
  owner: string
  repo: string
  /** `https://github.com/<owner>/<repo>/pull/<number>`, lowercase owner/repo. */
  url: string
}

/** Inputs past this length are refused before `new URL` sees them. */
export const githubPrUrlMax = 2_000
/** GitHub caps owner and repo names at 100 characters. */
export const githubRepoNameMax = 100
/** The canonical URL of an accepted ref never exceeds this length. */
export const githubPrCanonicalUrlMax = 256
/**
 * The largest PR number the domain stores and the adapter fetches: the
 * ceiling of the 12-digit form below, shared so parser, domain bound and
 * adapter can never drift apart on the accepted range.
 */
export const githubPrNumberMax = 999_999_999_999

// GitHub allows dots and underscores in repository names, but not in owners.
const OWNER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/
const REPOSITORY_NAME = /^[a-z0-9._-]{1,100}$/
// A PR route with exactly the four segments and an optional single trailing
// slash. Anything deeper (`/files`, `/commits`, double slashes) is a
// different route. Dot segments are already resolved by `new URL`.
const ROUTE = /^\/([^/]*)\/([^/]*)\/pull\/([^/]*)\/?$/
// 12 digits bound the value to a safe integer with room for GitHub's own
// numbering; leading zeros and signs are ambiguous forms.
const NUMBER = /^[1-9][0-9]{0,11}$/

/**
 * The single `owner/repo` canonicalization shared by the PR-URL parser and
 * the configuration parser (F5): exactly two slash-separated segments, each
 * validated against GitHub's own per-segment rules after lowercasing, with
 * `.` and `..` refused. Case is the only accepted variation, so a grant and
 * a pasted URL naming the same repository in different cases compare equal
 * once both pass through here. Returns `null` for anything else.
 */
export function normalizeGithubRepoFullName(input: string): string | null {
  const parts = input.split("/")
  if (parts.length !== 2) return null
  const owner = parts[0].toLowerCase()
  const repo = parts[1].toLowerCase()
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null
  }
  if (!OWNER_NAME.test(owner) || !REPOSITORY_NAME.test(repo)) return null
  return `${owner}/${repo}`
}

/**
 * Parses a pasted pull-request URL into its canonical reference, or `null`
 * when it is not exactly one. Accepted: `https://github.com/<owner>/<repo>/pull/<n>`
 * (any case, an optional trailing slash, and any query or fragment, all
 * dropped). Rejected: any other scheme or host (including a port or
 * userinfo), any other route shape, names outside GitHub's own character
 * rules, and numbers that are zero, signed, dotted or zero-padded. The
 * returned `url` is rebuilt from the pieces, so query, fragment, case and
 * slash choices in the input cannot reach the database or a fetch.
 */
export function parseGithubPrUrl(input: string): GithubPrRef | null {
  if (input.length === 0 || input.length > githubPrUrlMax) return null
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.protocol !== "https:") return null
  // `hostname` lowercases and punycodes; an international or sub-domain host
  // therefore never equals the literal below.
  if (url.hostname !== "github.com") return null
  if (url.port !== "") return null
  if (url.username !== "" || url.password !== "") return null
  const route = ROUTE.exec(url.pathname)
  if (!route) return null
  // One shared canonicalization for both halves (F5): the route segments
  // cannot contain a slash, so pairing them here keeps the two-part rule.
  const canonicalFullName = normalizeGithubRepoFullName(
    `${route[1]}/${route[2]}`,
  )
  if (canonicalFullName === null) return null
  const [owner, repo] = canonicalFullName.split("/")
  const rawNumber = route[3]
  if (!NUMBER.test(rawNumber)) return null
  const number = Number(rawNumber)
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > githubPrNumberMax
  ) {
    return null
  }
  const canonicalUrl = `https://github.com/${owner}/${repo}/pull/${number}`
  if (canonicalUrl.length > githubPrCanonicalUrlMax) return null
  return { number, owner, repo, url: canonicalUrl }
}

/**
 * The list transport for one PR row (CIN-141 F1): what an issue row in a
 * saved view renders, nothing else. An available link carries exactly the
 * six presentation fields; the opaque occurrence id, the head SHA and the
 * read timestamps stay on the card — the row has no action that needs them,
 * and the hydrating HTML of a team view must not leak them. The
 * unavailable form carries no identity at all, mirroring the card's rule
 * that nothing of the hidden row is revealed.
 */
export type IssueReleaseGithubView =
  | {
      availability: "available"
      canonicalUrl: string
      checkState: GithubCiState | null
      prNumber: number
      prState: GithubPrState | null
      quality: GithubPrCacheQuality
    }
  | { availability: "unavailable" }
  | null

/**
 * The card projection as the list may carry it (the DTO above, by case).
 * Built with explicit properties, never a spread of the card projection:
 * a field added to the card does not reach the list by default.
 */
export function releaseGithubView(
  projection: GithubPrProjection,
): IssueReleaseGithubView {
  if (projection === null) return null
  if (projection.availability === "unavailable") {
    return { availability: "unavailable" }
  }
  return {
    availability: "available",
    canonicalUrl: projection.canonicalUrl,
    checkState: projection.checkState,
    prNumber: projection.prNumber,
    prState: projection.prState,
    quality: projection.quality,
  }
}
