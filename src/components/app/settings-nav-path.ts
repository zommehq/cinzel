import { APP_SECTIONS } from "@/lib/chrome"

export const lastAppRouteFallback = "/issues"

/** Same-origin app path that settings is allowed to return to. */
export function isReturnableAppPath(value: string): boolean {
  if (!value.startsWith("/")) return false
  if (value.includes("..") || value.includes("//") || value.includes("\\")) {
    return false
  }
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(value)) return false
  return APP_SECTIONS.some(
    (section) => value === `/${section}` || value.startsWith(`/${section}/`),
  )
}

/** Pathname plus search, or null when settings must not return there. */
export function returnableAppHref(value: string): string | null {
  const hashAt = value.indexOf("#")
  const withoutHash = hashAt === -1 ? value : value.slice(0, hashAt)
  const queryAt = withoutHash.indexOf("?")
  const pathname = queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt)
  const search = queryAt === -1 ? "" : withoutHash.slice(queryAt)
  if (!isReturnableAppPath(pathname)) return null
  if (
    search !== "" &&
    (!search.startsWith("?") ||
      search.includes("//") ||
      search.includes("\\") ||
      search.includes(".."))
  ) {
    return null
  }
  return `${pathname}${search}`
}
