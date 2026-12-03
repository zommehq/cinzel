import {
  type BlobEnv,
  readBlobEnv,
  resolveBlobConfig,
} from "@/server/blob/config"
import { getEnv as getRuntimeEnv } from "@/server/env-provider"

/** Runtime env shared by Node and EdgeR. */
export interface AppEnv extends BlobEnv {
  AI_API?: string
  /** Generic provider key (the internal lbvllm gateway); preferred name. */
  AI_API_KEY?: string
  AI_BASE_URL?: string
  AI_CHAT_BASE_URL?: string
  AI_CHAT_MODELS?: string
  AI_GATEWAY_API_KEY?: string
  /** Embedding model name (default `embeddinggemma-300m`). */
  AI_EMBEDDINGS_MODEL?: string
  /** Embedding dimensions (default 256). */
  AI_EMBEDDINGS_DIMENSIONS?: string
  AI_MODEL?: string
  /** Transcription model name (default `parakeet-tdt-0.6b-v3`). */
  AI_TRANSCRIPTION_MODEL?: string
  AI_TRANSCRIPTION_MODELS?: string
  AI_PROVIDER?: string
  ENV: string
  APP_URL: string
  BETTER_AUTH_SECRET: string
  TRUSTED_ORIGINS?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_EMAIL_API_TOKEN?: string
  AUTH_EMAIL_FROM?: string
  AUTH_IP_HEADERS?: string
  /** `open` lets anyone sign up; `invite` requires a pending workspace invite. */
  AUTH_SIGNUP?: string
  /** Only the literal true enables collaborative descriptions and documents. */
  COLLAB_ENABLED?: string
  /**
   * Shared hub↔app secret of the signed live-room bridge. Absent
   * keeps the hub endpoint off (the exact RPC path stays a 404). Present
   * and below the crypto minimum, the provider fails by name and never
   * echoes the value. Set on the app and on the hub process, never read
   * from a request and never logged.
   */
  COLLAB_LIVE_RPC_SECRET?: string
  /**
   * Trusted base URL for the app's signed requests to the hub. The hub
   * process ignores it. The app reads it only from process configuration.
   */
  COLLAB_LIVE_RPC_URL?: string
  DATABASE_URL?: string
  DATABASE_AUTH_TOKEN?: string
  /**
   * GitHub App integration (CIN-139): the three settings are optional
   * together. Without a valid trio (`parseGithubAppConfig`), the issue card
   * reads the feature off and the server functions make no network call. The
   * private key is PKCS#8 PEM text and the bindings are the JSON pairing
   * workspace → installation → repositories; neither value ever leaves the
   * server and neither appears in a response or an error.
   */
  GITHUB_APP_ID?: string
  GITHUB_APP_PRIVATE_KEY?: string
  GITHUB_APP_BINDINGS?: string
  CINZEL_MCP_API_KEY?: string
  /** Fallback key (OpenCode Zen) until the gateway switch is proven. */
  OPENCODE_CINZEL_API_KEY?: string
  /**
   * Break-glass sign-in. Optional. Absent or shorter than 32 characters
   * turns `POST /auth/root-token/sign-in` into a 404.
   */
  CINZEL_ROOT_TOKEN?: string
  /**
   * Telegram bot (CIN-76): one bot per instance, both settings optional.
   * Without both, or with a username the deep link cannot carry, the
   * settings section reads unavailable and starting a link is refused.
   * The token never leaves the server.
   */
  TELEGRAM_BOT_USERNAME?: string
  TELEGRAM_BOT_TOKEN?: string
  /**
   * Hosts a local webhook endpoint may target, `ENV=local` only (DJA-612):
   * a comma list of `host` (any port) or `host:port`, compared lowercase,
   * with `localhost`/`127.0.0.1` always allowed. Ignored outside
   * `ENV=local`, where the EdgeR egress guard is the egress policy and any
   * public https host is accepted (internal destinations are refused).
   */
  WEBHOOK_ALLOWED_HOSTS?: string
}

export function getEnv(): AppEnv {
  const blobEnv = readBlobEnv()
  resolveBlobConfig(blobEnv)
  return {
    ...blobEnv,
    ...getRuntimeEnv(),
    AI_CHAT_BASE_URL: process.env.AI_CHAT_BASE_URL?.trim() || undefined,
    AI_CHAT_MODELS: process.env.AI_CHAT_MODELS?.trim() || undefined,
    AI_GATEWAY_API_KEY: process.env.AI_GATEWAY_API_KEY?.trim() || undefined,
    AI_TRANSCRIPTION_MODELS:
      process.env.AI_TRANSCRIPTION_MODELS?.trim() || undefined,
  }
}
