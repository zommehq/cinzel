import { expect, test } from "vitest"
import {
  buildChildEnv,
  buildEnvAllowlist,
  localEdgerChildEnv,
  runtimeChildEnv,
  runtimeEnvAllowlist,
} from "./child-env"

const source = {
  PATH: "/usr/bin",
  HOME: "/Users/dev",
  TMPDIR: "/tmp",
  LANG: "pt_BR.UTF-8",
  TERM: "xterm",
  USER: "dev",
  SHELL: "/bin/zsh",
  DENO_DIR: "/Users/dev/.cache/deno",
  DATABASE_URL: "file:.data/cinzel-dev.db",
  DATABASE_AUTH_TOKEN: "token",
  BETTER_AUTH_SECRET: "secret-value-at-least-32-characters",
  CLOUDFLARE_EMAIL_API_TOKEN: "cf_email_token",
  CINZEL_MCP_API_KEY: "mcp",
  OPENCODE_CINZEL_API_KEY: "zen",
  ROOT_API_KEY: "root",
  EDGER_REPO: "/Users/dev/edger",
}

test("runtime child env is the allowlist plus script overrides", () => {
  const env = runtimeChildEnv(source, {
    EDGER_ROOT_KEY_FILE: "/repo/.data/edger-root-key",
    EDGER_API_KEYS_DB: "/repo/.data/edger-api-keys.db",
    PORT: "19080",
    RUNTIME_WORKER_DIRS: "/repo/.data/edger-workers",
    BETTER_AUTH_SECRET: "should-not-pass",
    OPENCODE_CINZEL_API_KEY: "should-not-pass",
  })
  expect(Object.keys(env).sort()).toEqual(
    [
      ...runtimeEnvAllowlist,
      "EDGER_API_KEYS_DB",
      "EDGER_ROOT_KEY_FILE",
      "PORT",
      "RUNTIME_WORKER_DIRS",
    ].sort(),
  )
  expect(env.PATH).toBe("/usr/bin")
  expect(env.EDGER_ROOT_KEY_FILE).toBe("/repo/.data/edger-root-key")
  expect(env.BETTER_AUTH_SECRET).toBeUndefined()
  expect(env.OPENCODE_CINZEL_API_KEY).toBeUndefined()
  expect(env.DATABASE_URL).toBeUndefined()
  expect(env.ROOT_API_KEY).toBeUndefined()
  expect(env.EDGER_REPO).toBeUndefined()
})

test("build child env is only what Vite and Bun need", () => {
  const env = buildChildEnv(source)
  expect(Object.keys(env).sort()).toEqual([...buildEnvAllowlist].sort())
  expect(env.DENO_DIR).toBeUndefined()
  expect(env.BETTER_AUTH_SECRET).toBeUndefined()
  expect(env.OPENCODE_CINZEL_API_KEY).toBeUndefined()
  expect(env.PATH).toBe("/usr/bin")
})

test("local EdgeR child receives a loopback bind regardless of ambient or override bind", () => {
  for (const bind of [undefined, "0.0.0.0", "::"]) {
    const env = localEdgerChildEnv(
      { ...source, EDGER_BIND: bind },
      { EDGER_BIND: "0.0.0.0", PORT: "19080" },
    )
    expect(env.EDGER_BIND).toBe("127.0.0.1")
    expect(env.PORT).toBe("19080")
    expect(env.BETTER_AUTH_SECRET).toBeUndefined()
  }
})
