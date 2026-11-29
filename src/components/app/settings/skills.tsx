import { useSettingsShell } from "@/components/app/settings-nav"
import { SkillDetail } from "@/components/app/skill-detail"
import { SkillList } from "@/components/app/skill-list"
import { Skeleton } from "@/components/ui/skeleton"
import { useI18n } from "@/lib/i18n/context"
import { getSkillFn, listSkillsFn } from "@/server/fns"
import { useSettingsData } from "./use-settings-data"

function errorKey(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "errors.common.unknown"
}

async function loadSkills() {
  try {
    return { error: null, items: await listSkillsFn({ data: {} }) }
  } catch (error) {
    return { error: errorKey(error), items: [] }
  }
}

async function loadSkill(skillId: string) {
  try {
    return { error: null, skill: await getSkillFn({ data: { skillId } }) }
  } catch (error) {
    return { error: errorKey(error), skill: null }
  }
}

/** The section's skeleton, as `SettingsPending` draws it, with its own label. */
function SkillsLoading() {
  const { t } = useI18n()
  return (
    <div
      aria-live="polite"
      className="flex flex-col gap-3 py-6"
      data-testid="settings-pending"
      role="status"
    >
      <span className="sr-only">{t("skills.loading")}</span>
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-2/3" />
    </div>
  )
}

/**
 * Settings › Skills: the list, or one skill's detail when the modal's
 * search carries `skill=<id>`.
 */
export function SkillsSettings({ skillId }: { skillId?: string }) {
  return skillId ? (
    <SkillDetailSection key={skillId} skillId={skillId} />
  ) : (
    <SkillListSection />
  )
}

function SkillListSection() {
  const state = useSettingsData(loadSkills)
  const shell = useSettingsShell()
  if (!shell) return null
  if (state.status !== "ready") return <SkillsLoading />
  return (
    <SkillList
      error={state.data.error}
      items={state.data.items}
      role={shell.role}
      teams={shell.teams}
    />
  )
}

function SkillDetailSection({ skillId }: { skillId: string }) {
  const state = useSettingsData(() => loadSkill(skillId))
  const shell = useSettingsShell()
  if (!shell) return null
  if (state.status !== "ready") return <SkillsLoading />
  return (
    <SkillDetail
      error={state.data.error}
      role={shell.role}
      skill={state.data.skill}
      userId={shell.user.id}
    />
  )
}
