import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import {
  canAdministerWorkspace,
  isWorkspaceRole,
  type WorkspaceRole,
  workspaceRoles,
} from "@/lib/roles"
import { useHydrated } from "@/lib/use-hydrated"
import {
  inviteMemberFn,
  removeMemberFn,
  revokeInviteFn,
  updateMemberRoleFn,
} from "@/server/fns"
import UserXIcon from "~icons/tabler/user-x"

/** Row shape as the settings loader delivers it; dates may arrive serialized. */
export interface MemberRow {
  banned?: boolean | null
  image?: string | null
  kind?: string
  email: string
  id: string
  joinedAt: Date | string
  name: string
  role: string
}

export interface InviteRow {
  email: string
  expiresAt: Date | string
  id: string
  invitedBy: { id: string; name: string } | null
  role: string
}

/** Loader result for the panel: a failed listing arrives as its error key. */
export interface MembersLoad {
  /** `Error.message` of the failed listing (an `errors.*` key), or `null`. */
  error: string | null
  invites: InviteRow[]
  members: MemberRow[]
}

interface SubmissionState {
  kind: "error" | "success" | "warning"
  message: string
}

/** Roles an invite may carry; `owner` is only reached by promotion. */
const INVITE_ROLES = ["admin", "member"] as const
type InviteRole = (typeof INVITE_ROLES)[number]
const DEFAULT_INVITE_ROLE: InviteRole = "member"

function isInviteRole(value: string): value is InviteRole {
  return (INVITE_ROLES as readonly string[]).includes(value)
}

function roleKey(role: string): MessageKey {
  switch (role) {
    case "owner":
      return "roles.owner"
    case "admin":
      return "roles.admin"
    default:
      return "roles.member"
  }
}

const rolePickerClass = "min-w-28"

function roleChoices(
  roles: readonly string[],
  t: (key: MessageKey) => string,
): PickerChoice[] {
  return roles.map((role) => ({ label: t(roleKey(role)), value: role }))
}

/**
 * The trigger shows the saved role unless a change is in flight. A refusal
 * drops the draft, so the control returns to the role the row still holds
 * (the same outcome as writing the saved role back onto a native select).
 */
