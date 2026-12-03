/**
 * EdgeR artifact: Vite SSR build (no Cloudflare plugin) plus the versioned
 * manifest, zipped under the 64 MiB install cap.
 *
 *   bun run build:edger
 */
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CLIENT_SECRET_PATTERNS,
  configuredNeedles,
  scanForSecrets,
} from "./check-client-secrets"
import { buildChildEnv } from "./lib/child-env"

const root = fileURLToPath(new URL("..", import.meta.url))
const edgerDir = join(root, "dist/edger")
const zipPath = join(root, "dist/cinzel-edger.zip")
const zipCap = 64 * 1024 * 1024

// Internal output option, passed by `edger:install` to its build child: the
// build then delivers the output directory only and never writes the ZIP.
// The installer inspects the assets in its own process, on the values its
// loader resolved, and zips the install package only after that scan, so a
// rejected asset leaves no ZIP behind. A direct `bun run build:edger` (and
// `edger:dev`) takes no argument and keeps producing the ZIP. Any other
// argument is refused so a mistyped flag cannot silently restore the old
// zip-in-the-child behavior.
const buildArgs = process.argv.slice(2)
for (const arg of buildArgs) {
  if (arg !== "--directory-only") {
    throw new Error(`unknown build-edger argument: ${arg}`)
  }
}
const directoryOnly = buildArgs.includes("--directory-only")

function ensureServerEntry() {
  const serverDir = join(edgerDir, "server")
  const target = join(serverDir, "server.js")
  if (existsSync(target)) return
  const entries = readdirSync(serverDir).filter((name) => name.endsWith(".js"))
  if (entries.length !== 1) {
    throw new Error(
      `Expected dist/edger/server/server.js. Found: ${entries.join(", ") || "(none)"}`,
    )
  }
  const entry = entries[0]
  if (!entry) throw new Error("EdgeR server entry missing")
  renameSync(join(serverDir, entry), target)
}

rmSync(edgerDir, { recursive: true, force: true })
rmSync(zipPath, { force: true })
mkdirSync(join(root, "dist"), { recursive: true })

// The build chain must not carry dotenv or the caller's environment forward:
// Bun reloads `.env` from the working directory for every script it runs, so
// each child enters with `--no-env-file` and the allowlisted env (the same
// filter the installer applies to this process).
const childEnv = buildChildEnv(process.env) as NodeJS.ProcessEnv
const viteBin = join(root, "node_modules/vite/bin/vite.js")
const built = spawnSync(
  process.execPath,
  ["--no-env-file", viteBin, "build", "--config", "vite.config.edger.ts"],
  { cwd: root, stdio: "inherit", env: childEnv },
)
if (built.status !== 0) {
  throw new Error("vite build failed")
}

ensureServerEntry()
const serverJs = join(edgerDir, "server/server.js")
const serverSource = readFileSync(serverJs, "utf8")
// Every server chunk, not only the entry: with `ssr.noExternal` a driver
// is inlined, and the D1 driver's own source never spells its specifier.
const forbidden = ["cloudflare:workers", "drizzle-orm/d1", "DrizzleD1Database"]
for (const file of listJsFiles(join(edgerDir, "server"))) {
  const source = readFileSync(file, "utf8")
  for (const marker of forbidden) {
    if (source.includes(marker)) {
      throw new Error(`${relative(root, file)} contains ${marker}`)
    }
  }
}
if (
  !serverSource.includes("as default") &&
  !serverSource.includes("export default")
) {
  throw new Error("dist/edger/server/server.js does not default-export fetch")
}
if (!existsSync(join(edgerDir, "client"))) {
  throw new Error("dist/edger/client is missing")
}

// The secret scan runs here, in the build process, on the environment this
// process already resolved: under `bun run build:edger` Bun's own dotenv
// loader has applied the repository `.env` (quotes, comments and expansion
// included) and an exported value wins over the file, so the scan needs no
// dotenv re-parse of its own. Under `edger:install` this child runs on the
// allowlisted environment and carries no configured values at all, and it
// was told to deliver the directory only: the installer process re-runs
// the same scan there, on the values its loader resolved, before it zips
// the install package or sends it, so the first ZIP on disk is the one the
// scan already cleared. Either way every child below stays on the
// allowlisted environment and cannot leak values onward. Matches are
// reported by file only; a rejected build never reaches the zip.
const leaked = scanForSecrets(
  join(edgerDir, "client"),
  configuredNeedles(process.env),
  CLIENT_SECRET_PATTERNS,
)
if (leaked.length > 0) {
  for (const path of leaked) {
    console.error(
      `Client bundle contains a configured secret: ${relative(root, path)}`,
    )
  }
  throw new Error("client secret scan failed")
}

cpSync(join(root, "edger/manifest.yaml"), join(edgerDir, "manifest.yaml"))
// Own config root so Deno does not walk up to a repo tsconfig.json
// (`types: ["vite/client"]`) wherever the zip is extracted. No secrets.
writeFileSync(
  join(edgerDir, "deno.json"),
  `${JSON.stringify({ compilerOptions: { strict: true } }, null, 2)}\n`,
)

if (directoryOnly) {
  console.log("dist/edger ready (directory only, no zip)")
} else {
  const zip = spawnSync("zip", ["-r", "-X", zipPath, ".", "-x", "*.DS_Store"], {
    cwd: edgerDir,
    stdio: "inherit",
    env: childEnv,
  })
  if (zip.status !== 0) {
    throw new Error("zip failed")
  }

  const size = statSync(zipPath).size
  if (size >= zipCap) {
    throw new Error(`dist/cinzel-edger.zip is ${size} bytes; cap is ${zipCap}`)
  }
  console.log(`dist/cinzel-edger.zip ${size} bytes`)
}

function listJsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(path))
    else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      out.push(path)
    }
  }
  return out
}
