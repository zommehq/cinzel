import { createFileRoute, redirect } from "@tanstack/react-router"
import {
  lastAppRouteFallback,
  readLastAppRoute,
} from "@/components/app/settings-nav"
import { settingsFromLegacyPath, settingsHref } from "@/lib/settings-sections"

/**
 * Settings is a modal over the current page (`?settings=<section>`, see
 * `SettingsDialog`). `/settings` and every old `/settings/<section>` path
 * (`/settings/skills/<id>` included) stay valid deep links: they redirect
 * to the last app route — `/issues` on the server, which cannot read the
 * tab's session storage — with the modal open on that section. The splat
 * also matches the bare `/settings`.
 */
export const Route = createFileRoute("/_app/settings/$")({
  beforeLoad: ({ location }) => {
    const { section, skill } = settingsFromLegacyPath(location.pathname)
    const base =
      typeof window === "undefined" ? lastAppRouteFallback : readLastAppRoute()
    throw redirect({ href: settingsHref(base, section, skill), replace: true })
  },
})
