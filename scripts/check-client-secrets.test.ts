import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"
import { scanForSecrets } from "./check-client-secrets"

const scriptPath = fileURLToPath(
  new URL("./check-client-secrets.ts", import.meta.url),
)
const secret = "zen-provider-test-secret-value"
const aiKey = "lbvllm-gateway-secret-value-1"

function baseEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return {
    AI_API: "responses",
    AI_API_KEY: "",
    AI_BASE_URL: "https://opencode.ai/zen/v1",
    AI_EMBEDDINGS_DIMENSIONS: "",
    AI_EMBEDDINGS_MODEL: "",
    AI_MODEL: "gpt-6-luna",
    AI_PROVIDER: "",
    APP_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: "test-auth-secret",
    CINZEL_ROOT_TOKEN: "",
    ENV: "test",
    OPENCODE_CINZEL_API_KEY: secret,
    PATH: process.env.PATH,
    ...overrides,
  }
}

function runChecker(dir: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bun", ["--no-env-file", scriptPath, dir], {
    encoding: "utf8",
    env,
  })
}

// Mutation captured: skipping the byte search exposes configured key material.
test("finds a client secret without printing its value", () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-client-secret-"))
  const assetDir = join(dir, "assets")
  const assetPath = join(assetDir, "app.js")
  mkdirSync(assetDir)
  writeFileSync(assetPath, `const token = "${secret}";`)

  try {
    expect(scanForSecrets(dir, ["OPENCODE_CINZEL_API_KEY", secret])).toEqual([
      assetPath,
    ])

    const result = runChecker(dir, baseEnv({}))
    const output = `${result.stdout}${result.stderr}`
    expect(result.status).toBe(1)
    expect(output).toContain(join("assets", "app.js"))
    expect(output).not.toContain(secret)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Mutation captured: dropping the value needle for `AI_API_KEY` lets the
// generic gateway key ride into the client bundle unreported.
test("finds the configured AI_API_KEY value in a client asset and never prints it", () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-client-secret-"))
  const assetDir = join(dir, "assets")
  const assetPath = join(assetDir, "bundle.js")
  mkdirSync(assetDir)
  writeFileSync(assetPath, `const key = "${aiKey}";`)

  try {
    expect(
      scanForSecrets(
        dir,
        ["OPENCODE_CINZEL_API_KEY", aiKey],
        [/(?<![A-Za-z0-9_])AI_API_KEY/],
      ),
    ).toEqual([assetPath])

    const result = runChecker(dir, baseEnv({ AI_API_KEY: aiKey }))
    const output = `${result.stdout}${result.stderr}`
    expect(result.status).toBe(1)
    expect(output).toContain(join("assets", "bundle.js"))
    expect(output).not.toContain(aiKey)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The OpenAI SDK names its own env var `OPENAI_API_KEY`; the standalone
// `AI_API_KEY` scan must not count that name as a hit.
test("does not flag the SDK OPENAI_API_KEY name, and does flag a bare AI_API_KEY", () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-client-secret-"))
  const assetDir = join(dir, "assets")
  mkdirSync(assetDir)
  const sdkAsset = join(assetDir, "sdk.js")
  const nameAsset = join(assetDir, "names.js")
  writeFileSync(sdkAsset, `if (process.env.OPENAI_API_KEY) fetch();`)
  writeFileSync(nameAsset, `const name = "AI_API_KEY";`)

  try {
    // Only the bare-name asset is a hit; the SDK name is not.
    expect(scanForSecrets(dir, [], [/(?<![A-Za-z0-9_])AI_API_KEY/])).toEqual([
      nameAsset,
    ])

    // With no configured values and only the SDK name around, the checker
    // exits clean.
    const cleanDir = mkdtempSync(join(tmpdir(), "cinzel-client-secret-"))
    const cleanAsset = join(cleanDir, "sdk.js")
    writeFileSync(cleanAsset, `if (process.env.OPENAI_API_KEY) fetch();`)
    try {
      const result = runChecker(cleanDir, baseEnv({ AI_API_KEY: "" }))
      expect(`${result.stdout}${result.stderr}`).toBe("")
      expect(result.status).toBe(0)
    } finally {
      rmSync(cleanDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(["AI_GATEWAY_API_KEY", "fixture-vercel-in-client-credential"])(
  "detects the Gateway credential name or value in a client asset",
  (content) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-gateway-client-secret-"))
    try {
      writeFileSync(join(dir, "chat.js"), JSON.stringify(content))
      const result = runChecker(
        dir,
        baseEnv({
          AI_GATEWAY_API_KEY: "fixture-vercel-in-client-credential",
        }),
      )
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("chat.js")
      expect(result.stderr).not.toContain(content)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
