import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import Icons from "unplugin-icons/vite"
import { defineConfig, loadEnv, type Plugin, type UserConfig } from "vite"
import { iconPluginOptions } from "./icon-plugin-options"

const projectRoot = fileURLToPath(new URL(".", import.meta.url))

// Package export is import-only, so resolve the file. `import.meta.resolve`
// does not load when Bun spawns the Vite CLI.
const tanstackReactStartServer = fileURLToPath(
  new URL(
    "./node_modules/@tanstack/react-start/dist/esm/server.js",
    import.meta.url,
  ),
)
const tanstackReactStartServerEntry = fileURLToPath(
  new URL("./src/tanstack-server-entry.ts", import.meta.url),
)
const envNode = fileURLToPath(
  new URL("./src/server/env.node.ts", import.meta.url),
)
const dbLibsql = fileURLToPath(
  new URL("./src/server/db/client.libsql.ts", import.meta.url),
)

// Client-only chunking. TanStack Start's entry statically imports the route
// tree, so every page used to preload one tiny chunk per route definition
// (about 80 requests). One `routes` group takes every route definition and,
// recursively, the code they need at startup (React, the router, shared
// helpers), so a page loads the entry, `routes` and its own lazy component.
// Route components (`?tsr-split=`) and the dependencies only they use, such as
// the AI client, stay lazy. A catch-all `vendor` group is deliberately absent:
// it pulled lazy-only dependencies into the startup graph.
//
// Vite 8 (Rolldown) reads chunking options from the *output* options of each
// environment; `configEnvironment` scopes this to the `client` build, so the
// `ssr` build is untouched.
function routeChunkSplitting(): Plugin {
  return {
    name: "perf-route-chunks",
    configEnvironment(name) {
      if (name !== "client") return undefined
      return {
        build: {
          rolldownOptions: {
            output: {
              codeSplitting: {
                groups: [
                  {
                    // Every route definition, so the router does not fetch
                    // dozens of tiny chunks before it can hydrate.
                    name: "routes",
                    priority: 20,
                    test: (id: string) =>
                      id.includes("/src/routes/") &&
                      !id.includes("?tsr-split="),
                  },
                  {
                    // Every shared component/lib module used by two or
                    // more lazy route components: one `shared` chunk
                    // instead of one tiny chunk per component (a page used
                    // to load ~15 of them). `routes` wins any overlap by
                    // priority, so startup-only code and the AI client,
                    // which only its routes use, stay out of this chunk.
                    // Measured (2026-10-02, 190 ms / 10 Mbps throttle,
                    // cold browser): 7 JS files per page (was 19/16/7)
                    // and faster hydration on /issues and /projects; the
                    // entry's static closure stays at 2 files and the AI
                    // client never enters it.
                    name: "shared",
                    priority: 10,
                    test: (id: string) =>
                      (id.includes("/src/components/") ||
                        id.includes("/src/lib/")) &&
                      !id.includes("?tsr-split="),
                    minShareCount: 2,
                  },
                ],
              },
            },
          },
        },
      }
    },
  }
}

// Start evaluates the Vite config again for the server build. Keep the
// opaque identity in the build process and its children, not per evaluation.
export function createBuildId(): string {
  const existing = process.env.CINZEL_INTERNAL_BUILD_ID
  if (
    existing &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      existing,
    )
  )
    return existing
  const id = randomUUID()
  process.env.CINZEL_INTERNAL_BUILD_ID = id
  return id
}

export type NodeProviderOptions = {
  buildId?: string
  outDir: string
  /**
   * Replacement for `@libsql/client`. EdgeR points this at the HTTP build
   * because Deno cannot load the native `libsql` addon. Leave it unset for
   * Node: `libsql` stays external so `file:` databases keep working.
   */
  libsqlClient?: string
  /**
   * Production and EdgeR builds inline every dependency (`ssr.noExternal`),
   * so the server bundle is self-contained. `vite dev` leaves dependencies
   * external: the SSR module runner has no `require`/`module`, and React,
   * `@libsql/client`, `libsql` and `partial-json` are CommonJS. Builds
   * convert CommonJS through Rollup.
   */
  bundleDependencies?: boolean
}

/**
 * Copies `.env`, `.env.local`, and the mode files into `process.env`.
 * Variables already set by the shell or by Bun are left as they are.
 * Only `VITE_`-prefixed names are exposed to the client bundle.
 */
export function applyNodeEnvFiles(mode: string): void {
  const loaded = loadEnv(mode, projectRoot, "")
  for (const [key, value] of Object.entries(loaded)) {
    if (process.env[key] === undefined) process.env[key] = value
  }
}

export function createNodeProviderConfig(
  options: NodeProviderOptions,
): UserConfig {
  const alias: Array<{ find: RegExp; replacement: string }> = [
    { find: /^@\/server\/env-provider$/, replacement: envNode },
    { find: /^@\/server\/db-provider$/, replacement: dbLibsql },
    // Callers that still import the D1 module by path resolve to libSQL.
    { find: /^@\/server\/db\/client$/, replacement: dbLibsql },
    { find: /^\.\/db\/client$/, replacement: dbLibsql },
  ]
  if (options.libsqlClient) {
    alias.push({
      find: /^@libsql\/client$/,
      replacement: options.libsqlClient,
    })
  }
  alias.push(
    {
      find: /^@tanstack\/react-start\/server-entry$/,
      replacement: tanstackReactStartServerEntry,
    },
    {
      find: /^@tanstack\/react-start\/server$/,
      replacement: tanstackReactStartServer,
    },
  )

  return {
    define: {
      __CINZEL_BUILD_ID__: JSON.stringify(options.buildId ?? "development"),
    },
    plugins: [
      tailwindcss(),
      tanstackStart(),
      viteReact(),
      Icons(iconPluginOptions),
      routeChunkSplitting(),
    ],
    optimizeDeps: {
      include: ["partial-json"],
    },
    resolve: {
      alias,
      dedupe: ["react", "react-dom"],
      tsconfigPaths: true,
    },
    server: {
      port: 3000,
      strictPort: true,
      ...(process.env.COLLAB_PORT
        ? {
            proxy: {
              "^/collab(?:$|[/?])": {
                target: `http://127.0.0.1:${process.env.COLLAB_PORT}`,
                ws: true,
              },
            },
          }
        : {}),
      watch: {
        ignored: ["**/.data/**", "**/dist/**"],
      },
    },
    ssr:
      options.bundleDependencies === false
        ? {}
        : {
            noExternal: true,
            ...(options.libsqlClient ? {} : { external: ["libsql"] }),
          },
    build: {
      outDir: options.outDir,
      emptyOutDir: true,
    },
  }
}

export default defineConfig(({ command, mode }) => {
  applyNodeEnvFiles(mode)
  return createNodeProviderConfig({
    outDir: "dist/node",
    buildId: command === "build" ? createBuildId() : "development",
    bundleDependencies: command === "build",
  })
})
