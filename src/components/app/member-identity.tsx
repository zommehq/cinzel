import type { ComponentProps } from "react"
import type { PickerChoice } from "@/components/app/pickers/option-picker"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import { Badge } from "@/components/ui/badge"
import { useI18n } from "@/lib/i18n/context"
import RobotIcon from "~icons/tabler/robot"

export interface MemberIdentity {
  id?: string | null
  image?: string | null
  kind?: string | null
  name: string
  userKind?: string | null
}

export function isAgentMember(
  member: { kind?: string | null; userKind?: string | null } | null | undefined,
) {
  return member?.kind === "agent" || member?.userKind === "agent"
}

export function AgentBadge({
  member,
}: {
  member?: { kind?: string | null; userKind?: string | null } | null
}) {
  const { t } = useI18n()
  return isAgentMember(member) ? (
    <Badge data-slot="agent-badge" variant="secondary">
      {t("member.agent")}
    </Badge>
  ) : null
}

export function MemberAvatar({
  decorative = true,
  member,
  size = "sm",
}: {
  decorative?: boolean
  member: MemberIdentity
  size?: ComponentProps<typeof Avatar>["size"]
}) {
  return (
    <Avatar
      className="inline-flex align-middle"
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : member.name}
      role={decorative ? undefined : "img"}
      size={size}
    >
      {member.image ? <AvatarImage src={member.image} /> : null}
      <AvatarFallback name={member.name} seed={member.id ?? member.name}>
        {isAgentMember(member) ? <RobotIcon className="size-4" /> : undefined}
      </AvatarFallback>
    </Avatar>
  )
}

/** The current choice can remain visible even when excluded from new choices. */
export function memberPickerChoice(
  member: MemberIdentity & { id: string },
): PickerChoice
export function memberPickerChoice(
  member: (MemberIdentity & { id: string }) | undefined,
): PickerChoice | undefined
export function memberPickerChoice(
  member: (MemberIdentity & { id: string }) | undefined,
): PickerChoice | undefined {
  return member
    ? {
        // Human lead/owner choices were text-only before agent identities.
        icon: isAgentMember(member) ? (
          <>
            <MemberAvatar member={member} size="xs" />
            <AgentBadge member={member} />
          </>
        ) : undefined,
        label: member.name,
        value: member.id,
      }
    : undefined
}
