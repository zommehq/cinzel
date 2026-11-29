import { expect, test } from "vitest"
import { resolveEdgerRuntime } from "./edger-runtime"

const checkoutRoot = "/projects/cinzel"

test("explicit runtime layout needs no checkout and preserves paths with spaces", () => {
  expect(
    resolveEdgerRuntime(
      {
        EDGER_BIN: "/runtime own/bin/edger",
        EDGER_CORE_WORKER_DIR: "/runtime own/opt/edger/core-workers",
        EDGER_CORE_WORKER_OVERLAY_DIR: "/runtime own/app/core-worker-overlays",
        EDGER_CWD: "/runtime own/app",
      },
      checkoutRoot,
    ),
  ).toEqual({
    edgerRepo: "/projects/edger",
    edgerBin: "/runtime own/bin/edger",
    coreDir: "/runtime own/opt/edger/core-workers",
    overlayDir: "/runtime own/app/core-worker-overlays",
    cwd: "/runtime own/app",
  })
})

test("absent overrides retain the local development checkout fallback", () => {
  const edgerRepo = "/projects/edger"
  expect(resolveEdgerRuntime({}, checkoutRoot)).toEqual({
    edgerRepo,
    edgerBin: `${edgerRepo}/target/debug/edger`,
    coreDir: `${edgerRepo}/workers/core`,
    overlayDir: `${edgerRepo}/.edger/core-worker-overlays`,
    cwd: edgerRepo,
  })
})

test("partial overrides fall back independently to the configured checkout", () => {
  for (const [key, field] of [
    ["EDGER_CORE_WORKER_DIR", "coreDir"],
    ["EDGER_CORE_WORKER_OVERLAY_DIR", "overlayDir"],
    ["EDGER_CWD", "cwd"],
  ] as const) {
    const fallback = resolveEdgerRuntime(
      { EDGER_REPO: " /checkout " },
      checkoutRoot,
    )
    expect(
      resolveEdgerRuntime(
        {
          EDGER_REPO: " /checkout ",
          [key]: " /external layout ",
        },
        checkoutRoot,
      ),
    ).toEqual({ ...fallback, [field]: "/external layout" })
  }
})

test("blank overrides retain checkout defaults", () => {
  expect(
    resolveEdgerRuntime(
      {
        EDGER_REPO: "/checkout",
        EDGER_BIN: " ",
        EDGER_CORE_WORKER_DIR: " ",
        EDGER_CORE_WORKER_OVERLAY_DIR: " ",
        EDGER_CWD: " ",
      },
      checkoutRoot,
    ),
  ).toEqual(resolveEdgerRuntime({ EDGER_REPO: "/checkout" }, checkoutRoot))
})
