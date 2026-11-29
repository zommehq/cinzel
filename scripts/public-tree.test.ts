/**
 * Public-tree guard (CIN-125). The repository is about to be published as a
 * fresh, history-free public archive. The local-only agent/editor folders,
 * the planning snapshot, the runbooks and the cloud-session setup must not
 * be tracked, and the versioned MCP client must carry only the public
 * documentation servers. In a `git archive` (no git available) the git-based
 * assertions skip with a message; the LICENSE assertion always runs.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../", import.meta.url))

const PUBLIC_SERVERS = ["bun", "cloudflare-docs", "playwright"]
const FORBIDDEN_DIRS = [
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".grok",
  ".pi",
  ".omp",
  "planning",
  "docs/runbooks",
  // A worktree may link node_modules; the link (or the folder) is never versioned.
  "node_modules",
]
const FORBIDDEN_FILES = [".ai-memory.toml", "scripts/cloud-setup.sh"]

function readGitFiles(): string[] | undefined {
  try {
    return execFileSync("git", ["ls-files"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split("\n")
      .filter(Boolean)
  } catch {
    return undefined
  }
}

const gitFiles = readGitFiles()
if (gitFiles === undefined) {
  // A public archive has no git to run the git-based assertions against —
  // say so in the standard output (the reporter swallows console.log).
  process.stdout.write(
    "public-tree: not a git checkout — git-based assertions skipped for this archive\n",
  )
}

test.skipIf(gitFiles === undefined)(
  gitFiles === undefined
    ? "the public tree lists no local-only agent, planning or runbook paths — skipped: not a git checkout (git-based assertion)"
    : "the public tree lists no local-only agent, planning or runbook paths",
  () => {
    const offenders = (gitFiles as string[]).filter(
      (path) =>
        FORBIDDEN_DIRS.some(
          (dir) => path === dir || path.startsWith(`${dir}/`),
        ) || FORBIDDEN_FILES.includes(path),
    )
    expect(offenders).toEqual([])
  },
)

test.skipIf(gitFiles === undefined)(
  gitFiles === undefined
    ? "the versioned .mcp.json carries only the public servers — skipped: not a git checkout (git-based assertion)"
    : "the versioned .mcp.json carries only the public servers",
  () => {
    const configuration = JSON.parse(
      readFileSync(new URL("../.mcp.json", import.meta.url), "utf8"),
    )
    expect(Object.keys(configuration.mcpServers).sort()).toEqual(
      [...PUBLIC_SERVERS].sort(),
    )
  },
)

test("LICENSE starts with the FSL banner", () => {
  const text = readFileSync(new URL("../LICENSE", import.meta.url), "utf8")
  expect(
    text.startsWith(
      "# Functional Source License, Version 1.1, MIT Future License",
    ),
  ).toBe(true)
})
