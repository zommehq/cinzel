import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import { createBuildId, createNodeProviderConfig } from "./vite.config.node"

// HTTP/Hrana client: the package root statically imports the native `libsql`
// addon, which Deno on EdgeR cannot load. Remote `http:` / `https:` /
// `libsql:` URLs are the EdgeR database (decision 5).
const libsqlHttp = fileURLToPath(
  new URL("./node_modules/@libsql/client/lib-esm/http.js", import.meta.url),
)

const base = createNodeProviderConfig({
  outDir: "dist/edger",
  buildId: createBuildId(),
  libsqlClient: libsqlHttp,
})

// The `@libsql/isomorphic-*` shims pick their Node variant under Vite's SSR
// resolve conditions (`ws`), which Deno cannot bundle; the web variant uses
// the global WebSocket that Deno provides.
const isomorphicWeb = (pkg: string) =>
  fileURLToPath(
    new URL(`./node_modules/@libsql/${pkg}/web.mjs`, import.meta.url),
  )

export default defineConfig({
  ...base,
  define: {
    ...base.define,
    // The EdgeR bundle is the only target that carries the internal-scheduler
    // capability. `src/server/pending-decisions-cron.ts` reads this marker:
    // wherever it is absent (the node build, `vite dev`, vitest) the
    // `/_internal/pending-decisions/scan` route refuses, because there
    // nothing strips or authenticates the `x-edger-internal` header — on
    // EdgeR the platform itself sets it on cron calls and strips it from
    // every other request. Fail-closed by shape: no marker, no scheduler.
    __CINZEL_EDGER_BUILD__: JSON.stringify(true),
  },
  resolve: {
    ...base.resolve,
    alias: [
      {
        // The Node entry reads the hostname at import time, even with an API key.
        find: /^@vercel\/oidc$/,
        replacement: fileURLToPath(
          new URL(
            "./node_modules/@vercel/oidc/dist/index-browser.js",
            import.meta.url,
          ),
        ),
      },
      {
        find: /^@libsql\/isomorphic-ws$/,
        replacement: isomorphicWeb("isomorphic-ws"),
      },
      ...(Array.isArray(base.resolve?.alias) ? base.resolve.alias : []),
    ],
  },
  build: {
    ...base.build,
    // Deno's module graph reads JSDoc `import('../types/index')` type
    // references in plain JS (fast-uri, via the MCP SDK) as dependencies and
    // EdgeR rejects the bundle because they have no file. Minifying the
    // server chunks drops the comments.
    minify: true,
  },
})
