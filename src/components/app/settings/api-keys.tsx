import { ApiKeysSettings } from "@/components/app/api-keys-settings"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { useI18n } from "@/lib/i18n/context"
import { loadApiKeys } from "./loaders"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"

/** Settings › API keys: the user's keys and their private audit. */
export function ApiKeysSettingsSection() {
  const state = useSettingsData(loadApiKeys)
  const shell = useSettingsShell()
  const { t } = useI18n()
  if (!shell) return null
  return (
    <SettingsDataGate state={state}>
      {(data) => (
        <SettingsCard
          description={t("settings.apiKeys.subtitle")}
          title={t("settings.apiKeys.title")}
        >
          <ApiKeysSettings
            audit={data.audit}
            keys={data.keys}
            workspaceId={shell.workspace.id}
            workspaces={shell.workspaces}
          />
        </SettingsCard>
      )}
    </SettingsDataGate>
  )
}
