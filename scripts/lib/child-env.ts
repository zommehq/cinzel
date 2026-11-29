import type { RedactEnv } from "./redact"

/**
 * Names sqld and the EdgeR process may inherit. Everything else in the
 * parent (including secrets Bun loaded from `.env`) stays out of `ps eww`.
 */
export const runtimeEnvAllowlist = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "TERM",
  "USER",
  "SHELL",
  "DENO_DIR",
] as const

/** What `bun run build:edger` needs: binaries (`zip`), home, temp, locale. */
export const buildEnvAllowlist = ["PATH", "HOME", "TMPDIR", "LANG"] as const

export function allowlistedEnv(
  source: RedactEnv,
  keys: readonly string[],
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "string") env[key] = value
  }
  return env
}

function isScriptOverride(key: string): boolean {
  return (
    key.startsWith("EDGER_") || key === "PORT" || key === "RUNTIME_WORKER_DIRS"
  )
}

/**
 * Allowlist plus the `EDGER_*`, `PORT` and `RUNTIME_WORKER_DIRS` values
 * this script sets. An override outside that set is dropped.
 */
export function runtimeChildEnv(
  source: RedactEnv,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const env = allowlistedEnv(source, runtimeEnvAllowlist)
  for (const [key, value] of Object.entries(overrides)) {
    if (!isScriptOverride(key)) continue
    env[key] = value
  }
  return env
}

export function buildChildEnv(source: RedactEnv): Record<string, string> {
  return allowlistedEnv(source, buildEnvAllowlist)
}

/** Controlled environment for the local EdgeR listener. */
export function localEdgerChildEnv(
  source: RedactEnv,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  return runtimeChildEnv(source, { ...overrides, EDGER_BIND: "127.0.0.1" })
}
