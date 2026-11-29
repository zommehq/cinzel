export function shouldUseSecureCookiesForRequest(
  env: { APP_URL?: string; ENV?: string },
  requestUrl?: string,
): boolean | undefined {
  if (env.ENV !== "local") return undefined
  const candidate = requestUrl ?? env.APP_URL
  if (!candidate) return false
  try {
    return new URL(candidate).protocol === "https:"
  } catch {
    return false
  }
}
