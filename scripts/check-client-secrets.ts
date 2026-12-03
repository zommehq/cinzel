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

/** Names whose configured value is a secret, including the alias. */
export const CONFIGURED_SECRET_NAMES = [
  "OPENCODE_CINZEL_API_KEY",
  "AI_API_KEY",
  "AI_GATEWAY_API_KEY",
  // CIN-139: the vault carries the GitHub App material to the worker. When
  // the operator's environment holds a value (the PKCS#8 key, or bindings
  // naming private repositories), an asset that inlined it is a leak.
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_BINDINGS",
] as const

/** Patterns that flag a client asset even with no configured value. */
export const CLIENT_SECRET_PATTERNS: readonly RegExp[] = [AI_API_KEY_NAME]

function configuredValue(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  const value = env[name]?.trim()
  return value && value.length >= 8 ? value : undefined
}

/**
 * The body of the value's own JS/JSON string literal: what a built bundle
 * carries when a value went through `JSON.stringify` or a quoted literal
 * (a PEM with `\n` escapes, a bindings JSON with `\"` escapes). Raw bytes
 * alone miss that spelling, so a scan must carry it as a second needle.
 */
function serializedValue(value: string): string {
  return JSON.stringify(value).slice(1, -1)
}

/**
 * The needles a scan must carry: the literal configuration name plus, for
 * each secret name above, the exact configured value (never printed) and
 * its JS/JSON string-literal body — a built asset may embed either
 * spelling. A key echoed into a client asset is the leak the OpenAI SDK
 * itself names `OPENAI_API_KEY` for, and the generic `AI_API_KEY` is what
 * the Cinzel stack reads.
 */
export function configuredNeedles(
  env: Record<string, string | undefined>,
): string[] {
  const needles = new Set<string>(["OPENCODE_CINZEL_API_KEY"])
  for (const name of CONFIGURED_SECRET_NAMES) {
    const value = configuredValue(env, name)
    if (value) {
      needles.add(value)
      needles.add(serializedValue(value))
    }
  }
  return [...needles]
}

function main(): void {
  const dir = process.argv[2]
  if (!dir) {
    console.error("usage: bun scripts/check-client-secrets.ts <client-dir>")
    process.exitCode = 2
    return
  }

  const needles = configuredNeedles(process.env)
  const matches = scanForSecrets(dir, needles, CLIENT_SECRET_PATTERNS)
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
