/**
 * Token-level diff of DESIGN.md against a git ref (default `origin/main`).
 *
 *   bun run design:diff                # vs origin/main
 *   bun run design:diff HEAD~1         # vs a ref
 *   bun run design:diff main --json    # machine readable
 *
 * Exit code 0 when nothing changed, 3 when there are token changes (so CI can
 * decide to comment), 1 on failure. Wraps `design.md diff` from
 * @google/design.md so the output follows the spec tooling.
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const args = process.argv.slice(2)
const json = args.includes("--json")
const ref = args.find((a) => !a.startsWith("--")) ?? "origin/main"

const show = spawnSync("git", ["show", `${ref}:DESIGN.md`], {
  encoding: "utf8",
})
if (show.status !== 0) {
  console.error(`Cannot read DESIGN.md at ${ref}: ${show.stderr.trim()}`)
  process.exit(1)
}

const dir = mkdtempSync(join(tmpdir(), "design-diff-"))
const before = join(dir, "DESIGN.before.md")
writeFileSync(before, show.stdout)

const pkg = fileURLToPath(import.meta.resolve("@google/design.md/package.json"))
const cli = join(dirname(pkg), "dist", "index.js")

try {
  // Always ask for JSON: it is the stable contract, and the text renderer is
  // derived from it here so the exit code and the output agree.
  const diff = spawnSync(
    "bun",
    [cli, "diff", before, "DESIGN.md", "--format", "json"],
    { encoding: "utf8" },
  )
  if (diff.status !== 0 || !diff.stdout.trim()) {
    console.error(diff.stderr || `design.md diff exited ${diff.status}`)
    process.exit(1)
  }
  const data = JSON.parse(diff.stdout) as DiffReport
  const changes = collect(data)
  if (json) {
    process.stdout.write(diff.stdout)
  } else if (changes.length === 0) {
    console.log(`DESIGN.md: no token changes against ${ref}.`)
  } else {
    console.log(`DESIGN.md token changes against ${ref}:`)
    for (const line of changes) console.log(`  ${line}`)
  }
  process.exit(changes.length > 0 ? 3 : 0)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

interface Bucket {
  added?: string[]
  removed?: string[]
  modified?: Array<string | { name?: string; path?: string }>
}
interface DiffReport {
  tokens?: Record<string, Bucket>
  prose?: Record<string, unknown>
  [key: string]: unknown
}

function collect(report: DiffReport): string[] {
  const out: string[] = []
  for (const [section, bucket] of Object.entries(report.tokens ?? {})) {
    for (const name of bucket.added ?? []) out.push(`+ ${section}.${name}`)
    for (const name of bucket.removed ?? []) out.push(`- ${section}.${name}`)
    for (const entry of bucket.modified ?? []) {
      const name =
        typeof entry === "string"
          ? entry
          : (entry.name ?? entry.path ?? JSON.stringify(entry))
      out.push(`~ ${section}.${name}`)
    }
  }
  const prose = report.prose
  if (prose && typeof prose === "object") {
    for (const [section, value] of Object.entries(prose)) {
      const changed = Array.isArray(value)
        ? value.length > 0
        : typeof value === "object" && value !== null
          ? Object.values(value as Record<string, unknown>).some((v) =>
              Array.isArray(v) ? v.length > 0 : Boolean(v),
            )
          : Boolean(value)
      if (changed) out.push(`~ prose ${section}`)
    }
  }
  return out
}
