/**
 * Pure scoring helpers for the tolerant global issue search
 * (`searchIssues` / `searchCommandMenu`). Kept out of the command so the
 * tier rules can be exercised without a database: normalization, the
 * key-like query shape, the Damerau-Levenshtein bound and the tier of a
 * row against the query's words.
 */

/** Candidate rows the keyword title scan reads at most, per search call. */
export const ISSUE_SEARCH_SCAN_MAX = 2_000

/**
 * Normalizes search text: strips accents (NFD decomposition drops the
 * combining marks), lowercases and collapses whitespace. "Validação" and
 * "validacao" compare equal; SQL's `lower()` only folds ASCII, so the
 * accent tolerance is applied here, in TypeScript.
 */
export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}

export type ParsedKeyQuery =
  /** Bare number (`194`): the issue number of any team in the workspace. */
  | { number: number; prefix: null }
  /** Team prefix plus number (`dja194`, `dja 194`, `DJA-194`). */
  | { number: number; prefix: string }

/**
 * Case-insensitive: letters (optional), any number of spaces/hyphens (the
 * class repeats, so `dja--  -194` parses), digits.
 */
const KEY_QUERY_PATTERN = /^([a-z]+)?[\s-]*(\d+)$/i

/**
 * The key-like shape of a search string: a bare number, or a team prefix
 * (letters) followed by a number with any number of spaces or hyphens
 * between. Anything else — and a number too large for the column — is not
 * key-like and falls through to the title tiers.
 */
export function parseKeyQuery(query: string): ParsedKeyQuery | null {
  const match = KEY_QUERY_PATTERN.exec(query.trim())
  if (match === null) return null
  const number = Number(match[2])
  if (!Number.isSafeInteger(number)) return null
  if (match[1] === undefined) return { number, prefix: null }
  return { number, prefix: match[1].toUpperCase() }
}

/**
 * OSA Damerau-Levenshtein distance (substitution, insertion, deletion and
 * one adjacent transposition count as a single edit), capped at
 * `maxDistance`: the transposition term reads the cell two diagonals back,
 * so the two previous rows travel with the scan, and with both of them
 * above the cap every following row stays above it (each cell is the
 * minimum of a previous-row value plus a non-negative cost or a current-row
 * value plus one) — the scan stops there. Returns `maxDistance + 1` when
 * the distance exceeds the cap.
 */
export function damerauLevenshtein(
  a: string,
  b: string,
  maxDistance: number,
): number {
  if (a === b) return 0
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1
  const width = b.length + 1
  // Row 0 (empty prefix of `a`): the index into `b`.
  const row0 = Array.from({ length: width }, (_, j) => j)
  const row1 = new Array<number>(width).fill(0)
  row1[0] = 1
  for (let j = 1; j <= b.length; j += 1) {
    const cost = a[0] === b[j - 1] ? 0 : 1
    row1[j] = Math.min(row0[j] + 1, row1[j - 1] + 1, row0[j - 1] + cost)
  }
  if (a.length === 1) return Math.min(row1[b.length], maxDistance + 1)
  let twoBack = row0
  let previous = row1
  let previousMin = Math.min(...row1)
  for (let i = 2; i <= a.length; i += 1) {
    const row = new Array<number>(width).fill(0)
    row[0] = i
    let rowMin = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let value = Math.min(
        previous[j] + 1,
        row[j - 1] + 1,
        previous[j - 1] + cost,
      )
      if (j >= 2 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, twoBack[j - 2] + 1)
      }
      row[j] = value
      if (value < rowMin) rowMin = value
    }
    if (rowMin > maxDistance && previousMin > maxDistance) {
      return maxDistance + 1
    }
    twoBack = previous
    previous = row
    previousMin = rowMin
  }
  return previous[b.length]
}

/**
 * Whether one query word matches one normalized word of a row: a prefix
 * match (the row's word starts with the query's word), or, for words of
 * four letters or more, a Damerau-Levenshtein distance within the bound
 * (1 for 4–7 letters, 2 for 8 or more). Words of three letters or less
 * match by substring or prefix only.
 */
export function fuzzyWordMatches(queryWord: string, rowWord: string): boolean {
  if (rowWord.startsWith(queryWord)) return true
  if (queryWord.length <= 3) return rowWord.includes(queryWord)
  const bound = queryWord.length >= 8 ? 2 : 1
  return damerauLevenshtein(queryWord, rowWord, bound) <= bound
}

/**
 * Splits normalized text into the words of the fuzzy tier: runs of anything
 * that is not a letter or a digit separate words, so punctuation never
 * glues to a word and inflates its edit distance (`"login,"` is `"login"`).
 */
const SEARCH_WORD_SPLIT = /[^\p{L}\p{N}]+/u

/**
 * Whether one query word matches any title word of the fuzzy tier: the
 * whole word fuzzy-matches a candidate (the pre-split behavior), or every
 * letter/digit run of the word fuzzy-matches a candidate — so punctuation
 * never glues to a word. Runs of one character are degenerate (a
 * one-letter substring matches nearly any word), so a word containing one
 * keeps the whole-word match only.
 */
function fuzzyQueryWordMatches(
  word: string,
  candidates: readonly string[],
): boolean {
  for (const candidate of candidates) {
    if (fuzzyWordMatches(word, candidate)) return true
  }
  const tokens = word.split(SEARCH_WORD_SPLIT).filter(Boolean)
  if (tokens.length === 0 || tokens.some((token) => token.length < 2)) {
    return false
  }
  return tokens.every((token) =>
    candidates.some((candidate) => fuzzyWordMatches(token, candidate)),
  )
}

/**
 * The tier of one row against the query's words (already normalized and
 * split on whitespace), over the normalized title: `"A"` when every word
 * appears as a substring of the whole title, in any order; `"B"` when every
 * word fuzzy-matches a single title word — with the title split into
 * letter/digit runs first, so punctuation does not glue to a word; `null`
 * otherwise (a word with no letter or digit in it matches nothing). The
 * key is not scored here: a team-key fragment would fuzzy-match every key
 * of the team, and the key shapes belong to the key-like pass.
 */
export function scoreSearchTier(
  words: readonly string[],
  normalizedTitle: string,
): "A" | "B" | null {
  let allSubstrings = true
  for (const word of words) {
    if (!normalizedTitle.includes(word)) {
      allSubstrings = false
      break
    }
  }
  if (allSubstrings) return "A"
  const candidates = normalizedTitle.split(SEARCH_WORD_SPLIT).filter(Boolean)
  for (const word of words) {
    if (!fuzzyQueryWordMatches(word, candidates)) return null
  }
  return "B"
}
