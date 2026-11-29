/** Synchronous parser calls run in a reaped Bun child with a 20 s watchdog. */
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { runtimeChildEnv } from "../../scripts/lib/child-env"

type Group = "links" | "termination" | "window"
const EXPECTED = {
  links: { literals: 10, numRuns: 100, seed: 20261108 },
  termination: { literals: 8, numRuns: 100, seed: 20261106 },
  window: { literals: 14, numRuns: 40, seed: 20261107 },
}
const HELPER = fileURLToPath(
  new URL("../../scripts/lib/markdown-property-check.ts", import.meta.url),
)
interface Marker {
  marker?: string
  group?: string
  [key: string]: unknown
}
interface Child {
  exit: number | null
  lines: Marker[]
  signal: string | null
  stdout: string
  stderr: string
  error?: { code?: string; message: string }
}
function markersOf(stdout: string): Marker[] {
  const lines: Marker[] = []
  for (const line of stdout.split("\n")) {
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed !== null && typeof parsed === "object")
        lines.push(parsed as Marker)
    } catch {
      // Non-JSON diagnostics remain available in the full capture.
    }
  }
  return lines
}
function overrides(seed?: string, path?: string): string[] {
  if (
    seed !== undefined &&
    (!/^-?\d+$/.test(seed) ||
      !Number.isSafeInteger(Number(seed)) ||
      Number(seed) < -2147483648 ||
      Number(seed) > 2147483647)
  )
    throw new Error("CINZEL_PROPERTY_SEED must be int32")
  if (
    path !== undefined &&
    (seed === undefined || !/^\d+(?::\d+)*$/.test(path))
  )
    throw new Error(
      "CINZEL_PROPERTY_PATH requires seed and nonnegative colon-separated integers",
    )
  return [
    ...(seed === undefined ? [] : ["--seed", seed]),
    ...(path === undefined ? [] : ["--path", path]),
  ]
}
function classify(child: Child): string {
  if (
    child.lines.some(
      (line) => line.marker === "result" && line.result === "FAIL",
    )
  )
    return "property failure"
  let open = false
  for (const line of child.lines) {
    if (line.marker === "parse-start") open = true
    else if (line.marker === "parse-end") open = false
  }
  if (child.error?.code === "ETIMEDOUT")
    return open
      ? "parser deadline"
      : "harness/setup deadline (not a functional kill)"
  return "process/buffer failure"
}
function runGroup(group: Group): void {
  const seed = process.env.CINZEL_PROPERTY_SEED
  const path = process.env.CINZEL_PROPERTY_PATH
  const args = overrides(seed, path)
  const result = spawnSync("bun", ["--no-env-file", HELPER, group, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...runtimeChildEnv(process.env, {}), ENV: "local" },
    killSignal: "SIGKILL",
    maxBuffer: 4_194_304,
    timeout: 20_000,
  })
  const child: Child = {
    exit: result.status,
    lines: markersOf(result.stdout ?? ""),
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error && {
      code: (result.error as NodeJS.ErrnoException).code,
      message: result.error.message,
    },
  }
  const conclusion = [...child.lines]
    .reverse()
    .find((line) => line.marker === "result" && line.group === group)
  const expected = EXPECTED[group]
  try {
    expect(child.error).toBeUndefined()
    expect(child.signal).toBeNull()
    expect(child.exit).toBe(0)
    expect(conclusion?.result).toBe("PASS")
    expect(conclusion?.seed).toBe(
      seed === undefined ? expected.seed : Number(seed),
    )
    expect(conclusion?.numRuns).toBe(expected.numRuns)
    expect(conclusion?.literalChecks).toBe(expected.literals)
    if (path === undefined)
      expect(conclusion?.generatedChecks).toBe(expected.numRuns)
    else expect(conclusion?.generatedChecks).toBeGreaterThan(0)
  } catch (error) {
    const directory = "test-results/markdown-properties"
    mkdirSync(directory, { recursive: true })
    writeFileSync(`${directory}/${group}.json`, JSON.stringify(child, null, 2))
    const observedSeed = conclusion?.seed ?? seed ?? expected.seed
    const observedPath =
      Number(conclusion?.literalChecks ?? 0) > 0
        ? undefined
        : (conclusion?.path ?? path)
    const replay = `CINZEL_PROPERTY_SEED=${observedSeed}${observedPath === undefined ? "" : ` CINZEL_PROPERTY_PATH=${observedPath}`} bun --no-env-file run test:property --maxWorkers=1 -t '${group}:'`
    expect.fail(
      `${group}: ${classify(child)} (exit=${child.exit} signal=${child.signal} error=${child.error?.code}); replay: ${replay}\n${String(error).slice(0, 500)}\n${String(conclusion?.report ?? child.stderr).slice(0, 700)}\nfull capture: ${directory}/${group}.json`,
    )
  }
  console.info(
    `${group}: seed=${conclusion?.seed} path=${conclusion?.path ?? "default"} generatedChecks=${conclusion?.generatedChecks} literalChecks=${conclusion?.literalChecks}`,
  )
}

describe("markdown parser properties (external watchdog, one Bun child per group)", () => {
  test("watchdog classification requires ETIMEDOUT and a currently open call", () => {
    const base: Child = {
      exit: null,
      signal: "SIGKILL",
      stdout: "",
      stderr: "",
      lines: [{ marker: "parse-start" }],
    }
    expect(
      classify({ ...base, error: { code: "ETIMEDOUT", message: "timeout" } }),
    ).toBe("parser deadline")
    expect(
      classify({
        ...base,
        lines: [...base.lines, { marker: "parse-end" }],
        error: { code: "ETIMEDOUT", message: "timeout" },
      }),
    ).toContain("harness/setup deadline")
    expect(classify(base)).toBe("process/buffer failure")
    for (const code of ["ENOBUFS", "ENOENT"])
      expect(classify({ ...base, error: { code, message: code } })).toBe(
        "process/buffer failure",
      )
    expect(
      classify({ ...base, lines: [{ marker: "result", result: "FAIL" }] }),
    ).toBe("property failure")
  })
  test("replay overrides reject invalid seeds and paths", () => {
    expect(overrides("-2147483648", "0:1")).toEqual([
      "--seed",
      "-2147483648",
      "--path",
      "0:1",
    ])
    for (const seed of ["", "1.5", "2147483648", "-2147483649", "no"])
      expect(() => overrides(seed)).toThrow()
    for (const path of ["", "-1", "1:", "1::2", "a"])
      expect(() => overrides("1", path)).toThrow()
    expect(() => overrides(undefined, "0")).toThrow()
  })
  test(
    "termination: hostile tokens never loop and keep the block contract",
    () => runGroup("termination"),
    30_000,
  )
  test(
    "window: the read window obeys the independent oracle past the cap",
    () => runGroup("window"),
    30_000,
  )
  test(
    "links: link acceptance matches the independent oracle",
    () => runGroup("links"),
    30_000,
  )
})
