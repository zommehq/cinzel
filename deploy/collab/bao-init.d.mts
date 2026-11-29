// Tipos de deploy/collab/bao-init.mjs (o .mjs não é typecheckeado:
// deploy/ está fora do include do tsconfig; este arquivo o acompanha na
// resolução do import a partir de scripts/collab-bao-init.test.ts).

export const DEFAULT_JWT_PATH: string
export const DEFAULT_ENV_PATH: string
export const REQUEST_TIMEOUT_MS: number
export const MAX_RESPONSE_BYTES: number
export const EXPECTED_KEYS: readonly string[]

export class InitError extends Error {
  code: string
  constructor(code: string)
}

export function validateBaoAddress(address: string): void
export function validateKvPath(path: string): void

export function run(opts?: {
  env?: Record<string, string | undefined>
  fetch?: (input: unknown, init?: RequestInit) => Promise<Response>
  timeoutMs?: number
}): Promise<void>

export function main(): Promise<void>
