import * as z from "zod"
import { fallbackLocale, type Locale } from "@/lib/i18n/locales"
import { workspaceRoles } from "@/lib/roles"
import { sendInviteEmail } from "@/server/auth/invite-email"
import {
  inviteMember,
  inviteRoles,
  listInvites,
  removeMember,
  revokeInvite,
  updateMemberRole,
} from "@/server/commands/membership"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

/**
 * The e-mail `validateInviteEmail` measures: trimmed, at most 254 characters.
 * The shape check and the reserved root address stay in the command, whose
 * `errors.invite.*` keys the caller reacts to.
 */
const inviteEmailInput = z.string().trim().min(1).max(254)

/**
 * The inviter's request locale for the invite e-mail: readable from the MCP
 * request when it carries one, the fallback otherwise — the same tolerance
 * `createAuth` gives its locale.
 */
async function inviteLocale(): Promise<Locale> {
  try {
    const { resolveLocale } = await import("@/server/locale")
    return resolveLocale().locale
  } catch {
    return fallbackLocale
  }
}

/** Tools of the `members` area (registration order inside the area). */
export const MEMBERS_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the pending, unexpired invites of the workspace, oldest first: { items: [{ id, email, role, invitedBy { id, name } or null, createdAt, expiresAt }] }. Accepted, revoked and expired invites are not listed. A pending invite is what lets that e-mail join the workspace when its owner signs in with a verified address; invite_member creates them and the ids feed revoke_invite. Read-only. Owner or admin only (FORBIDDEN errors.workspace.forbidden).",
    id: "list_invites",
    input: emptyInput,
    run: async ({ actor, db }) => ({ items: await listInvites(db, actor) }),
    scope: "members:read",
    title: "List invites",
  }),
  tool({
    description:
      "Creates a pending workspace invite (valid 14 days) for an e-mail address with the role admin or member and returns the invite row (id, email lower-cased, role, expiresAt, invitedByUserId) plus `emailSent`. It mails the invited person, in the caller's request locale, who invited them, to which workspace, with which role, the expiry and one link to the app's sign-up page (no address, token or invite id in the URL). The send is throttled per address (60 s cooldown, 10 per UTC day); a throttled or failed send still creates the invite and reports `emailSent: false`. The invite lets that person join when they sign up with the address; an expired pending invite for it is replaced. Owner or admin only (FORBIDDEN errors.workspace.forbidden). Errors (VALIDATION): errors.invite.alreadyMember (the address is already a member), errors.invite.alreadyInvited (an unexpired invite is pending: revoke_invite it first to resend), errors.invite.emailInvalid, errors.invite.emailReserved. Invite ids feed revoke_invite.",
    id: "invite_member",
    input: z
      .object({
        email: inviteEmailInput.describe(
          "E-mail address to invite, trimmed and lower-cased, at most 254 characters; must not belong to a current member",
        ),
        role: z
          .enum(inviteRoles)
          .describe(
            "Role granted on joining: admin (manages members, teams, webhooks and settings) or member (reads and writes work items). Owner cannot be invited: promote with update_member_role after joining",
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) => {
      const invite = await inviteMember(db, {
        actor,
        email: input.email,
        role: input.role,
      })
      // Dynamic import: the catalog's load-time surface must not pull the
      // transport env module (it needs the runtime provider).
      const { getEnv } = await import("@/server/env")
      const { emailSent } = await sendInviteEmail(db, getEnv(), {
        actor,
        invite,
        locale: await inviteLocale(),
      })
      return { ...invite, emailSent }
    },
    scope: "members:write",
    title: "Invite member",
  }),
  tool({
    description:
      "Revokes a pending invite so the e-mail can no longer join with it, and returns the invite row with revokedAt set. Calling it twice is a no-op that returns the already-revoked row. Invite ids come from list_invites (or invite_member). Owner or admin only (FORBIDDEN errors.workspace.forbidden). NOT_FOUND errors.invite.notFound: the id is not in this workspace or the invite was already accepted (the person is a member: use remove_member).",
    id: "revoke_invite",
    input: z
      .object({
        inviteId: z
          .string()
          .min(1)
          .describe("Invite id from list_invites or invite_member"),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      revokeInvite(db, { actor, inviteId: input.inviteId }),
    scope: "members:write",
    title: "Revoke invite",
  }),
  tool({
    description:
      "Changes a workspace member's role and returns { userId, role }; setting the role the member already has is a no-op. Owners and admins may change roles, but only an owner may grant or remove the owner role, and the last owner can never be demoted. Member user ids come from get_workspace. Errors: FORBIDDEN errors.workspace.forbidden (caller is a member), errors.member.cannotChangeOwner (an admin touching ownership), errors.member.lastOwner (promote another owner first); NOT_FOUND errors.member.notFound (user is not a member of this workspace).",
    id: "update_member_role",
    input: z
      .object({
        role: z
          .enum(workspaceRoles)
          .describe(
            "New role: owner (full control, including ownership), admin (manages members, teams, webhooks and settings) or member (reads and writes work items)",
          ),
        userId: z
          .string()
          .min(1)
          .describe("Member user id from get_workspace members"),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      updateMemberRole(db, { actor, role: input.role, userId: input.userId }),
    scope: "members:write",
    title: "Update member role",
  }),
  tool({
    description:
      "Removes a member from the caller's workspace, unassigning every non-trashed issue they hold (one activity event per unassignment), and returns the removed user id plus the ids of the unassigned issues. The user account, their comments and activity stay. Member user ids come from get_workspace. Errors: VALIDATION errors.member.selfRemove (the caller cannot remove themselves); FORBIDDEN errors.workspace.forbidden (caller is a member), errors.member.cannotChangeOwner (only an owner may remove an owner), errors.member.lastOwner; NOT_FOUND errors.member.notFound.",
    id: "remove_member",
    input: z
      .object({
        userId: z
          .string()
          .min(1)
          .describe(
            "User id of the member to remove, from get_workspace members; not the caller's own id",
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      removeMember(db, { actor, userId: input.userId }),
    scope: "members:write",
    title: "Remove member",
  }),
]