function MemberRolePicker(props: {
  disabled: boolean
  options: readonly WorkspaceRole[]
  row: MemberRow
  onRole: (row: MemberRow, role: WorkspaceRole) => Promise<boolean>
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState<WorkspaceRole | null>(null)
  const shown = draft && draft !== props.row.role ? draft : props.row.role
  return (
    <OptionPicker
      aria-label={t("settings.members.changeRoleFor", {
        name: props.row.name,
      })}
      className={rolePickerClass}
      disabled={props.disabled}
      onSelect={async (value: string) => {
        if (!isWorkspaceRole(value) || value === props.row.role) {
          setDraft(null)
          return true
        }
        setDraft(value)
        const ok = await props.onRole(props.row, value)
        if (!ok) setDraft(null)
        return true
      }}
      options={roleChoices(props.options, t)}
      pending={props.disabled}
      placeholder={t(roleKey(props.row.role))}
      value={shown}
    />
  )
}

export function MembersSettings(props: {
  data: MembersLoad
  viewerId: string
  viewerRole: WorkspaceRole
}) {
  const router = useRouter()
  const { t, formatDateTime } = useI18n()
  const hydrated = useHydrated()
  const [pending, setPending] = useState(false)
  const [email, setEmail] = useState("")
  const [inviteRole, setInviteRole] = useState<InviteRole>(DEFAULT_INVITE_ROLE)
  const [state, setState] = useState<SubmissionState | null>(null)

  const canAdminister = canAdministerWorkspace(props.viewerRole)
  const ownerCount = props.data.members.filter(
    (row) => row.role === "owner",
  ).length

  // Mirrors `membership.ts`: only an owner touches ownership (demote an owner,
  // promote to owner), and the last owner stays put. The command re-checks;
  // the UI just hides what would fail. Removal needs no last-owner check: a
  // sole owner is either the viewer (never removable) or out of an admin's
  // reach already.
  const touchesOwner = (row: MemberRow) =>
    row.role === "owner" && props.viewerRole !== "owner"
  const isLastOwner = (row: MemberRow) =>
    row.role === "owner" && ownerCount === 1
  const canChangeRole = (row: MemberRow) =>
    row.kind !== "agent" &&
    canAdminister &&
    !touchesOwner(row) &&
    !isLastOwner(row)
  const canRemove = (row: MemberRow) =>
    row.kind !== "agent" &&
    canAdminister &&
    row.id !== props.viewerId &&
    !touchesOwner(row)
  const roleOptions =
    props.viewerRole === "owner"
      ? workspaceRoles
      : workspaceRoles.filter((role) => role !== "owner")

  // The loader keeps the failure as the error's message so `translateError`
  // treats it exactly like a thrown domain error would be on the client.
  const loadError = props.data.error
    ? translateError(new Error(props.data.error), t)
    : null

  // Dates are instants: shown only after hydration (the server's timezone is
  // not the browser's).
  const formatDate = (value: Date | string) =>
    hydrated ? formatDateTime(new Date(value), { timeStyle: undefined }) : ""

  async function run(action: () => Promise<unknown>, successKey: MessageKey) {
    setPending(true)
    setState(null)
    try {
      await action()
      setState({ kind: "success", message: t(successKey) })
      await router.invalidate({ sync: true })
      return true
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
      return false
    } finally {
      setPending(false)
    }
  }

  async function handleInvite(event: React.FormEvent) {
    event.preventDefault()
    setPending(true)
    setState(null)
    try {
      const result = await inviteMemberFn({
        data: { email, role: inviteRole },
      })
      // The invite row exists either way: `emailSent` only tells whether the
      // e-mail reached Cloudflare, so a false is a warning, not an error.
      if (result.emailSent) {
        setState({
          kind: "success",
          message: t("settings.members.invitedByEmail"),
        })
      } else {
        setState({
          kind: "warning",
          message: t("settings.members.inviteEmailFailed"),
        })
      }
      await router.invalidate({ sync: true })
      setEmail("")
      setInviteRole(DEFAULT_INVITE_ROLE)
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleRoleChange(row: MemberRow, role: WorkspaceRole) {
    if (role === row.role) return true
    return run(
      () => updateMemberRoleFn({ data: { role, userId: row.id } }),
      "settings.members.roleChanged",
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {canAdminister ? (
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => void handleInvite(event)}
        >
          <Field className="min-w-0 flex-1">
            <FieldLabel htmlFor="member-invite-email">
              {t("settings.members.email")}
            </FieldLabel>
            <Input
              autoComplete="off"
              id="member-invite-email"
              name="inviteEmail"
              onChange={(event) => setEmail(event.currentTarget.value)}
              placeholder={t("settings.members.emailPlaceholder")}
              type="email"
              value={email}
            />
          </Field>
          <Field className="w-auto">
            <FieldLabel htmlFor="member-invite-role">
              {t("settings.members.role")}
            </FieldLabel>
            <OptionPicker
              aria-label={t("settings.members.role")}
              className={rolePickerClass}
              disabled={pending}
              id="member-invite-role"
              onSelect={(value: string) => {
                if (isInviteRole(value)) setInviteRole(value)
                return true
              }}
              options={roleChoices(INVITE_ROLES, t)}
              placeholder={t("settings.members.role")}
              value={inviteRole}
            />
          </Field>
          <Button disabled={pending || !email.trim()} type="submit">
            {t("settings.members.invite")}
          </Button>
        </form>
      ) : null}
      {state ? (
        <p
          className={
            state.kind === "success"
              ? "text-muted-foreground text-xs/relaxed"
              : "text-destructive text-xs/relaxed"
          }
          role={state.kind === "success" ? "status" : "alert"}
        >
          {state.message}
        </p>
      ) : null}
      {loadError ? (
        <p className="text-destructive text-xs/relaxed" role="alert">
          {loadError}
        </p>
      ) : null}
      <ul className="divide-y divide-border border-y border-border">
        {props.data.members.map((row) => (
          <li
            className="flex items-center justify-between gap-3 py-2"
            data-testid="member-row"
            key={row.id}
          >
            <div className="flex min-w-0 items-center gap-2 text-xs/relaxed">
              <MemberAvatar member={row} size="default" />
              <div className="min-w-0">
                <p className="flex items-center gap-2">
                  <span className="truncate font-medium">{row.name}</span>
                  <AgentBadge member={row} />
                  {row.id === props.viewerId ? (
                    <Badge variant="outline">{t("settings.members.you")}</Badge>
                  ) : null}
                </p>
                <p className="mt-0.5 truncate text-muted-foreground">
                  {`${row.email} · ${t("settings.members.joinedAt")} ${formatDate(row.joinedAt)}`}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {canChangeRole(row) ? (
                <MemberRolePicker
                  disabled={pending}
                  onRole={handleRoleChange}
                  options={roleOptions}
                  row={row}
                />
              ) : (
                <Badge
                  title={
                    isLastOwner(row) ? t("errors.member.lastOwner") : undefined
                  }
                  variant="secondary"
                >
                  {t(roleKey(row.role))}
                </Badge>
              )}
              {canRemove(row) ? (
                <IconButton
                  disabled={pending}
                  label={t("settings.members.remove")}
                  onClick={() =>
                    void run(
                      () => removeMemberFn({ data: { userId: row.id } }),
                      "settings.members.removed",
                    )
                  }
                >
                  <UserXIcon />
                </IconButton>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {canAdminister ? (
        <>
          <h3 className="font-medium text-xs/relaxed">
            {t("settings.members.pendingTitle")}
          </h3>
          {props.data.invites.length > 0 ? (
            <ul className="divide-y divide-border border-y border-border">
              {props.data.invites.map((invite) => (
                <li
                  className="flex items-center justify-between gap-3 py-2"
                  data-testid="invite-row"
                  key={invite.id}
                >
                  <div className="min-w-0 text-xs/relaxed">
                    <p className="flex items-center gap-2">
                      <span className="truncate font-medium">
                        {invite.email}
                      </span>
                      <Badge variant="secondary">
                        {t(roleKey(invite.role))}
                      </Badge>
                      <Badge variant="outline">
                        {t("settings.members.pending")}
                      </Badge>
                    </p>
                    <p className="mt-0.5 truncate text-muted-foreground">
                      {invite.invitedBy ? (
                        <span>
                          {`${t("settings.members.invitedBy")} ${invite.invitedBy.name} · `}
                        </span>
                      ) : null}
                      {`${t("settings.members.expiresAt")} ${formatDate(invite.expiresAt)}`}
                    </p>
                  </div>
                  <IconButton
                    disabled={pending}
                    label={t("settings.members.revokeInvite")}
                    onClick={() =>
                      void run(
                        () => revokeInviteFn({ data: { inviteId: invite.id } }),
                        "settings.members.revoked",
                      )
                    }
                  >
                    <UserXIcon />
                  </IconButton>
                </li>
              ))}
            </ul>
          ) : !loadError ? (
            <p className="text-muted-foreground text-xs/relaxed">
              {t("settings.members.empty")}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
