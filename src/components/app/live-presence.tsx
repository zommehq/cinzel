import { AvatarGroup, AvatarGroupCount } from "@/components/ui/avatar"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useI18n } from "@/lib/i18n/context"
import type { LivePresenceUser } from "@/lib/live-fields"
import { MemberAvatar } from "./member-identity"
export function LivePresence({ users }: { users: LivePresenceUser[] }) {
  const { t } = useI18n()
  if (!users.length) return null
  const names = users.map((user) => user.name).join(", ")
  const label = t("live.presenceLabel", { names })
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={label}
        data-testid="live-presence"
        className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AvatarGroup>
          {users.slice(0, 3).map((user) => (
            <MemberAvatar key={user.id} member={user} size="sm" />
          ))}
          {users.length > 3 ? (
            <AvatarGroupCount
              aria-label={t("live.presenceMore", { count: users.length - 3 })}
            >
              +{users.length - 3}
            </AvatarGroupCount>
          ) : null}
        </AvatarGroup>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
