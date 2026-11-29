import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { OptionPicker } from "@/components/app/issue-property-pickers"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { teamIconComponents } from "@/components/app/sidebar-tree"
import { TeamSettings } from "@/components/app/team-settings"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import {
  defaultTeamIcon,
  isTeamColor,
  isTeamIcon,
  type TeamColor,
  type TeamIcon,
  teamColor,
  teamColors,
  teamIcons,
} from "@/lib/team-fields"
import { updateTeamAppearanceFn } from "@/server/fns"

const colorKey: Record<TeamColor, MessageKey> = {
  amber: "settings.appearance.color.amber",
  blue: "settings.appearance.color.blue",
  cyan: "settings.appearance.color.cyan",
  gray: "settings.appearance.color.gray",
  green: "settings.appearance.color.green",
  indigo: "settings.appearance.color.indigo",
  orange: "settings.appearance.color.orange",
  pink: "settings.appearance.color.pink",
  plum: "settings.appearance.color.plum",
  red: "settings.appearance.color.red",
  teal: "settings.appearance.color.teal",
  violet: "settings.appearance.color.violet",
}

const iconKey: Record<TeamIcon, MessageKey> = {
  box: "settings.appearance.icon.box",
  bug: "settings.appearance.icon.bug",
  code: "settings.appearance.icon.code",
  flask: "settings.appearance.icon.flask",
  palette: "settings.appearance.icon.palette",
  rocket: "settings.appearance.icon.rocket",
  shield: "settings.appearance.icon.shield",
  users: "settings.appearance.icon.users",
}

/** A 14px dot painted with the team palette color. */
function ColorDot({ color }: { color: TeamColor }) {
  return (
    <Avatar aria-hidden="true" size="xs">
      <AvatarFallback color={color} />
    </Avatar>
  )
}

/** Settings › Teams: the team list and each team's color and icon. */
export function TeamsSettings() {
  const shell = useSettingsShell()
  const { t } = useI18n()
  if (!shell) return null
  const canAdminister = shell.role !== "member"
  // The move needs owner on both sides: only the user's other workspaces
  // where the user is owner are offered as destinations.
  const moveDestinations = shell.workspaces.filter(
    (row) => row.id !== shell.workspace.id && row.role === "owner",
  )
  const canMove = shell.role === "owner" && moveDestinations.length > 0
  return (
    <>
      <SettingsCard title={t("settings.teams")}>
        <TeamSettings
          canAdminister={canAdminister}
          canMove={canMove}
          moveDestinations={moveDestinations}
          teams={shell.teams}
        />
      </SettingsCard>
      <SettingsCard
        description={t("settings.teamAppearance")}
        title={t("settings.teamColor")}
      >
        <ul className="flex flex-col">
          {shell.teams.map((team) => (
            <TeamAppearance
              canAdminister={canAdminister}
              key={team.id}
              team={team}
            />
          ))}
        </ul>
      </SettingsCard>
    </>
  )
}

function TeamAppearance(props: {
  canAdminister: boolean
  team: {
    color: string
    icon: string
    id: string
    key: string
    name: string
  }
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const color = isTeamColor(props.team.color)
    ? props.team.color
    : teamColor(props.team.id)
  const icon = isTeamIcon(props.team.icon) ? props.team.icon : defaultTeamIcon
  const CurrentIcon = teamIconComponents[icon]

  const save = async (patch: { color?: TeamColor; icon?: TeamIcon }) => {
    setPending(true)
    setError(null)
    try {
      await updateTeamAppearanceFn({
        data: { ...patch, teamId: props.team.id },
      })
      await router.invalidate({ sync: true })
      return true
    } catch (caught) {
      setError(translateError(caught, t))
      return false
    } finally {
      setPending(false)
    }
  }

  return (
    <li className="flex flex-col gap-2 border-border border-b py-3 last:border-b-0">
      <p className="truncate text-xs/relaxed">
        {props.team.key} · {props.team.name}
      </p>
      <div className="flex flex-wrap gap-2">
        <OptionPicker
          aria-label={t("settings.teamColor")}
          data-testid="team-color"
          disabled={!props.canAdminister || pending}
          error={error}
          icon={<ColorDot color={color} />}
          onSelect={(value: string) =>
            isTeamColor(value) ? save({ color: value }) : false
          }
          options={teamColors.map((value) => ({
            icon: <ColorDot color={value} />,
            label: t(colorKey[value]),
            value,
          }))}
          pending={pending}
          placeholder={t("settings.teamColor")}
          value={color}
        />
        <OptionPicker
          aria-label={t("settings.teamIcon")}
          data-testid="team-icon"
          disabled={!props.canAdminister || pending}
          error={error}
          icon={<CurrentIcon />}
          onSelect={(value: string) =>
            isTeamIcon(value) ? save({ icon: value }) : false
          }
          options={teamIcons.map((value) => {
            const Icon = teamIconComponents[value]
            return {
              icon: <Icon />,
              label: t(iconKey[value]),
              value,
            }
          })}
          pending={pending}
          placeholder={t("settings.teamIcon")}
          value={icon}
        />
      </div>
    </li>
  )
}
