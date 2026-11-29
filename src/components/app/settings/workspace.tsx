import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { WorkspaceSettings } from "@/components/app/workspace-settings"
import { useI18n } from "@/lib/i18n/context"
import { getWorkspaceFn } from "@/server/fns"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"

/** Settings › Workspaces: rename the current one, create and list them. */
export function WorkspaceSettingsSection() {
  const state = useSettingsData(() => getWorkspaceFn())
  const shell = useSettingsShell()
  const { t } = useI18n()
  if (!shell) return null
  return (
    <SettingsDataGate state={state}>
      {(data) => (
        <SettingsCard title={t("settings.workspaces")}>
          <WorkspaceSettings
            description={data.description}
            role={shell.role}
            workspace={shell.workspace}
            workspaces={shell.workspaces}
          />
        </SettingsCard>
      )}
    </SettingsDataGate>
  )
}
