export const DEFAULT_E2E_PORT = 3000

export type E2ePlan = {
  port: number
  custom: boolean
  origin: string
  baseUrl: string
  signInUrl: string
  databaseUrl: string
  lockName: string
  devLogName: string
}

/** Parses `E2E_PORT`; unset or blank keeps the default. Throws on anything else. */
export function parseE2ePort(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null
  const text = raw.trim()
  const port = /^\d+$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(
      `E2E_PORT must be an integer between 1024 and 65535 (got "${raw}")`,
    )
  }
  return port
}

/** Derives every port-dependent value; without `E2E_PORT` the legacy names stay. */
export function planE2e(raw: string | undefined): E2ePlan {
  const custom = parseE2ePort(raw)
  const port = custom ?? DEFAULT_E2E_PORT
  const suffix = custom === null ? "" : `-${port}`
  const origin = `http://127.0.0.1:${port}`
  return {
    port,
    custom: custom !== null,
    origin,
    baseUrl: origin,
    signInUrl: `${origin}/sign-in`,
    databaseUrl: `file:.data/cinzel-e2e${suffix}.db`,
    lockName: `e2e${suffix}.lock`,
    devLogName: `dev-server${suffix}.log`,
  }
}
