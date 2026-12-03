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
// CIN-139 F1: synthetic vault material with realistic structure (a PKCS#8
// PEM with real line breaks, a bindings JSON with quotes). Each case runs
// on its own; neither value may ever be printed by the checker.
const githubKey =
  "-----BEGIN PRIVATE KEY-----\nZm9yZ2VkLXN5bnRoZXRpYy1wa2NzOC1rZXk=\n-----END PRIVATE KEY-----"
const githubBindings =
  '[{"workspaceId":"0f5f6c9e-2c9b-4d4e-9b7a-1f0e2d3c4b5a","installationId":"42","repositories":[{"id":"84","fullName":"zommehq/private-repo-fixture"}]}]'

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

// CIN-139: vault-shaped App material the operator environment carries must be
// flagged in a client asset by its configured value, reported by path only,
// and a control without the configured name stays clean.
test.each([
  ["GITHUB_APP_PRIVATE_KEY", githubKey],
  ["GITHUB_APP_BINDINGS", githubBindings],
])(
  "detects the configured %s value in a client asset and never prints it",
  (name, value) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-github-client-secret-"))
    const assetPath = join(dir, "chunk.js")
    try {
      // Raw embedding: the scan matches the configured bytes, and a PEM
      // value carries real line breaks, not a JSON-escaped spelling.
      writeFileSync(assetPath, `/* ${value} */\n`)
      const result = runChecker(dir, baseEnv({ [name]: value }))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("chunk.js")
      expect(result.stderr).not.toContain(value)
      expect(result.stderr).not.toContain("PRIVATE KEY")
      expect(result.stderr).not.toContain("private-repo-fixture")

      // Control: the same asset without the configured value stays clean —
      // the refusal comes from the configured value, not from the text.
      const control = runChecker(dir, baseEnv({}))
      expect(control.stderr, name).toBe("")
      expect(control.status, name).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

// CIN-139 F1 (mutation captured: a scan carrying only the raw bytes let a
// built asset that embedded the value as a JS/JSON string literal —
// escaped line breaks and quotes — reach the uploaded package). The same
// two values, each on its own asset, in their serialized spelling; the
// refusal names the file and prints neither spelling.
test.each([
  ["GITHUB_APP_PRIVATE_KEY", githubKey],
  ["GITHUB_APP_BINDINGS", githubBindings],
])(
  "detects the serialized %s literal in a client asset and never prints it",
  (name, value) => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-github-serialized-"))
    const assetPath = join(dir, "chunk.js")
    const serialized = JSON.stringify(value)
    try {
      writeFileSync(assetPath, `const material = ${serialized};\n`)
      const result = runChecker(dir, baseEnv({ [name]: value }))
      expect(result.status, name).toBe(1)
      expect(result.stderr).toContain("chunk.js")
      expect(result.stderr, name).not.toContain(value)
      expect(result.stderr, name).not.toContain(serialized)
      expect(result.stderr).not.toContain("private-repo-fixture")

      // Control: the same serialized asset without the configured value
      // stays clean — the refusal follows the configured value, not the
      // shape of the text.
      const control = runChecker(dir, baseEnv({}))
      expect(control.stderr, name).toBe("")
      expect(control.status, name).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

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
