import { Skeleton } from "@/components/ui/skeleton"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import type { SettingsData } from "./use-settings-data"

/** Placeholder while a section's data loads for the first time. */
export function SettingsPending() {
  const { t } = useI18n()
  return (
    <div
      aria-live="polite"
      className="flex flex-col gap-3 py-6"
      data-testid="settings-pending"
      role="status"
    >
      <span className="sr-only">{t("settings.loading")}</span>
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-2/3" />
    </div>
  )
}

/** A load that rejected: the translated key, as a route error showed it. */
export function SettingsLoadError({ error }: { error: unknown }) {
  const { t } = useI18n()
  return (
    <p className="py-6 text-destructive text-xs/relaxed" role="alert">
      {translateError(error, t)}
    </p>
  )
}

/**
 * Renders `children(data)` once the section's data is ready, the skeleton
 * before the first answer and the translated error when the load failed.
 */
export function SettingsDataGate<T>(props: {
  state: SettingsData<T>
  children: (data: T) => React.ReactNode
}) {
  if (props.state.status === "pending") return <SettingsPending />
  if (props.state.status === "error") {
    return <SettingsLoadError error={props.state.error} />
  }
  return <>{props.children(props.state.data)}</>
}
