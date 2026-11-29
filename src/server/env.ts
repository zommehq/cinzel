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
  /** Only the literal true enables collaborative issue descriptions. */
  COLLAB_ENABLED?: string
  DATABASE_URL?: string
  DATABASE_AUTH_TOKEN?: string
  CINZEL_MCP_API_KEY?: string
  /** Fallback key (OpenCode Zen) until the gateway switch is proven. */
  OPENCODE_CINZEL_API_KEY?: string
  /**
   * Break-glass sign-in. Optional. Absent or shorter than 32 characters
   * turns `POST /auth/root-token/sign-in` into a 404.
   */
  CINZEL_ROOT_TOKEN?: string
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
