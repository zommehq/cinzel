import { and, eq, sql } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { assignIssue, createIssue } from "@/server/commands/issue"
import { listWorkspaceMembers } from "@/server/commands/workspace"
import { activityEvent, workspaceInvite } from "@/server/db/schema"
import {
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "../../mcp-tools"

// `invite_member` resolves the deployment env and the request locale through
// dynamic imports (the unit suite runs off the Cloudflare env provider, which
// the tool graph must not load statically): pin both here.
const envFixture = vi.hoisted(() => ({
  current: { APP_URL: "https://cinzel.example", ENV: "local" },
}))
vi.mock("@/server/env", () => ({ getEnv: () => envFixture.current }))
vi.mock("@/server/locale", () => ({
  resolveLocale: () => ({ explicit: false, locale: "en" }),
}))

function byId(id: string) {
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function agentOf(actor: WorkspaceActor, scopes: ApiScope[]): McpActor {
  return { ...actor, credentialId: "key_1", kind: "ai_agent", scopes }
}

const baseActor: WorkspaceActor = {
  email: "agent@cinzel.local",
  kind: "ai_agent",
  role: "owner",
  userId: "u_1",
  workspaceId: "w_1",
}

// The e-mail send reads the fixture and the global fetch per call: every
// test starts from the local no-op env, and no fetch stub leaks across.
beforeEach(() => {
  envFixture.current = { APP_URL: "https://cinzel.example", ENV: "local" }
})
afterEach(() => {
  vi.unstubAllGlobals()
})

async function seedWorkspace() {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  return { ...seeded, db, teamId: seeded.teamId }
}

describe("members tools", () => {
  test("members:read exposes only list_invites; members:write the four writes; scopes pin per tool", () => {
    expect(toolNamesForActor(agentOf(baseActor, ["members:read"]))).toEqual([
      "list_invites",
    ])
    expect(toolNamesForActor(agentOf(baseActor, ["members:write"]))).toEqual([
      "invite_member",
      "remove_member",
      "revoke_invite",
      "update_member_role",
    ])
    expect(
      toolNamesForActor(agentOf(baseActor, ["workspace:read"])).filter((name) =>
        [
          "invite_member",
          "list_invites",
          "remove_member",
          "revoke_invite",
          "update_member_role",
        ].includes(name),
      ),
    ).toEqual([])
    expect(byId("list_invites").scope).toBe("members:read")
    expect(byId("invite_member").scope).toBe("members:write")
    expect(byId("revoke_invite").scope).toBe("members:write")
    expect(byId("update_member_role").scope).toBe("members:write")
    expect(byId("remove_member").scope).toBe("members:write")
  })

  test("invite_member schemas: e-mail length mirrors the command, role is the closed invite enum, ids stay strict", () => {
    const invite = byId("invite_member").input
    expect(
      invite.safeParse({ email: "a@cinzel.local", role: "member" }).success,
    ).toBe(true)
    expect(
      invite.safeParse({ email: "a@cinzel.local", role: "owner" }).success,
    ).toBe(false)
    expect(
      invite.safeParse({
        email: "a@cinzel.local",
        role: "member",
        surprise: true,
      }).success,
    ).toBe(false)
    expect(
      invite.safeParse({ email: `a@${"x".repeat(251)}.local`, role: "member" })
        .success,
    ).toBe(false)
    expect(
      byId("revoke_invite").input.safeParse({ inviteId: "" }).success,
    ).toBe(false)
    expect(
      byId("update_member_role").input.safeParse({
        role: "superuser",
        userId: "u",
      }).success,
    ).toBe(false)
    expect(
      byId("update_member_role").input.safeParse({
        role: "admin",
        userId: "u",
      }).success,
    ).toBe(true)
    expect(byId("remove_member").input.safeParse({ userId: "u" }).success).toBe(
      true,
    )
  })

  test("invite_member writes a pending invite through inviteMember and lists it back with the ai_agent actor", async () => {
    const { actor, db, workspaceId } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write", "members:read"])
    const created = await runTool(
      byId("invite_member"),
      { actor: admin, db },
      {
        email: "  Ana.Silva@Cinzel.LOCAL ",
        role: "admin",
      },
    )
    expect(created.isError).toBeUndefined()
    const row = parseText(created) as Record<string, unknown>
    expect(row.email).toBe("ana.silva@cinzel.local")
    expect(row.role).toBe("admin")
    // The command defaults `now` to the real clock; the invite TTL is 14 days.
    expect(
      Math.abs(
        new Date(row.expiresAt as string).getTime() -
          (Date.now() + 14 * 86_400_000),
      ),
    ).toBeLessThan(60_000)
    expect(row.invitedByUserId).toBe(actor.userId)
    // Local env is a no-op send, reported as sent.
    expect(row.emailSent).toBe(true)

    const listed = await runTool(byId("list_invites"), { actor: admin, db }, {})
    expect(listed.isError).toBeUndefined()
    const items = (
      parseText(listed) as { items: Array<Record<string, unknown>> }
    ).items
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      email: "ana.silva@cinzel.local",
      role: "admin",
    })
    expect(items[0].invitedBy).toEqual({
      id: actor.userId,
      name: "Owner",
    })
    const events = await db
      .select({ actorKind: activityEvent.actorKind, type: activityEvent.type })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.workspaceId, workspaceId),
          eq(activityEvent.type, "invite.created"),
        ),
      )
    expect(events).toEqual([{ actorKind: "ai_agent", type: "invite.created" }])
  })

  test("invite_member reports the e-mail outcome: delivered true, failed false with the invite intact and no credential in the result", async () => {
    const { actor, db } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write", "members:read"])
    const cfEnv = {
      APP_URL: "https://cinzel.example",
      AUTH_EMAIL_FROM: "Cinzel <no-reply@example.com>",
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_EMAIL_API_TOKEN: "mcp-must-not-leak",
      ENV: "production",
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      envFixture.current = cfEnv
      const okFetch = vi.fn().mockResolvedValue({
        json: async () => ({ success: true }),
        ok: true,
        status: 200,
      })
      vi.stubGlobal("fetch", okFetch)
      const sent = await runTool(
        byId("invite_member"),
        { actor: admin, db },
        { email: "lia@cinzel.local", role: "member" },
      )
      expect(sent.isError).toBeUndefined()
      const sentRow = parseText(sent)
      expect(sentRow.emailSent).toBe(true)
      expect(sentRow.email).toBe("lia@cinzel.local")
      expect(okFetch).toHaveBeenCalledTimes(1)
      const [sentUrl, sentOptions] = okFetch.mock.calls[0] as [
        string,
        RequestInit,
      ]
      expect(sentUrl).toContain("/email/sending/send")
      const sentBody = JSON.parse(sentOptions.body as string) as Record<
        string,
        string
      >
      expect(sentBody.to).toBe("lia@cinzel.local")
      expect(sentBody.html).toContain("https://cinzel.example/sign-up")
      expect(JSON.stringify(sentRow)).not.toContain("mcp-must-not-leak")

      const failFetch = vi.fn().mockResolvedValue({
        json: async () => ({ success: false, errors: [{ code: 9109 }] }),
        ok: false,
        status: 403,
      })
      vi.stubGlobal("fetch", failFetch)
      const failed = await runTool(
        byId("invite_member"),
        { actor: admin, db },
        { email: "mia@cinzel.local", role: "member" },
      )
      expect(failed.isError).toBeUndefined()
      const failedRow = parseText(failed)
      expect(failedRow.emailSent).toBe(false)
      expect(JSON.stringify(failedRow)).not.toContain("mcp-must-not-leak")

      // The failed send did not undo the invite: both rows are pending.
      const listed = await runTool(
        byId("list_invites"),
        { actor: admin, db },
        {},
      )
      const items = (
        parseText(listed) as { items: Array<Record<string, unknown>> }
      ).items
      expect(items.map((row) => row.email)).toEqual([
        "lia@cinzel.local",
        "mia@cinzel.local",
      ])
    } finally {
      spy.mockRestore()
    }
  })

  test("invite_member survives a claim storage failure: the invite stands with emailSent: false, nothing is sent and the log leaks nothing", async () => {
    const { actor, db } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write"])
    const cfEnv = {
      APP_URL: "https://cinzel.example",
      AUTH_EMAIL_FROM: "Cinzel <no-reply@example.com>",
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      CLOUDFLARE_EMAIL_API_TOKEN: "claim-fault-token",
      ENV: "production",
    }
    const fetchImpl = vi.fn().mockResolvedValue({
      json: async () => ({ success: true }),
      ok: true,
      status: 200,
    })
    vi.stubGlobal("fetch", fetchImpl)
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      envFixture.current = cfEnv
      // Refuse the throttle reservation's INSERT: the claim fails after the
      // invite row is persisted by the real command.
      await db.run(
        sql.raw(
          "CREATE TRIGGER reject_invite_claim BEFORE INSERT ON otp_send_throttle BEGIN SELECT RAISE(ABORT, 'synthetic throttle fault'); END",
        ),
      )
      const result = await runTool(
        byId("invite_member"),
        { actor: admin, db },
        { email: "claim-fixture@cinzel.local", role: "member" },
      )
      expect(result.isError).toBeUndefined()
      const row = parseText(result) as Record<string, unknown>
      expect(row.email).toBe("claim-fixture@cinzel.local")
      expect(row.emailSent).toBe(false)
      expect(fetchImpl).not.toHaveBeenCalled()
      const invites = await db.select().from(workspaceInvite)
      expect(invites).toHaveLength(1)
      expect(invites[0].revokedAt).toBeNull()
      expect(invites[0].acceptedAt).toBeNull()
      // The fault text is the trigger's own; the log stays a fixed message
      // without the recipient address or the credential.
      expect(spy).toHaveBeenCalledTimes(1)
      const logged = spy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n")
      expect(logged).toBe("invite email delivery failed")
      expect(logged).not.toContain("claim-fixture@cinzel.local")
      expect(logged).not.toContain("claim-fault-token")
    } finally {
      spy.mockRestore()
    }
  })

  test("invite_member refuses what the command refuses: bad e-mail, reserved root, existing member and the role the schema already blocks", async () => {
    const { actor, db, workspaceId } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write"])
    const badEmail = await runTool(
      byId("invite_member"),
      { actor: admin, db },
      {
        email: "not-an-email",
        role: "member",
      },
    )
    expect(badEmail.isError).toBe(true)
    expect(parseText(badEmail)).toEqual({
      code: "VALIDATION",
      key: "errors.invite.emailInvalid",
    })
    const reserved = await runTool(
      byId("invite_member"),
      { actor: admin, db },
      {
        email: "root@cinzel.local",
        role: "member",
      },
    )
    expect(parseText(reserved)).toEqual({
      code: "VALIDATION",
      key: "errors.invite.emailReserved",
    })
    const member = await seedMember(db, {
      email: "ana@cinzel.local",
      role: "member",
      workspaceId,
    })
    const already = await runTool(
      byId("invite_member"),
      { actor: admin, db },
      {
        email: "ana@cinzel.local",
        role: "member",
      },
    )
    expect(parseText(already)).toEqual({
      code: "VALIDATION",
      key: "errors.invite.alreadyMember",
    })
    // The schema itself refuses a role the command would not accept.
    expect(
      byId("invite_member").input.safeParse({
        email: member.email,
        role: "owner",
      }).success,
    ).toBe(false)
  })

  test("a member key is FORBIDDEN from every member tool; the owner guard stays in the command", async () => {
    const { actor, db, workspaceId } = await seedWorkspace()
    const member = await seedMember(db, { role: "member", workspaceId })
    const memberAgent = agentOf(member.actor, ["members:read", "members:write"])
    const list = await runTool(
      byId("list_invites"),
      { actor: memberAgent, db },
      {},
    )
    expect(list.isError).toBe(true)
    expect(parseText(list)).toMatchObject({ code: "FORBIDDEN" })
    for (const [id, input] of [
      ["invite_member", { email: "x@cinzel.local", role: "member" }],
      ["revoke_invite", { inviteId: "i" }],
      ["update_member_role", { role: "admin", userId: member.userId }],
      ["remove_member", { userId: actor.userId }],
    ] as const) {
      const denied = await runTool(byId(id), { actor: memberAgent, db }, input)
      expect(denied.isError).toBe(true)
      expect(parseText(denied)).toMatchObject({ code: "FORBIDDEN" })
    }
    // Owner guard: an admin key cannot grant the owner role — the command
    // refuses it before any write; the tool only forwards the refusal.
    const seededAdmin = await seedMember(db, { role: "admin", workspaceId })
    const admin = agentOf(seededAdmin.actor, ["members:write"])
    const promotion = await runTool(
      byId("update_member_role"),
      { actor: admin, db },
      { role: "owner", userId: member.userId },
    )
    expect(promotion.isError).toBe(true)
    expect(parseText(promotion)).toEqual({
      code: "FORBIDDEN",
      key: "errors.member.cannotChangeOwner",
    })
    const stillMember = await listWorkspaceMembers(db, admin)
    expect(stillMember.find((row) => row.id === member.userId)?.role).toBe(
      "member",
    )
  })

  test("revoke_invite revokes through the command, is idempotent and stays workspace-scoped", async () => {
    const { actor, db } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write", "members:read"])
    const created = await runTool(
      byId("invite_member"),
      { actor: admin, db },
      {
        email: "ana@cinzel.local",
        role: "member",
      },
    )
    expect(created.isError).toBeUndefined()
    const inviteId = (parseText(created) as { id: string }).id
    const revoked = await runTool(
      byId("revoke_invite"),
      { actor: admin, db },
      {
        inviteId,
      },
    )
    expect(revoked.isError).toBeUndefined()
    expect(parseText(revoked)).toMatchObject({ email: "ana@cinzel.local" })
    expect(
      (parseText(revoked) as { revokedAt: unknown }).revokedAt,
    ).not.toBeNull()
    // Second call: the row is already revoked, the command returns it as-is.
    const again = await runTool(
      byId("revoke_invite"),
      { actor: admin, db },
      {
        inviteId,
      },
    )
    expect(again.isError).toBeUndefined()
    const listed = await runTool(byId("list_invites"), { actor: admin, db }, {})
    expect((parseText(listed) as { items: unknown[] }).items).toEqual([])
    // Control: a real pending invite of another workspace is NOT_FOUND for
    // this key and stays pending in its own workspace.
    const other = await seedOwner(db)
    const otherAdmin = agentOf(other.actor, ["members:write"])
    const otherInvite = await runTool(
      byId("invite_member"),
      { actor: otherAdmin, db },
      { email: "bia@cinzel.local", role: "member" },
    )
    expect(otherInvite.isError).toBeUndefined()
    const foreignInviteId = (parseText(otherInvite) as { id: string }).id
    const foreign = await runTool(
      byId("revoke_invite"),
      { actor: admin, db },
      {
        inviteId: foreignInviteId,
      },
    )
    expect(foreign.isError).toBe(true)
    expect(parseText(foreign)).toEqual({
      code: "NOT_FOUND",
      key: "errors.invite.notFound",
    })
    const [stillPending] = await db
      .select({ revokedAt: workspaceInvite.revokedAt })
      .from(workspaceInvite)
      .where(eq(workspaceInvite.id, foreignInviteId))
    expect(stillPending?.revokedAt).toBeNull()
  })

  test("update_member_role and remove_member write through the commands, scoped to the workspace", async () => {
    const { actor, db, teamId, workspaceId } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write"])
    const member = await seedMember(db, { role: "member", workspaceId })
    const outsider = await seedOutsider(db)

    // Foreign user id: NOT_FOUND before any write.
    const foreign = await runTool(
      byId("update_member_role"),
      { actor: admin, db },
      { role: "admin", userId: outsider.userId },
    )
    expect(foreign.isError).toBe(true)
    expect(parseText(foreign)).toEqual({
      code: "NOT_FOUND",
      key: "errors.member.notFound",
    })

    const promoted = await runTool(
      byId("update_member_role"),
      { actor: admin, db },
      { role: "admin", userId: member.userId },
    )
    expect(promoted.isError).toBeUndefined()
    expect(parseText(promoted)).toEqual({
      role: "admin",
      userId: member.userId,
    })
    const events = await db
      .select({ actorKind: activityEvent.actorKind, type: activityEvent.type })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.workspaceId, workspaceId),
          eq(activityEvent.type, "member.role_changed"),
        ),
      )
    expect(events).toEqual([
      { actorKind: "ai_agent", type: "member.role_changed" },
    ])

    // The promoted member holds an assigned issue: removing them hands it back.
    const held = await createIssue(db, {
      actor: admin,
      teamId,
      title: "Held issue",
    })
    await assignIssue(db, {
      actor: admin,
      assigneeUserId: member.userId,
      issueId: held.id,
    })
    const removed = await runTool(
      byId("remove_member"),
      { actor: admin, db },
      {
        userId: member.userId,
      },
    )
    expect(removed.isError).toBeUndefined()
    expect(parseText(removed)).toEqual({
      unassignedIssueIds: [held.id],
      userId: member.userId,
    })
    const gone = await runTool(
      byId("remove_member"),
      { actor: admin, db },
      {
        userId: member.userId,
      },
    )
    expect(gone.isError).toBe(true)
    expect(parseText(gone)).toMatchObject({ code: "NOT_FOUND" })

    // Self-removal is refused by the command with its own key.
    const self = await runTool(
      byId("remove_member"),
      { actor: admin, db },
      {
        userId: actor.userId,
      },
    )
    expect(parseText(self)).toEqual({
      code: "VALIDATION",
      key: "errors.member.selfRemove",
    })
  })

  test("an expired invite never shows in list_invites", async () => {
    const { actor, db, workspaceId } = await seedWorkspace()
    const admin = agentOf(actor, ["members:write", "members:read"])
    await db.insert(workspaceInvite).values({
      acceptedAt: null,
      acceptedByUserId: null,
      createdAt: new Date("2026-09-01T00:00:00Z"),
      email: "stale@cinzel.local",
      expiresAt: new Date("2026-09-15T00:00:00Z"),
      id: "inv_stale",
      invitedByUserId: actor.userId,
      revokedAt: null,
      role: "member",
      workspaceId,
    })
    const open = await runTool(
      byId("invite_member"),
      { actor: admin, db },
      {
        email: "fresh@cinzel.local",
        role: "member",
      },
    )
    expect(open.isError).toBeUndefined()
    const listed = await runTool(byId("list_invites"), { actor: admin, db }, {})
    const items = (
      parseText(listed) as { items: Array<Record<string, unknown>> }
    ).items
    expect(items.map((row) => row.email)).toEqual(["fresh@cinzel.local"])
  })
})
