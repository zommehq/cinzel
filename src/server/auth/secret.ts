const LOCAL_DEV_SECRET = "cinzel-local-dev-secret-min-32-chars"

interface AuthSecretEnv {
  BETTER_AUTH_SECRET?: string
  ENV?: string
}

export function resolveAuthSecret(env: AuthSecretEnv): string {
  if (env.BETTER_AUTH_SECRET) return env.BETTER_AUTH_SECRET
  if (env.ENV === "local") return LOCAL_DEV_SECRET
  throw new Error("BETTER_AUTH_SECRET is required outside ENV=local")
}
