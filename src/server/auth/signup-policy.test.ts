import { APIError } from "better-auth"
import { describe, expect, test } from "vitest"
import { inviteMember } from "@/server/commands/membership"
import { workspaceInvite } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { enforceSignupPolicy, resolveSignupPolicy } from "./signup-policy"

const now = new Date("2026-09-22T10:00:00Z")
const day = 24 * 60 * 60 * 1000

describe("resolveSignupPolicy", () => {
  test("an explicit AUTH_SIGNUP wins over ENV", () => {
    expect(resolveSignupPolicy({ AUTH_SIGNUP: "invite", ENV: "local" })).toBe(
      "invite",
    )
    expect(
      resolveSignupPolicy({ AUTH_SIGNUP: "open", ENV: "production" }),
    ).toBe("open")
  })

  test("defaults to open locally and invite anywhere else", () => {
    expect(resolveSignupPolicy({ ENV: "local" })).toBe("open")
    expect(resolveSignupPolicy({ ENV: "production" })).toBe("invite")
    expect(resolveSignupPolicy({})).toBe("invite")
  })

  test("refuses an unknown AUTH_SIGNUP naming the variable", () => {
    expect(() => resolveSignupPolicy({ AUTH_SIGNUP: "closed" })).toThrow(
      "AUTH_SIGNUP",
    )
  })
})

describe("enforceSignupPolicy", () => {
  test("open lets anyone through without touching invites", async () => {
    const db = createMemoryDb()
    await expect(
      enforceSignupPolicy(db, "stranger@cinzel.local", "open", now),
    ).resolves.toBeUndefined()
  })

  test("invite lets a pending invitee through, case-free", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await inviteMember(db, {
      actor,
      email: "guest@cinzel.local",
      now,
      role: "member",
    })
    await expect(
      enforceSignupPolicy(db, "Guest@cinzel.local", "invite", now),
    ).resolves.toBeUndefined()
  })

  test("invite refuses without a pending invite, carrying the i18n key", async () => {
    const db = createMemoryDb()
    await seedOwner(db, { now })
    const refusal = await enforceSignupPolicy(
      db,
      "stranger@cinzel.local",
      "invite",
      now,
    ).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(APIError)
    expect(refusal).toMatchObject({ message: "errors.auth.signupClosed" })
  })

  test("invite refuses an expired invite", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await inviteMember(db, {
      actor,
      email: "late@cinzel.local",
      now,
      role: "member",
    })
    const later = new Date(now.getTime() + 15 * day)
    await expect(
      enforceSignupPolicy(db, "late@cinzel.local", "invite", later),
    ).rejects.toMatchObject({ message: "errors.auth.signupClosed" })
  })

  test("refuses root@cinzel.local when signup is open", async () => {
    // Mutation captured: returning early on policy "open" lets anyone
    // register the break-glass address with a password.
    const db = createMemoryDb()
    await expect(
      enforceSignupPolicy(db, "Root@cinzel.local", "open", now),
    ).rejects.toMatchObject({ message: "errors.auth.signupClosed" })
    await expect(
      enforceSignupPolicy(db, "stranger@cinzel.local", "open", now),
    ).resolves.toBeUndefined()
    await expect(
      enforceSignupPolicy(db, "root@cinzel.local", "open", now, {
        allowRootUser: true,
      }),
    ).resolves.toBeUndefined()
  })

  test("refuses root@cinzel.local even with a pending invite", async () => {
    // Mutation captured: accepting a pending invite for this address lets a
    // workspace admin plant the break-glass user before the token is used.
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await db.insert(workspaceInvite).values({
      acceptedAt: null,
      acceptedByUserId: null,
      createdAt: now,
      email: "root@cinzel.local",
      expiresAt: new Date(now.getTime() + 14 * day),
      id: "invite-root",
      invitedByUserId: actor.userId,
      revokedAt: null,
      role: "admin",
      workspaceId: actor.workspaceId,
    })
    await expect(
      enforceSignupPolicy(db, "ROOT@cinzel.local", "invite", now),
    ).rejects.toMatchObject({ message: "errors.auth.signupClosed" })
  })

  test("invite lets root@cinzel.local through only when the caller allows it", async () => {
    const db = createMemoryDb()
    await seedOwner(db, { now })
    await expect(
      enforceSignupPolicy(db, "Root@cinzel.local", "invite", now, {
        allowRootUser: true,
      }),
    ).resolves.toBeUndefined()
    await expect(
      enforceSignupPolicy(db, "root@cinzel.local", "invite", now),
    ).rejects.toMatchObject({ message: "errors.auth.signupClosed" })
    await expect(
      enforceSignupPolicy(db, "stranger@cinzel.local", "invite", now, {
        allowRootUser: true,
      }),
    ).rejects.toMatchObject({ message: "errors.auth.signupClosed" })
  })

  test("invite refuses a revoked invite", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const invite = await inviteMember(db, {
      actor,
      email: "revoked@cinzel.local",
      now,
      role: "member",
    })
    const { revokeInvite } = await import("@/server/commands/membership")
    await revokeInvite(db, { actor, inviteId: invite.id, now })
    await expect(
      enforceSignupPolicy(db, "revoked@cinzel.local", "invite", now),
    ).rejects.toMatchObject({ message: "errors.auth.signupClosed" })
  })
})
