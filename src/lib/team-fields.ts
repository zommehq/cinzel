import { type AvatarColor, avatarColor, avatarColors } from "./avatar"

/**
 * Closed lists behind `team.color` and `team.icon` (VP-037/038: the sidebar
 * shows each team with a colored icon). Shared by the commands that validate
 * the write and the UI that offers the choices, so both sides agree.
 */

/** The twelve `avatar-*` tokens of DESIGN.md, the same palette as avatars. */
export const teamColors = avatarColors
export type TeamColor = AvatarColor

/**
 * Icons a team may pick from, by the vendored name in
 * `src/components/icons.tsx` (`users` → `UsersIcon`). Extending it means
 * vendoring the Lucide geometry in the same change.
 */
export const teamIcons = [
  "users",
  "code",
  "bug",
  "flask",
  "palette",
  "shield",
  "rocket",
  "box",
] as const
export type TeamIcon = (typeof teamIcons)[number]

export const defaultTeamIcon: TeamIcon = "users"

export function isTeamColor(value: string): value is TeamColor {
  return (teamColors as readonly string[]).includes(value)
}

export function isTeamIcon(value: string): value is TeamIcon {
  return (teamIcons as readonly string[]).includes(value)
}

/**
 * The color a team starts with: the same deterministic bucket avatars use,
 * seeded by the team id, so a team keeps its color across every surface and
 * the migration that backfilled existing teams (`0010`) lands on the same
 * value in SQL.
 */
export function teamColor(teamId: string): TeamColor {
  return avatarColor(teamId)
}
