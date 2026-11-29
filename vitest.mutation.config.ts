/**
 * Vitest config for Stryker runs (`stryker.config.json` points here with
 * `related: false`): the same `define`/`resolve`/plugins and the same test
 * defaults as `vitest.config.ts`, but the selection is fixed to the
 * transaction module's own test file and the pool runs a single worker.
 * Stryker reuses this exact selection for every mutant; it never runs the
 * full suite, so the include is replaced, not merged with it.
 */
import { defineConfig } from "vitest/config"
import { default as appConfig } from "./vitest.config"

export default defineConfig({
  define: appConfig.define,
  plugins: appConfig.plugins,
  resolve: appConfig.resolve,
  test: {
    ...appConfig.test,
    include: ["src/server/db/transaction.test.ts"],
    minWorkers: 1,
    maxWorkers: 1,
  },
})
