/**
 * Classifier tests for the route-preload guard (`check-route-preloads.ts`).
 *
 * The classifier must catch a route chunk in the client entry's static
 * import graph even when the manifest only references it by chunk key
 * (resolved through `manifest[key].file`), walk the static graph
 * transitively with deduplication, and allow exactly one aggregate route
 * definitions chunk (the `routeChunkSplitting` output).
 */
import { expect, test } from "vitest"
import { checkRoutePreloads, type Manifest } from "./check-route-preloads"

const entry = (file = "assets/index-entry.js") => ({ file, isEntry: true })
const vendor = { file: "assets/vendor.js" }

test("passes on a clean entry (entry + shared chunks, no route chunks)", () => {
  const manifest: Manifest = {
    "src/main.tsx": { ...entry(), imports: ["node_modules/react/index.js"] },
    "node_modules/react/index.js": vendor,
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.entryFile).toBe("assets/index-entry.js")
    expect(result.closureFiles).toBe(2)
    expect(result.aggregateFile).toBeNull()
  }
})

test("fails when the entry chunk itself carries a route component", () => {
  const manifest: Manifest = {
    "src/main.tsx": entry(),
    "src/routes/_app/issues.index.tsx?tsr-split=component": {
      file: "assets/index-entry.js",
    },
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.offenders.some((o) => o.includes("the entry itself"))).toBe(
      true,
    )
  }
})

test("fails on the review mutation: entry statically imports a route definitions chunk referenced by key", () => {
  // The entry's `imports` list the chunk KEY, not the output file. A
  // classifier that compares the raw key against route files misses it;
  // the file must be resolved through `manifest[key].file`.
  const manifest: Manifest = {
    "src/main.tsx": { ...entry(), imports: ["_issues.index-abc.js"] },
    "_issues.index-abc.js": {
      file: "assets/issues.index-abc.js",
      dynamicImports: ["src/routes/_app/issues.index.tsx?tsr-split=component"],
    },
    "src/routes/_app/issues.index.tsx?tsr-split=component": {
      file: "assets/issues.index-comp.js",
    },
    // A second definitions chunk exists, so `assets/issues.index-abc.js`
    // is not an aggregate.
    "src/routes/_app/projects.index.tsx": { file: "assets/projects.index.js" },
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(
      result.offenders.some((o) => o.includes("assets/issues.index-abc.js")),
    ).toBe(true)
  }
})

test("allows the single aggregate route definitions chunk and states it", () => {
  // The shape of the `routeChunkSplitting` build: every plain
  // `src/routes/**` module is inlined into one `routes` chunk, and each
  // route component stays a dynamic `?tsr-split=component` chunk.
  const componentKeys = [
    "src/routes/_app/index.tsx?tsr-split=component",
    "src/routes/_app/issues.index.tsx?tsr-split=component",
    "src/routes/_app/projects.index.tsx?tsr-split=component",
  ]
  const manifest: Manifest = {
    "src/main.tsx": { ...entry(), imports: ["_vendor.js", "_routes.js"] },
    "_vendor.js": vendor,
    "_routes.js": {
      file: "assets/routes.js",
      dynamicImports: componentKeys,
    },
    ...Object.fromEntries(
      componentKeys.map((key, i) => [
        key,
        { file: `assets/route-comp-${i}.js` },
      ]),
    ),
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.aggregateFile).toBe("assets/routes.js")
    expect(result.closureFiles).toBe(3)
  }
})

test("treats error-component split chunks as lazy route chunks, not definitions", () => {
  // `?tsr-split=errorComponent` modules are route split chunks: they must
  // not be classified as definitions (which would break the single
  // aggregate detection) and must fail if they reach the static graph.
  const manifest: Manifest = {
    "src/main.tsx": { ...entry(), imports: ["_vendor.js", "_routes.js"] },
    "_vendor.js": vendor,
    "_routes.js": {
      file: "assets/routes.js",
      dynamicImports: [
        "src/routes/_app/intakes.index.tsx?tsr-split=component",
        "src/routes/_app/intakes.index.tsx?tsr-split=errorComponent",
      ],
    },
    "src/routes/_app/intakes.index.tsx?tsr-split=component": {
      file: "assets/intakes-comp.js",
    },
    "src/routes/_app/intakes.index.tsx?tsr-split=errorComponent": {
      file: "assets/intakes-error.js",
    },
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(true)
  if (result.ok) expect(result.aggregateFile).toBe("assets/routes.js")

  const polluted: Manifest = {
    ...manifest,
    "src/main.tsx": {
      ...entry(),
      imports: ["_vendor.js", "_routes.js", "_intakes-error.js"],
    },
    "_intakes-error.js": { file: "assets/intakes-error.js" },
  }
  const pollutedResult = checkRoutePreloads(polluted)
  expect(pollutedResult.ok).toBe(false)
  if (!pollutedResult.ok) {
    expect(
      pollutedResult.offenders.some((o) =>
        o.includes("assets/intakes-error.js"),
      ),
    ).toBe(true)
  }
})

test("fails on a transitively imported component chunk (walk with dedup)", () => {
  const manifest: Manifest = {
    "src/main.tsx": { ...entry(), imports: ["_mid.js"] },
    "_mid.js": { file: "assets/mid.js", imports: ["_late.js", "_mid.js"] },
    "_late.js": {
      file: "assets/late.js",
      dynamicImports: ["src/routes/_app/x.tsx?tsr-split=component"],
    },
    "src/routes/_app/x.tsx?tsr-split=component": { file: "assets/late.js" },
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.offenders.some((o) => o.includes("assets/late.js"))).toBe(
      true,
    )
  }
})

test("the aggregate exemption does not cover a definitions chunk that also carries components", () => {
  const manifest: Manifest = {
    "src/main.tsx": { ...entry(), imports: ["_routes.js"] },
    "_routes.js": { file: "assets/routes.js" },
    "src/routes/_app/x.tsx?tsr-split=component": { file: "assets/routes.js" },
  }
  const result = checkRoutePreloads(manifest)
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.offenders.some((o) => o.includes("route component"))).toBe(
      true,
    )
  }
})

test("fails with a clear result when the manifest has no entry", () => {
  const result = checkRoutePreloads({
    "src/main.tsx": { file: "assets/no-entry.js" },
  })
  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.entryFile).toBeNull()
    expect(result.offenders).toEqual([])
  }
})
