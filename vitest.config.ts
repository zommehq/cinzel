import Icons from "unplugin-icons/vite"
import { defineConfig } from "vitest/config"
import { iconPluginOptions } from "./icon-plugin-options"

// Node suite. A user exclude list replaces the defaults, so both default
// directory exclusions are repeated explicitly.
export default defineConfig({
  define: { __CINZEL_BUILD_ID__: JSON.stringify("test") },
  // `~icons/*` imports (components and `?raw` strings) resolve in tests too,
  // with the same 16px customizer as the app build.
  plugins: [Icons(iconPluginOptions)],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/.git/**"],
    environment: "node",
    // The CI runner runs this suite beside the four e2e shards on shared
    // machines; tests that take under a second locally have passed 5 s
    // there. A hang still fails, at 20 s.
    testTimeout: process.env.CI ? 20_000 : 5_000,
    hookTimeout: process.env.CI ? 30_000 : 10_000,
  },
})
