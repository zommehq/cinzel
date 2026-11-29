import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export function scanForSecrets(
  dir: string,
  needles: readonly string[],
  patterns: readonly RegExp[] = [],
): string[] {
  const matches = new Set<string>()
  const encodedNeedles = needles
    .filter((needle) => needle.length > 0)
    .map((needle) => Buffer.from(needle))

  function visit(path: string): void {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const entryPath = resolve(path, entry.name)
      if (entry.isDirectory()) {
        visit(entryPath)
        continue
      }
      if (!entry.isFile()) continue

      const contents = readFileSync(entryPath)
      const found =
        encodedNeedles.some((needle) => contents.includes(needle)) ||
        patterns.some((pattern) => pattern.test(contents.toString("utf8")))
      if (found) {
        matches.add(entryPath)
      }
    }
  }

  visit(resolve(dir))
  return [...matches].sort()
}

/**
 * The exact env-var name, as a standalone identifier: a leading
 * identifier character (letter, digit, `_`) disqualifies the hit, so the
 * SDK's own `OPENAI_API_KEY` never counts as the Cinzel variable.
 */
const AI_API_KEY_NAME = /(?<![A-Za-z0-9_])AI_(?:GATEWAY_)?API_KEY/

function configuredValue(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value && value.length >= 8 ? value : undefined
}

function main(): void {
  const dir = process.argv[2]
  if (!dir) {
    console.error("usage: bun scripts/check-client-secrets.ts <client-dir>")
    process.exitCode = 2
    return
  }

  // The exact configured value of each gateway key is scanned (never
  // printed): a key echoed into a client asset is the leak the OpenAI SDK
  // itself names `OPENAI_API_KEY` for, and the generic `AI_API_KEY` is
  // what the Cinzel stack reads.
  const needles = ["OPENCODE_CINZEL_API_KEY"]
  for (const name of [
    "OPENCODE_CINZEL_API_KEY",
    "AI_API_KEY",
    "AI_GATEWAY_API_KEY",
  ]) {
    const value = configuredValue(name)
    if (value) needles.push(value)
  }

  const matches = scanForSecrets(dir, needles, [AI_API_KEY_NAME])
  if (matches.length === 0) return

  for (const path of matches) {
    console.error(
      `Client bundle contains a configured secret: ${relative(process.cwd(), path)}`,
    )
  }
  process.exitCode = 1
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main()
}
