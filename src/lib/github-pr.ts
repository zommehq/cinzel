// Canonical GitHub pull-request references (CIN-139). Shared by server and
// future adapters, holding no secret: the ref is the only shape a PR reaches
// the domain in, and the canonical URL is the only form ever persisted or
// sent to a fetch. The original user input never travels further than the
// parser.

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

// Owner/repo segment: alphanumerics and internal hyphens, up to 100 chars.
// Anything else (dots, underscores, percent escapes, unicode) is rejected
// rather than normalized: a name GitHub would resolve differently than the
// persisted path is an ambiguous shape.
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/
// A PR route with exactly the four segments and an optional single trailing
// slash. Anything deeper (`/files`, `/commits`, double slashes) is a
// different route. Dot segments are already resolved by `new URL`.
const ROUTE = /^\/([^/]*)\/([^/]*)\/pull\/([^/]*)\/?$/
// 12 digits bound the value to a safe integer with room for GitHub's own
// numbering; leading zeros and signs are ambiguous forms.
const NUMBER = /^[1-9][0-9]{0,11}$/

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
  const owner = route[1].toLowerCase()
  const repo = route[2].toLowerCase()
  const rawNumber = route[3]
  if (!NAME.test(owner) || !NAME.test(repo)) return null
  if (!NUMBER.test(rawNumber)) return null
  const number = Number(rawNumber)
  if (!Number.isSafeInteger(number) || number < 1) return null
  const canonicalUrl = `https://github.com/${owner}/${repo}/pull/${number}`
  if (canonicalUrl.length > githubPrCanonicalUrlMax) return null
  return { number, owner, repo, url: canonicalUrl }
}
