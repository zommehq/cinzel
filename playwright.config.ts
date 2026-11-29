import { defineConfig, devices } from "@playwright/test"
import { planE2e } from "./scripts/lib/e2e-port"

// Same port source as scripts/e2e.ts; default 3000 keeps CI unchanged.
const e2e = planE2e(process.env.E2E_PORT)

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  // Specs share one dev server and one database, so cross-file writes stay sequential.
  // `scripts/e2e.ts` migrates and starts that server; this reuses it when it is up.
  workers: 1,
  // GitHub-hosted runners are about twice as slow as a dev machine; the
  // two-user inbox flow took 30.6 s there against the 30 s default.
  timeout: process.env.CI ? 60_000 : 30_000,
  // One retry on CI turns a runner hiccup into a reported flaky test instead
  // of a red PR; a test that fails twice still fails the job.
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  use: {
    baseURL: e2e.baseUrl,
    // Locale resolution defaults to the browser, so the suite pins one and a
    // dedicated spec overrides it to assert the `Accept-Language` path.
    locale: "pt-BR",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    // scripts/e2e.ts starts the dev server (migrated e2e database, auth
    // secret) before Playwright runs, also on CI, so Playwright must reuse it.
    // This fallback only runs without the wrapper; it follows E2E_PORT so it
    // never starts a server on the default port by mistake.
    command: e2e.custom
      ? `bun run dev --port ${e2e.port} --strictPort`
      : "bun run dev",
    reuseExistingServer: true,
    timeout: 120_000,
    url: e2e.signInUrl,
  },
})
