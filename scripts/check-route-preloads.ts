/**
 * Regression guard for the route-preload fix (2026-10-02, round 2).
 *
 * The client entry chunk (and with it every page's `__root__` preloads) must
 * stay free of route code it does not need:
 *   - no route **component** chunk (`?tsr-split=component`) may be in the
 *     entry's static import graph — a page's own matched chain loads its
 *     component lazily, other routes must not be pulled in by static
 *     imports;
 *   - route **definition** chunks may only appear as the single aggregate
 *     `routes` chunk produced by the `routeChunkSplitting` plugin
 *     (`vite.config.node.ts` / `vite.config.ts`), which the guard reports
 *     explicitly; a build without that aggregate (e.g. a reverted
 *     `manualChunks` configuration) must fail the guard as soon as a route
 *     definitions chunk re-enters the entry's static graph.
 *
 * This script only READS an existing client build. It never writes outside
 * `dist/` (in particular it does not run a build, so the router plugin
 * cannot regenerate `src/routeTree.gen.ts` from here). Two-step usage:
 *
 *   bun run build && bun scripts/check-route-preloads.ts
 *
 * Exit 0 when the entry's static closure is clean, exit 1 with the
 * offending chunks listed otherwise. The classifier (`checkRoutePreloads`)
 * is unit-tested with small fake manifests in `check-route-preloads.test.ts`.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

export type Manifest = Record<
  string,
  {
    file?: string
    imports?: string[]
    dynamicImports?: string[]
    isEntry?: boolean
  }
>

export type GuardOk = {
  ok: true
  entryFile: string
  closureFiles: number
  componentChunks: number
  definitionChunks: number
  aggregateFile: string | null
}

export type GuardFailure = {
  ok: false
  offenders: string[]
  entryFile: string | null
}

const componentQuery = "?tsr-split=component"
const splitQuery = "?tsr-split="
const routeSource = /(^|\/)src\/routes\//

/**
 * Classifies the client entry's static import graph against the route
 * chunks of a Vite manifest.
 *
 * `imports` entries in a manifest are manifest **keys**, not output files:
 * they are resolved through `manifest[key].file` before any classification,
 * and the static graph is walked with deduplication so indirectly imported
 * route chunks are covered too.
 */
export function checkRoutePreloads(manifest: Manifest): GuardOk | GuardFailure {
  const entryKey = Object.keys(manifest).find(
    (key) => manifest[key].isEntry === true,
  )
  const entryFile = entryKey ? manifest[entryKey].file : undefined
  if (!entryKey || !entryFile) {
    return { ok: false, offenders: [], entryFile: null }
  }

  // Route split chunks: manifest modules carrying any code-splitter query
  // (`?tsr-split=component` for the lazy route component, `?tsr-split=errorComponent`
  // for the route error component). They must load on navigation, never in
  // the entry's static graph. Route definition modules: plain `src/routes/**`
  // modules without a split query. Both are identified by manifest key, then
  // resolved to files.
  const componentFiles = new Set<string>()
  const splitFiles = new Set<string>()
  const definitionFiles = new Set<string>()
  for (const [key, entry] of Object.entries(manifest)) {
    if (!entry.file) continue
    if (key.includes(componentQuery)) {
      componentFiles.add(entry.file)
      splitFiles.add(entry.file)
    } else if (key.includes(splitQuery)) {
      splitFiles.add(entry.file)
    } else if (routeSource.test(key)) {
      definitionFiles.add(entry.file)
    }
  }
  // Definition chunks that carry no plain `src/routes/**` key of their own
  // (chunk-named chunks): any chunk that dynamically imports a route split
  // module.
  for (const entry of Object.values(manifest)) {
    if (!entry.file) continue
    for (const dynamicImport of entry.dynamicImports ?? []) {
      if (dynamicImport.includes(splitQuery)) {
        definitionFiles.add(entry.file)
        break
      }
    }
  }
  // The chosen chunking puts every route definition in one aggregate
  // chunk; it is allowed in the static closure (and reported). Any other
  // definitions chunk there is a regression.
  const aggregateFile =
    definitionFiles.size === 1 ? [...definitionFiles][0] : null

  // Static closure from the entry: resolve `imports` keys to files and
  // walk with deduplication.
  const closure = new Set<string>([entryFile])
  const seen = new Set<string>([entryKey])
  const queue: string[] = [entryKey]
  while (queue.length > 0) {
    const key = queue.pop() as string
    for (const importedKey of manifest[key]?.imports ?? []) {
      const imported = manifest[importedKey]
      if (!imported?.file || seen.has(importedKey)) continue
      seen.add(importedKey)
      queue.push(importedKey)
      closure.add(imported.file)
    }
  }

  const offenders: string[] = []
  for (const file of closure) {
    const isEntry = file === entryFile
    if (splitFiles.has(file)) {
      const kind = componentFiles.has(file) ? "route component" : "route split"
      offenders.push(
        `${file} (${kind} chunk in the entry's static graph${isEntry ? " — the entry itself" : ""})`,
      )
    }
    const aggregateAllowed =
      !isEntry && aggregateFile !== null && file === aggregateFile
    if (definitionFiles.has(file) && !aggregateAllowed) {
      offenders.push(
        `${file} (route definitions chunk in the entry's static graph${isEntry ? " — the entry itself" : ""})`,
      )
    }
  }

  if (offenders.length > 0) {
    return { ok: false, offenders, entryFile }
  }
  return {
    ok: true,
    entryFile,
    closureFiles: closure.size,
    componentChunks: componentFiles.size,
    definitionChunks: definitionFiles.size,
    aggregateFile,
  }
}

// CLI (only when executed directly, not when imported by the tests).
if (
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  const manifestPath = join(root, "dist/node/client/.vite/manifest.json")
  let manifest: Manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest
  } catch {
    console.error(`No client build found at ${manifestPath}.`)
    console.error(
      "This guard only reads an existing build and writes nothing. Run:",
    )
    console.error("  bun run build && bun scripts/check-route-preloads.ts")
    process.exit(1)
  }

  const result = checkRoutePreloads(manifest)
  if (!result.ok) {
    console.error(
      "Route preloads regression — the client entry's static graph carries route chunks:",
    )
    for (const offender of result.offenders) {
      console.error(`  - ${offender}`)
    }
    console.error(
      "Every page's __root__ preloads would include these. Keep route components out of the entry's static imports and keep the route definitions in the single aggregate `routes` chunk (routeChunkSplitting).",
    )
    process.exit(1)
  }

  console.log(
    `route preloads clean: entry ${result.entryFile} and its ${result.closureFiles - 1} static imports ` +
      `carry no route component chunks and no per-route definitions chunks ` +
      `(${result.componentChunks} route component chunks and ${result.definitionChunks} route definitions chunk(s) checked).`,
  )
  if (result.aggregateFile) {
    console.log(
      `Allowed: the single aggregate route definitions chunk ${result.aggregateFile} is expected — ` +
        `routeChunkSplitting puts every src/routes/** definition module there, and each route ` +
        `component stays a dynamic ?tsr-split=component chunk loaded on navigation.`,
    )
  }
}
