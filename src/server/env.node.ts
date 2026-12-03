import { rootTokenConfigured } from "./auth/root-token"
import { LIVE_ROOM_RPC_MIN_SECRET_BYTES } from "./collab/live-room-rpc"
import type { AppEnv } from "./env"

const requiredNames = ["APP_URL", "BETTER_AUTH_SECRET", "DATABASE_URL"] as const

let rootTokenWarningLogged = false

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

function isTestRuntime(): boolean {
  return readEnv("NODE_ENV") === "test" || readEnv("VITEST") === "true"
}

export function warnIfRootTokenDisabled(): void {
  if (rootTokenWarningLogged || isTestRuntime()) return
  if ((readEnv("ENV") ?? "production") === "local") return
  if (rootTokenConfigured(readEnv("CINZEL_ROOT_TOKEN"))) return

  rootTokenWarningLogged = true
  console.warn(
    "break-glass HTTP is disabled (CINZEL_ROOT_TOKEN is unset or too short)",
  )
}

/**
 * Fail closed on a typo: an unknown policy names the variable instead of
 * silently opening (or closing) sign-ups. Unset stays undefined and the auth
 * layer defaults it (`open` locally, `invite` elsewhere).
 */
function readSignupPolicy(): string | undefined {
  const value = readEnv("AUTH_SIGNUP")
  if (!value) return undefined
  if (value !== "open" && value !== "invite") {
    throw new Error('AUTH_SIGNUP must be "open" or "invite"')
  }
  return value
}

/**
 * The live-room RPC bridge secret (CIN-89). Absent stays undefined and the
 * hub endpoint stays off. Anything below the MAC path's own minimum
 * (`LIVE_ROOM_RPC_MIN_SECRET_BYTES`, measured on the encoded bytes the crypto
 * path uses) fails startup naming the variable only — a startup failure never
 * echoes a secret's value.
 */
function readLiveRpcSecret(): string | undefined {
  const value = readEnv("COLLAB_LIVE_RPC_SECRET")
  if (!value) return undefined
  if (
    new TextEncoder().encode(value).byteLength < LIVE_ROOM_RPC_MIN_SECRET_BYTES
  ) {
    throw new Error(
      `COLLAB_LIVE_RPC_SECRET must be at least ${LIVE_ROOM_RPC_MIN_SECRET_BYTES} bytes`,
    )
  }
  return value
}

/**
 * Node / EdgeR env. Required names are checked before any value is read into
 * the thrown error, so a missing variable reports its name and never its
 * contents (or the contents of a sibling secret).
 */
export function getEnv(): AppEnv {
  const missing: string[] = []
  const required: Record<(typeof requiredNames)[number], string> = {
    APP_URL: "",
    BETTER_AUTH_SECRET: "",
    DATABASE_URL: "",
  }
  for (const name of requiredNames) {
    const value = readEnv(name)
    if (!value) {
      missing.push(name)
      continue
    }
    required[name] = value
  }
  if (missing.length > 0) {
    throw new Error(`Missing environment variable: ${missing.join(", ")}`)
  }

  return {
    AI_API: readEnv("AI_API"),
    AI_API_KEY: readEnv("AI_API_KEY"),
    AI_BASE_URL: readEnv("AI_BASE_URL"),
    AI_EMBEDDINGS_DIMENSIONS: readEnv("AI_EMBEDDINGS_DIMENSIONS"),
    AI_EMBEDDINGS_MODEL: readEnv("AI_EMBEDDINGS_MODEL"),
    AI_MODEL: readEnv("AI_MODEL"),
    AI_TRANSCRIPTION_MODEL: readEnv("AI_TRANSCRIPTION_MODEL"),
    AI_PROVIDER: readEnv("AI_PROVIDER"),
    APP_URL: required.APP_URL,
    AUTH_EMAIL_FROM: readEnv("AUTH_EMAIL_FROM"),
    AUTH_IP_HEADERS: readEnv("AUTH_IP_HEADERS"),
    AUTH_SIGNUP: readSignupPolicy(),
    BETTER_AUTH_SECRET: required.BETTER_AUTH_SECRET,
    CLOUDFLARE_ACCOUNT_ID: readEnv("CLOUDFLARE_ACCOUNT_ID"),
    CLOUDFLARE_EMAIL_API_TOKEN: readEnv("CLOUDFLARE_EMAIL_API_TOKEN"),
    COLLAB_ENABLED: readEnv("COLLAB_ENABLED"),
    COLLAB_LIVE_RPC_SECRET: readLiveRpcSecret(),
    COLLAB_LIVE_RPC_URL: readEnv("COLLAB_LIVE_RPC_URL"),
    DATABASE_AUTH_TOKEN: readEnv("DATABASE_AUTH_TOKEN"),
    DATABASE_URL: required.DATABASE_URL,
    GITHUB_APP_ID: readEnv("GITHUB_APP_ID"),
    GITHUB_APP_PRIVATE_KEY: readEnv("GITHUB_APP_PRIVATE_KEY"),
    GITHUB_APP_BINDINGS: readEnv("GITHUB_APP_BINDINGS"),
    ENV: readEnv("ENV") ?? "production",
    CINZEL_MCP_API_KEY: readEnv("CINZEL_MCP_API_KEY"),
    OPENCODE_CINZEL_API_KEY: readEnv("OPENCODE_CINZEL_API_KEY"),
    CINZEL_ROOT_TOKEN: readEnv("CINZEL_ROOT_TOKEN"),
    TELEGRAM_BOT_TOKEN: readEnv("TELEGRAM_BOT_TOKEN"),
    TELEGRAM_BOT_USERNAME: readEnv("TELEGRAM_BOT_USERNAME"),
    TRUSTED_ORIGINS: readEnv("TRUSTED_ORIGINS"),
    WEBHOOK_ALLOWED_HOSTS: readEnv("WEBHOOK_ALLOWED_HOSTS"),
  }
}
