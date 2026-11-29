import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { SettingsLink } from "@/components/app/settings/navigation"
import { SkillCreateDialog } from "@/components/app/skill-create-dialog"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { SKILL_SCOPES, type SkillScope } from "@/lib/agent-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import type { listSkillsFn } from "@/server/fns"

type SkillListItem = Awaited<ReturnType<typeof listSkillsFn>>[number]
type WorkspaceRole = "admin" | "member" | "owner"

interface SkillListProps {
  error: string | null
  items: SkillListItem[]
  role: WorkspaceRole
  teams: Array<{ id: string; name: string }>
}

export function SkillList(props: SkillListProps) {
  const router = useRouter()
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const [scope, setScope] = useState<SkillScope | "all">("all")
  const [query, setQuery] = useState("")
  const [createOpen, setCreateOpen] = useState(false)
  const scopeOptions: PickerChoice[] = [
    { label: t("skills.scope.all"), value: "all" },
    ...SKILL_SCOPES.map((value) => ({
      label: t(`skills.scope.${value}`),
      value,
    })),
  ]
  const needle = query.trim().toLowerCase()
  const visible = props.items.filter((skill) => {
    if (scope !== "all" && skill.scope !== scope) return false
    if (needle && !skill.name.toLowerCase().includes(needle)) return false
    return true
  })

  return (
    <section
      className="flex min-w-0 flex-col gap-4"
      data-testid="skills-settings"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-medium text-foreground text-xs/relaxed">
            {t("skills.title")}
          </h1>
          <p className="mt-1 text-muted-foreground text-xs">
            {t("skills.subtitle")}
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} type="button">
          {t("skills.create")}
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skills-search">{t("skills.search")}</Label>
          <Input
            id="skills-search"
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={t("skills.searchPlaceholder")}
            value={query}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skills-scope-filter">{t("skills.scopeLabel")}</Label>
          <OptionPicker
            aria-label={t("skills.scopeLabel")}
            id="skills-scope-filter"
            onSelect={(value: string) => {
              const selected =
                value === "all"
                  ? "all"
                  : SKILL_SCOPES.find((item) => item === value)
              if (!selected) return false
              setScope(selected)
              return true
            }}
            options={scopeOptions}
            placeholder={t("skills.scopeLabel")}
            value={scope}
          />
        </div>
      </div>
      {props.error ? (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="text-destructive text-xs">
            {translateError(new Error(props.error), t)}
          </p>
          <Button
            onClick={() => void router.invalidate()}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("skills.reload")}
          </Button>
        </div>
      ) : null}
      {!props.error && visible.length > 0 ? (
        <ul className="flex min-w-0 flex-col divide-y divide-border border-y border-border">
          {visible.map((skill) => {
            const teamName =
              props.teams.find((team) => team.id === skill.teamId)?.name ??
              (skill.scope === "team" ? t("skills.unknownTeam") : null)
            return (
              <li
                className="flex min-w-0 flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                key={skill.id}
              >
                <div className="min-w-0">
                  <SettingsLink
                    className="font-medium text-foreground text-xs underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                    replace
                    section="skills"
                    skill={skill.id}
                  >
                    {skill.name}
                  </SettingsLink>
                  <p className="mt-0.5 truncate text-muted-foreground text-xs">
                    {t(`skills.scope.${skill.scope}`)}
                    {teamName ? <span> · {teamName}</span> : null}
                    <span> · {t(`skills.status.${skill.status}`)}</span>
                    <span>
                      {" "}
                      · {t("skills.version", { version: skill.currentVersion })}
                    </span>
                  </p>
                </div>
                {hydrated ? (
                  <time className="shrink-0 text-muted-foreground text-xs">
                    {formatDateTime(skill.updatedAt)}
                  </time>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : (
        <Empty className="flex-none border">
          <EmptyDescription>
            {props.items.length === 0
              ? t("skills.empty")
              : t("skills.emptyFiltered")}
          </EmptyDescription>
        </Empty>
      )}
      <SkillCreateDialog
        onOpenChange={setCreateOpen}
        open={createOpen}
        role={props.role}
        teams={props.teams}
      />
    </section>
  )
}
