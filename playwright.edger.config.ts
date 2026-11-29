import { defineConfig, devices } from "@playwright/test"

/**
 * Smoke against a running EdgeR vhost. Does not start Vite or take the
 * `scripts/e2e.ts` lock. Reuses `bun run edger:dev` when `/sign-in` is
 * already 200; otherwise starts that script (build included).
 * `EDGER_SMOKE_BASE_URL` points it elsewhere, e.g. at a proxy that adds the
 * `/cinzel` prefix like the production Traefik route.
 */
const baseURL =
  process.env.EDGER_SMOKE_BASE_URL?.trim() || "http://cinzel.localhost:19080"

export default defineConfig({
  fullyParallel: false,
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  reporter: "list",
  testDir: "./tests/e2e",
  testMatch: "edger-smoke.e2e.test.ts",
  timeout: 180_000,
  use: {
    baseURL,
    locale: "pt-BR",
    navigationTimeout: 60_000,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "bun run edger:dev",
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    reuseExistingServer: !process.env.CI,
    stdout: "pipe",
    timeout: 600_000,
    url: `${baseURL}/sign-in`,
  },
  workers: 1,
})
