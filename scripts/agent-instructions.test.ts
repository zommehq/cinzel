/**
 * The versioned agent instructions are public (CIN-125). Tools that maintain
 * local agent setup write managed blocks into the instruction file they find
 * (`soho setup` and `ai-memory install-instructions` without a local target),
 * and maintainer operations once lived in the same file. This guard keeps
 * both out of the published `AGENTS.md` and its `CLAUDE.md` symlink.
 */
import { lstatSync, readFileSync, readlinkSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"

const ROOT = fileURLToPath(new URL("../", import.meta.url))
const agents = readFileSync(`${ROOT}AGENTS.md`, "utf8")

const MANAGED_BLOCK_MARKERS = [
  "<!-- ai-memory:start",
  "<!-- ai-memory:end",
  "<!-- soho:start",
  "<!-- soho:end",
]

// Traces of the maintainers' private operation: hosts, secret-store paths,
// private tooling folders and the managed sections' headings.
const PRIVATE_MARKERS = [
  /hostinger/i,
  /secret\/cinzel\//,
  /\bopenbao\b/i,
  /djalmajr\.dev/,
  /\.soho\//,
  /^## Long-term memory \(ai-memory\)/m,
  /^## Multi-agent workflow \(soho\)/m,
  /^## Current production/m,
]

test("AGENTS.md carries no managed block from local agent tooling", () => {
  const found = MANAGED_BLOCK_MARKERS.filter((marker) =>
    agents.includes(marker),
  )
  expect(found).toEqual([])
})

test("AGENTS.md carries no trace of the private operation", () => {
  const found = PRIVATE_MARKERS.filter((marker) => marker.test(agents)).map(
    String,
  )
  expect(found).toEqual([])
})

test("CLAUDE.md is a symlink to AGENTS.md", () => {
  const path = `${ROOT}CLAUDE.md`
  expect(lstatSync(path).isSymbolicLink()).toBe(true)
  expect(readlinkSync(path)).toBe("AGENTS.md")
})
