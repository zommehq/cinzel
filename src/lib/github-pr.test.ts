import { describe, expect, test } from "vitest"
import {
  githubCiStates,
  githubPrNumberMax,
  githubPrStates,
  githubPrUrlMax,
  isGithubCiState,
  isGithubPrState,
  normalizeGithubRepoFullName,
  parseGithubPrUrl,
} from "./github-pr"

function ref(number: number, owner: string, repo: string) {
  return {
    number,
    owner,
    repo,
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
  }
}

describe("parseGithubPrUrl", () => {
  test.each([
    // The canonical shape comes back whole.
    ["https://github.com/zomme/cinzel/pull/42", ref(42, "zomme", "cinzel")],
    // Case and a trailing slash are normalized away.
    ["https://GitHub.COM/Zomme/Cinzel/pull/42/", ref(42, "zomme", "cinzel")],
    // Query and fragment are stripped before the persisted form is built.
    [
      "https://github.com/zomme/cinzel/pull/42?title=x&expand=files#discussion_r1",
      ref(42, "zomme", "cinzel"),
    ],
    // Single-character names and the number bounds accepted.
    ["https://github.com/a/b/pull/1", ref(1, "a", "b")],
    [
      `https://github.com/a/b/pull/${"9".repeat(12)}`,
      ref(Number("9".repeat(12)), "a", "b"),
    ],
    // Internal hyphens are part of GitHub's own name rule.
    ["https://github.com/my-org/my-repo/pull/7", ref(7, "my-org", "my-repo")],
    [
      "https://github.com/my-org/Schema.Tools_v2/pull/9",
      ref(9, "my-org", "schema.tools_v2"),
    ],
    ["https://github.com/a/.github/pull/1", ref(1, "a", ".github")],
    // Dot segments resolve before the route match; the result is unambiguous.
    ["https://github.com/x/y/../z/pull/3", ref(3, "x", "z")],
  ])("accepts %s", (input, expected) => {
    expect(parseGithubPrUrl(input)).toEqual(expected)
  })

  test.each([
    // Any scheme but https.
    "http://github.com/a/b/pull/1",
    "ftp://github.com/a/b/pull/1",
    "github.com/a/b/pull/1",
    "//github.com/a/b/pull/1",
    // Alternate or look-alike hosts, including suffix tricks.
    "https://github.com.evil.com/a/b/pull/1",
    "https://evil.com/github.com/a/b/pull/1",
    "https://gist.github.com/a/b/pull/1",
    "https://www.github.com/a/b/pull/1",
    "https://github.com:8443/a/b/pull/1",
    "https://github.com.:a/b/pull/1",
    // Userinfo (any token may ride in it).
    "https://user@github.com/a/b/pull/1",
    "https://user:token@github.com/a/b/pull/1",
    // Other routes and route shapes.
    "https://github.com/a/b/pulls/1",
    "https://github.com/a/b/pull",
    "https://github.com/a/b/pull/",
    "https://github.com/a/b/pull/1/files",
    "https://github.com/a/b/pull/1/commits",
    "https://github.com/a/b/pull/1//",
    "https://github.com/a/b/commit/1",
    "https://github.com/a/pull/1",
    "https://github.com/a/b/c/pull/1",
    "https://github.com//b/pull/1",
    "https://github.com/a//pull/1",
    // Owner names have stricter rules than repository names.
    "https://github.com/a.b/c/pull/1",
    "https://github.com/a_b/c/pull/1",
    "https://github.com/a%2Fb/c/pull/1",
    "https://github.com/ação/c/pull/1",
    "https://github.com/-a/b/pull/1",
    "https://github.com/a-/b/pull/1",
    `https://github.com/${"a".repeat(101)}/b/pull/1`,
    // Repository names cannot escape their URL segment.
    "https://github.com/a/%2Fb/pull/1",
    "https://github.com/a/../pull/1",
    `https://github.com/a/${"r".repeat(101)}/pull/1`,
    // Numbers: zero, sign, padding, fractions, overflow, garbage.
    "https://github.com/a/b/pull/0",
    "https://github.com/a/b/pull/-1",
    "https://github.com/a/b/pull/+1",
    "https://github.com/a/b/pull/01",
    "https://github.com/a/b/pull/1.5",
    "https://github.com/a/b/pull/1e3",
    "https://github.com/a/b/pull/1234567890123",
    "https://github.com/a/b/pull/x",
    "https://github.com/a/b/pull/%201",
    // Degenerate inputs.
    "",
    " ",
    "https://",
    `https://github.com/a/b/pull/1?x=${"y".repeat(githubPrUrlMax)}`,
  ])("rejects %p", (input) => {
    expect(parseGithubPrUrl(input)).toBeNull()
  })

  test("the canonical url, not the input, is what the ref carries", () => {
    const parsed = parseGithubPrUrl(
      "https://GitHub.COM:443/Zomme/Cinzel/pull/42/?before=1#top",
    )
    expect(parsed).toEqual(ref(42, "zomme", "cinzel"))
  })
})

describe("state enums", () => {
  test("the closed lists answer membership", () => {
    expect(githubPrStates).toEqual(["open", "closed", "merged"])
    expect(githubCiStates).toEqual([
      "none",
      "pending",
      "failed",
      "succeeded",
      "neutral",
      "unknown",
    ])
    expect(isGithubPrState("merged")).toBe(true)
    expect(isGithubPrState("reopened")).toBe(false)
    expect(isGithubCiState("neutral")).toBe(true)
    expect(isGithubCiState("action_required")).toBe(false)
  })
})

describe("normalizeGithubRepoFullName", () => {
  test.each([
    ["Zomme/Cinzel", "zomme/cinzel"],
    ["my-org/Schema.Tools_v2", "my-org/schema.tools_v2"],
    ["a/.github", "a/.github"],
    ["ACME/WIDGET.REPO_2", "acme/widget.repo_2"],
  ])("canonicalizes %s", (input, expected) => {
    expect(normalizeGithubRepoFullName(input)).toBe(expected)
  })

  test.each([
    "",
    "acme",
    "a/b/c",
    "a//b",
    "a/b c",
    "./b",
    "../b",
    "a/.",
    "a/..",
    "a.b/b",
    "a_b/b",
    "-a/b",
    "a-/b",
    `a/${"r".repeat(101)}`,
    `${"o".repeat(101)}/b`,
    "ação/b",
    "a/%2E",
  ])("refuses %p", (input) => {
    expect(normalizeGithubRepoFullName(input)).toBeNull()
  })

  test("the shared number bound matches the accepted twelve digits", () => {
    expect(githubPrNumberMax).toBe(999_999_999_999)
    expect(
      parseGithubPrUrl(`https://github.com/a/b/pull/${githubPrNumberMax}`),
    ).toEqual(ref(githubPrNumberMax, "a", "b"))
    expect(
      parseGithubPrUrl(`https://github.com/a/b/pull/${githubPrNumberMax + 1}`),
    ).toBeNull()
  })
})
