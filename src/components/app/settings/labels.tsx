import { LabelsSettings } from "@/components/app/labels-settings"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { useI18n } from "@/lib/i18n/context"
import { loadLabels } from "./loaders"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"

/** Settings › Labels: the workspace label catalog, archived rows included. */
export function LabelsSettingsSection() {
  const state = useSettingsData(loadLabels)
  const shell = useSettingsShell()
  const { t } = useI18n()
  if (!shell) return null
  return (
    <SettingsDataGate state={state}>
      {(data) => (
        <SettingsCard
          description={t("settings.labels.subtitle")}
          title={t("settings.labels.title")}
        >
          <LabelsSettings data={data} />
        </SettingsCard>
      )}
    </SettingsDataGate>
  )
}
