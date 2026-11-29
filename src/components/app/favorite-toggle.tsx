import { getRouteApi, useRouter } from "@tanstack/react-router"
import { useCallback, useRef, useState } from "react"
import { toast } from "sonner"
import { IconButton } from "@/components/app/icon-button"
import type { FavoriteKind } from "@/lib/favorite-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { invalidateShellCache } from "@/lib/router-data-cache"
import type { FavoriteItem } from "@/server/commands/favorite"
import {
  addFavoriteFn,
  removeFavoriteFn,
  reorderFavoritesFn,
} from "@/server/fns"
import StarIcon from "~icons/tabler/star"

const appRoute = getRouteApi("/_app")
const noFavorites: FavoriteItem[] = []

/**
 * The footer bar's data and writes. The list is the shell's `favorites`
 * (`loadAppShell`), already ordered; a write calls the favorites server
 * function, drops the cached shell and revalidates with `sync` so the bar
 * and every toggle read the new list before the handler returns. A refusal is
 * shown as a translated toast and changes nothing.
 */
export function useFavorites() {
  const { shell } = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()
  const items =
    shell.authenticated && !shell.needsWorkspace
      ? (shell.favorites as FavoriteItem[])
      : noFavorites
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)

  const refresh = useCallback(async () => {
    invalidateShellCache()
    await router.invalidate({ sync: true })
  }, [router])

  const run = useCallback(
    async (write: () => Promise<unknown>): Promise<boolean> => {
      if (pendingRef.current) return false
      pendingRef.current = true
      setPending(true)
      try {
        await write()
        await refresh()
        return true
      } catch (error) {
        toast.error(translateError(error, t))
        return false
      } finally {
        pendingRef.current = false
        setPending(false)
      }
    },
    [refresh, t],
  )

  const has = useCallback(
    (kind: FavoriteKind, targetId: string) =>
      items.some((item) => item.kind === kind && item.targetId === targetId),
    [items],
  )

  const add = useCallback(
    (kind: FavoriteKind, targetId: string) =>
      run(() => addFavoriteFn({ data: { kind, targetId } })),
    [run],
  )
  const remove = useCallback(
    (kind: FavoriteKind, targetId: string) =>
      run(() => removeFavoriteFn({ data: { kind, targetId } })),
    [run],
  )
  const toggle = useCallback(
    (kind: FavoriteKind, targetId: string) =>
      has(kind, targetId) ? remove(kind, targetId) : add(kind, targetId),
    [add, has, remove],
  )
  /** Resolves true once the new order is saved and the shell reloaded. */
  const reorder = useCallback(
    (ids: string[]) => run(() => reorderFavoritesFn({ data: { ids } })),
    [run],
  )

  return { add, has, items, pending, remove, reorder, toggle }
}

/**
 * The star in a record's page header: pins the record to the footer bar or
 * takes it off. Its state is read from the shell's favorites, so it agrees
 * with the bar whichever page or menu changed it.
 */
export function FavoriteToggle({
  kind,
  targetId,
  testId = "favorite-toggle",
}: {
  kind: FavoriteKind
  targetId: string
  testId?: string
}) {
  const { t } = useI18n()
  const favorites = useFavorites()
  const on = favorites.has(kind, targetId)
  return (
    <IconButton
      aria-pressed={on ? "true" : "false"}
      data-testid={testId}
      disabled={favorites.pending}
      label={on ? t("favorites.remove") : t("favorites.add")}
      onClick={() => void favorites.toggle(kind, targetId)}
      side="bottom"
    >
      <StarIcon
        className="*:fill-[inherit]"
        fill={on ? "currentColor" : "none"}
      />
    </IconButton>
  )
}
