import { APP_SECTIONS } from "@/lib/chrome"

/**
 * Closed catalog behind `favorite`: what a user may pin to the footer bar.
 * `page` targets are keys of `favoritePageKeys` (the UI translates them); the
 * record kinds target the id of the row behind their route.
 */
export const favoriteRecordKinds = [
  "agent_run",
  "cycle",
  "view",
  "project",
  "document",
  "issue",
  "initiative",
  "intake",
] as const
export type FavoriteRecordKind = (typeof favoriteRecordKinds)[number]

export const favoriteKinds = ["page", ...favoriteRecordKinds] as const
export type FavoriteKind = (typeof favoriteKinds)[number]

export function isFavoriteKind(value: string): value is FavoriteKind {
  return (favoriteKinds as readonly string[]).includes(value)
}

export const favoritePageKeys = [...APP_SECTIONS, "intakes/new"] as const
export type FavoritePageKey = (typeof favoritePageKeys)[number]

export function isFavoritePageKey(value: string): value is FavoritePageKey {
  return (favoritePageKeys as readonly string[]).includes(value)
}

/** Favorites per user and workspace. */
export const favoritesMax = 50
