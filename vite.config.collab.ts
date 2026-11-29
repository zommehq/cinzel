import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const srcRoot = fileURLToPath(new URL("./src", import.meta.url))
const envNode = fileURLToPath(
  new URL("./src/server/env.node.ts", import.meta.url),
)
const dbLibsql = fileURLToPath(
  new URL("./src/server/db/client.libsql.ts", import.meta.url),
)
const startContext = fileURLToPath(
  new URL("./src/server/collab/start-context.ts", import.meta.url),
)

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\/server\/env-provider$/, replacement: envNode },
      { find: /^@\/server\/db-provider$/, replacement: dbLibsql },
      { find: /^@\/server\/db\/client$/, replacement: dbLibsql },
      { find: /^\.\/db\/client$/, replacement: dbLibsql },
      {
        find: /^@tanstack\/react-start\/server$/,
        replacement: startContext,
      },
      { find: /^@\//, replacement: `${srcRoot}/` },
    ],
    tsconfigPaths: true,
  },
  build: {
    emptyOutDir: false,
    outDir: "dist/collab",
    ssr: true,
    lib: {
      entry: fileURLToPath(
        new URL("./src/server/collab/main.ts", import.meta.url),
      ),
      fileName: () => "main.mjs",
      formats: ["es"],
    },
    rollupOptions: {
      external: (id) => {
        if (id.startsWith("node:")) return true
        if (id.startsWith("@/") || id === "@tanstack/react-start/server")
          return false
        return (
          !id.startsWith(".") && !id.startsWith("/") && !id.includes("/src/")
        )
      },
      output: {
        entryFileNames: "main.mjs",
      },
    },
  },
})
