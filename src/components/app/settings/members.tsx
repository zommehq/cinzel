import { MembersSettings } from "@/components/app/members-settings"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { useI18n } from "@/lib/i18n/context"
import { canAdministerWorkspace } from "@/lib/roles"
import { loadMembers } from "./loaders"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"

/** Settings › Members: members, roles and (for admins) invites. */
export function MembersSettingsSection() {
  const shell = useSettingsShell()
  const canAdminister = shell ? canAdministerWorkspace(shell.role) : false
  const state = useSettingsData(() => loadMembers(canAdminister))
  const { t } = useI18n()
  if (!shell) return null
  return (
    <SettingsDataGate state={state}>
      {(data) => (
        <SettingsCard
          description={t("settings.members.subtitle")}
          title={t("settings.members.title")}
        >
          <MembersSettings
            data={data}
            viewerId={shell.user.id}
            viewerRole={shell.role}
          />
        </SettingsCard>
      )}
    </SettingsDataGate>
  )
}
