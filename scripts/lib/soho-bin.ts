import { delimiter, join } from "node:path"

/**
 * Where the `soho` binary lives: `SOHO_BIN` (a path or a bare name) wins when
 * set — it is returned as-is, even if it does not exist, the same way the
 * spawn would fail for it, so the failure surfaces in the log. Otherwise the
 * first `soho` on `PATH` is returned; absent when no soho is installed (the
 * caller skips every registry call). Pure: the env value, the `PATH` and the
 * existence check are injected.
 */
export function resolveSohoBin(
  sohoBin: string | undefined,
  pathEnv: string | undefined,
  exists: (candidate: string) => boolean,
): string | undefined {
  const fromEnv = sohoBin?.trim()
  if (fromEnv) return fromEnv
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, "soho")
    if (exists(candidate)) return candidate
  }
  return undefined
}
