import { join, resolve } from "node:path"

/** Resolve only paths; explicit CI layouts do not need an EdgeR checkout. */
export function resolveEdgerRuntime(
  env: Readonly<Record<string, string | undefined>>,
  checkoutRoot: string,
) {
  const edgerRepo = env.EDGER_REPO?.trim() || resolve(checkoutRoot, "../edger")
  return {
    edgerRepo,
    edgerBin: env.EDGER_BIN?.trim() || join(edgerRepo, "target/debug/edger"),
    coreDir:
      env.EDGER_CORE_WORKER_DIR?.trim() || join(edgerRepo, "workers/core"),
    overlayDir:
      env.EDGER_CORE_WORKER_OVERLAY_DIR?.trim() ||
      join(edgerRepo, ".edger/core-worker-overlays"),
    cwd: env.EDGER_CWD?.trim() || edgerRepo,
  }
}
