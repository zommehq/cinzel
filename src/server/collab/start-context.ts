/**
 * The standalone Node hub has no TanStack Start request context. Auth calls
 * pass explicit Web Headers, and the auth module already catches these calls
 * when it only needs a request URL or locale fallback.
 */
export function getRequest(): never {
  throw new Error("TanStack Start request context is unavailable")
}

export function getCookie(_name: string): undefined {
  return undefined
}
