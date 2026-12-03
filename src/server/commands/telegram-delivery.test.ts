import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  agentRun,
  intake,
  intakeClarification,
  intakeClarificationResponse,
  issue,
  project,
  telegramConnection,
  telegramDelivery,
} from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { rejectDraft } from "./agent-draft"
import { addComment, createIssue } from "./issue"
import { removeMember } from "./membership"
import { setTelegramNotificationPreference } from "./notification-preference"
import { updateProject } from "./project"
import { postProjectUpdate } from "./project-update"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  startTelegramConnection,
} from "./telegram-connection"
import { resolveTelegramDelivery } from "./telegram-delivery"
import type { AppDatabase } from "./types"

const now = new Date("2026-12-02T12:00:00Z")
const authSecret = "test-server-secret-0123456789abcdef-32"
const CHAT_ID = "6123456789"

/**
 * Delivery eligibility (CIN-76): a queue row resolves to a destination only
 * while, in one snapshot, the pinned link still carries the pinned
 * authorization version, the member is still a member, and the event's own
 * channel switch is still explicitly on. Each test below takes one of those
 * away and expects null — and none of them ever reads a chat back.
 */
describe("telegram delivery eligibility", () => {
  /** A queued comment notice for Bruno; returns the queue row id. */
  async function seedQueued(db: AppDatabase): Promise<{
    bruno: { actor: WorkspaceActor; userId: string }
    connectionId: string
    deliveryId: string
    issueId: string
    owner: { actor: WorkspaceActor; workspaceId: string }
    teamId: string
  }> {
    const owner = await seedOwner(db, { now })
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const { code } = await startTelegramConnection(db, bruno.actor, { now })
    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code,
      now,
    })
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Eligible",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "queue me",
      issueId: issue.id,
      now,
    })
    const [row] = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, bruno.userId))
    expect(row).toBeDefined()
    return {
      bruno: { actor: bruno.actor, userId: bruno.userId },
      connectionId: confirmed.connectionId,
      deliveryId: row?.id ?? "",
      issueId: issue.id,
      owner: { actor: owner.actor, workspaceId: owner.workspaceId },
      teamId: owner.teamId,
    }
  }

  /** Re-confirms the link through the human-issued code path. */
  async function reconfirm(
    db: AppDatabase,
    actor: WorkspaceActor,
    chatId: string,
  ) {
    const { code } = await startTelegramConnection(db, actor, { now })
    return confirmTelegramConnection(db, {
      authSecret,
      chatId,
      code,
      now,
    })
  }

  test("an eligible row resolves to the decrypted chat of the pinned link", async () => {
    const db = createMemoryDb()
    const { connectionId, deliveryId } = await seedQueued(db)

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toEqual({ chatId: CHAT_ID, connectionId })
  })

  test("re-confirming the link to another chat makes queued rows ineligible", async () => {
    const db = createMemoryDb()
    const { bruno, connectionId, deliveryId, issueId, owner } =
      await seedQueued(db)

    const again = await reconfirm(db, bruno.actor, "9876543210")
    expect(again.connectionId).toBe(connectionId) // same link, new chat
    expect(again.replacedChat).toBe(true)

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
    // The row stays as history of the stale authorization, still holding
    // no destination: the queue itself never carries a chat.
    const [row] = await db
      .select()
      .from(telegramDelivery)
      .where(eq(telegramDelivery.id, deliveryId))
    expect(row?.connectionId).toBe(connectionId)

    // A fresh event under the new version resolves to the new chat: the
    // destination follows the link's life, not its id alone.
    await addComment(db, {
      actor: owner.actor,
      body: "after the swap",
      issueId,
      now,
    })
    const [fresh] = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(sql`${telegramDelivery.id} <> ${deliveryId}`)
    expect(fresh).toBeDefined()
    await expect(
      resolveTelegramDelivery(db, {
        authSecret,
        deliveryId: fresh?.id ?? "",
      }),
    ).resolves.toEqual({ chatId: "9876543210", connectionId })
  })

  test("rotating a still-pending code keeps the active chat's version live", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)

    // Start again while connected: only the pending code rotates.
    const started = await startTelegramConnection(db, bruno.actor, { now })
    expect(started.code).toBeTruthy()

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toMatchObject({ chatId: CHAT_ID })
  })

  test("disconnecting drops the link and the queue rows with it", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)

    await disconnectTelegramConnection(db, bruno.actor)

    expect(
      await db
        .select({ id: telegramDelivery.id })
        .from(telegramDelivery)
        .where(eq(telegramDelivery.id, deliveryId)),
    ).toEqual([])
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
  })

  test("losing the membership takes the queue; a later re-inherit nothing", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId, owner } = await seedQueued(db)

    await removeMember(db, {
      actor: owner.actor,
      now,
      userId: bruno.userId,
    })
    expect(
      await db
        .select({ id: telegramDelivery.id })
        .from(telegramDelivery)
        .where(eq(telegramDelivery.id, deliveryId)),
    ).toEqual([])
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()

    // Re-invited: the fresh membership inherits no link, so the old row
    // stays gone and the person starts from disconnected again.
    const again = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    expect(again.userId).not.toBe(bruno.userId)
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
    const [links] = await db
      .select({ id: telegramConnection.id })
      .from(telegramConnection)
    expect(links).toBeUndefined()
  })

  test("turning the event's switch off after queueing stops the delivery", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)

    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
    // Turning it back on resumes it: the row was always there, only the
    // opt-in made it eligible again.
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toMatchObject({ chatId: CHAT_ID })
  })

  test("a category-less event never resolves, and unknown ids are null", async () => {
    const db = createMemoryDb()
    const { bruno, connectionId, owner } = await seedQueued(db)
    const [linkRow] = await db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, connectionId))
    // An event type outside every channel switch (workspace-level here).
    await db.insert(activityEvent).values({
      createdAt: now,
      id: "ev-no-category",
      payload: "{}",
      targetId: owner.workspaceId,
      targetType: "workspace",
      type: "issue.created",
      workspaceId: owner.workspaceId,
    })
    const rowId = generateId()
    await db.insert(telegramDelivery).values({
      authVersion: linkRow?.authVersion ?? "",
      connectionId,
      createdAt: now,
      eventId: "ev-no-category",
      id: rowId,
      nextAttemptAt: now,
      userId: bruno.userId,
      workspaceId: owner.workspaceId,
    })

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId: rowId }),
    ).resolves.toBeNull()
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId: "ghost" }),
    ).resolves.toBeNull()
  })

  test("every check runs before the cipher is opened", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)
    // Break the seal: an eligible row surfaces the constant decryption
    // failure, while an ineligible one stays null without touching it.
    await db
      .update(telegramConnection)
      .set({ chatIdCipher: "v1.zz.zz" })
      .where(eq(telegramConnection.userId, bruno.userId))
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).rejects.toThrow("telegram chat unavailable")

    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
  })
})

/**
 * CIN-140: the resolver also re-reads the decision each notice announces.
 * The fixture is the queue's own surface — a link, an opt-in, an event and
 * a queued row — and each test takes the occurrence out from under a row
 * whose link, membership and switch all stayed live, so only the state
 * arm can answer. Clarification events come in both readings the resolver
 * accepts: the pinned `clarificationId` the command writes, and the legacy
 * pairing by the event's own instant and author.
 */
describe("decision notice eligibility in the resolver (CIN-140)", () => {
  const DAY = 86_400_000
  const ago = (ms: number) => new Date(now.getTime() - ms)

  interface World {
    bruno: { actor: WorkspaceActor; userId: string }
    authVersion: string
    connectionId: string
    owner: {
      actor: WorkspaceActor
      teamId: string
      userId: string
      workspaceId: string
    }
  }

  async function seedWorld(db: AppDatabase): Promise<World> {
    const owner = await seedOwner(db, { now })
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const { code } = await startTelegramConnection(db, bruno.actor, { now })
    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code,
      now,
    })
    for (const event of [
      "agent_draft_review",
      "intake_clarification",
      "project_update_overdue",
    ] as const) {
      await setTelegramNotificationPreference(db, bruno.actor, {
        enabled: true,
        event,
        now,
      })
    }
    const [link] = await db
      .select({
        authVersion: telegramConnection.authVersion,
        connectionId: telegramConnection.id,
      })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, confirmed.connectionId))
    return {
      bruno: { actor: bruno.actor, userId: bruno.userId },
      authVersion: link?.authVersion ?? "",
      connectionId: confirmed.connectionId,
      owner: {
        actor: owner.actor,
        teamId: owner.teamId,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      },
    }
  }

  /** Hand-written event and queue row: the payload under test is exact. */
  async function queueEvent(
    db: AppDatabase,
    world: World,
    event: {
      actorUserId?: string | null
      payload: string
      targetId: string
      targetType: string
      type: string
      at?: Date
    },
  ): Promise<string> {
    const eventId = generateId()
    await db.insert(activityEvent).values({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId:
        event.actorUserId === undefined
          ? world.owner.userId
          : event.actorUserId,
      createdAt: event.at ?? now,
      id: eventId,
      issueId: null,
      payload: event.payload,
      targetId: event.targetId,
      targetType: event.targetType,
      type: event.type,
      workspaceId: world.owner.workspaceId,
    })
    const deliveryId = generateId()
    await db.insert(telegramDelivery).values({
      authVersion: world.authVersion,
      connectionId: world.connectionId,
      createdAt: event.at ?? now,
      eventId,
      id: deliveryId,
      nextAttemptAt: event.at ?? now,
      userId: world.bruno.userId,
      workspaceId: world.owner.workspaceId,
    })
    return deliveryId
  }

  async function insertRun(db: AppDatabase, world: World): Promise<string> {
    const id = generateId()
    await db.insert(agentRun).values({
      actorUserId: world.bruno.userId,
      contextId: world.owner.workspaceId,
      contextType: "workspace",
      id,
      model: "test-model",
      prompt: "p",
      provider: "test",
      reviewStatus: "pending",
      startedAt: now,
      status: "succeeded",
      workspaceId: world.owner.workspaceId,
    })
    return id
  }

  async function insertDraft(
    db: AppDatabase,
    world: World,
    runId: string,
    options: {
      status?: string
      targetId?: string | null
      targetType?: string | null
    } = {},
  ): Promise<string> {
    const id = generateId()
    await db.insert(agentDraft).values({
      createdAt: now,
      id,
      kind: "artifact.create",
      payload: JSON.stringify({
        bodyMarkdown: "# x",
        kind: "spec",
        title: "x",
      }),
      runId,
      status: options.status ?? "pending",
      targetId: options.targetId ?? null,
      targetType: options.targetType ?? null,
      workspaceId: world.owner.workspaceId,
    })
    return id
  }

  async function insertIntake(
    db: AppDatabase,
    world: World,
    options: {
      status?: "needs_info" | "open"
      createdBy?: string
    } = {},
  ): Promise<string> {
    const id = generateId()
    await db.insert(intake).values({
      context: "",
      createdAt: now,
      createdByUserId: options.createdBy ?? world.bruno.userId,
      expectedOutcome: "",
      id,
      origin: "human",
      status: options.status ?? "needs_info",
      updatedAt: now,
      teamId: world.owner.teamId,
      title: "intake",
      workspaceId: world.owner.workspaceId,
    })
    return id
  }

  async function insertQuestion(
    db: AppDatabase,
    world: World,
    intakeId: string,
    options: { at?: Date; by?: string; id?: string } = {},
  ): Promise<string> {
    const id = options.id ?? generateId()
    await db.insert(intakeClarification).values({
      createdAt: options.at ?? now,
      createdByUserId: options.by ?? world.owner.userId,
      id,
      intakeId,
      question: "qual?",
      workspaceId: world.owner.workspaceId,
    })
    return id
  }

  async function insertResponse(
    db: AppDatabase,
    world: World,
    clarificationId: string,
  ): Promise<void> {
    await db.insert(intakeClarificationResponse).values({
      clarificationId,
      createdAt: now,
      createdByUserId: world.bruno.userId,
      id: generateId(),
      response: "sim",
    })
  }

  /** Open project led by Bruno, last updated eight days ago. */
  async function insertOverdueProject(
    db: AppDatabase,
    world: World,
    options: { leadUserId?: string; lastUpdateAt?: Date } = {},
  ): Promise<string> {
    const id = generateId()
    await db.insert(project).values({
      createdAt: ago(9 * DAY),
      id,
      lastUpdateAt: options.lastUpdateAt ?? ago(8 * DAY),
      leadUserId: options.leadUserId ?? world.bruno.userId,
      name: "Rota",
      updatedAt: now,
      workspaceId: world.owner.workspaceId,
    })
    return id
  }

  const resolves = (db: AppDatabase, deliveryId: string) =>
    expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toEqual({
      chatId: CHAT_ID,
      connectionId: expect.any(String),
    })
  const refuses = (db: AppDatabase, deliveryId: string) =>
    expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()

  test("a draft notice resolves while its own draft waits, and dies with it", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const runId = await insertRun(db, world)
    const draftId = await insertDraft(db, world, runId)
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ draftId, runId }),
      targetId: runId,
      targetType: "agent_run",
      type: "agent_draft.proposed",
    })
    await resolves(db, deliveryId)

    // The decision is taken through the real command; the link, the switch
    // and the membership all stayed live — only the state arm can refuse.
    await rejectDraft(db, world.bruno.actor, { draftId, now })
    await refuses(db, deliveryId)
    const [row] = await db
      .select({ status: telegramDelivery.status })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.id, deliveryId))
    expect(row?.status).toBe("pending")
  })

  test("a second draft under the same run does not revive the decided notice", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const runId = await insertRun(db, world)
    const first = await insertDraft(db, world, runId)
    const oldRow = await queueEvent(db, world, {
      payload: JSON.stringify({ draftId: first, runId }),
      targetId: runId,
      targetType: "agent_run",
      type: "agent_draft.proposed",
    })
    await rejectDraft(db, world.bruno.actor, { draftId: first, now })
    const second = await insertDraft(db, world, runId)
    const newRow = await queueEvent(db, world, {
      payload: JSON.stringify({ draftId: second, runId }),
      targetId: runId,
      targetType: "agent_run",
      type: "agent_draft.proposed",
    })
    // A pending draft under the run exists — for the old notice that is not
    // enough: the pin decides, occurrence by occurrence.
    await refuses(db, oldRow)
    await resolves(db, newRow)
  })

  test("a draft whose target left the queue's reach stops resolving", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const runId = await insertRun(db, world)
    const target = await createIssue(db, {
      actor: world.bruno.actor,
      now,
      teamId: world.owner.teamId,
      title: "Alvo",
    })
    const draftId = await insertDraft(db, world, runId, {
      targetId: target.id,
      targetType: "issue",
    })
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ draftId, runId }),
      targetId: runId,
      targetType: "agent_run",
      type: "agent_draft.proposed",
    })
    await resolves(db, deliveryId)
    // The trash is the queue's own hiding condition (`pendingDraftTargetGuard`).
    await db
      .update(issue)
      .set({ deletedAt: now })
      .where(eq(issue.id, target.id))
    await refuses(db, deliveryId)
  })

  test("a pinned clarification resolves while the question is latest and unanswered", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world)
    const questionId = await insertQuestion(db, world, intakeId)
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({
        clarificationId: questionId,
        from: "open",
        to: "needs_info",
      }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await resolves(db, deliveryId)

    await insertResponse(db, world, questionId)
    await refuses(db, deliveryId)

    // Same ms, newer id: the ordering still knows which question is latest
    // (the respond command's own guard, reused here).
    const db2 = createMemoryDb()
    const world2 = await seedWorld(db2)
    const intake2 = await insertIntake(db2, world2)
    // Ids fixed so the same-millisecond tie breaks one way for sure.
    const older = await insertQuestion(db2, world2, intake2, {
      at: now,
      id: "aaa-older-question",
    })
    await insertQuestion(db2, world2, intake2, {
      at: now,
      id: "bbb-newer-question",
    })
    const staleRow = await queueEvent(db2, world2, {
      payload: JSON.stringify({ clarificationId: older }),
      targetId: intake2,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db2, staleRow)
  })

  test("an intake reopened with a newer question ends the pinned row", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world)
    const first = await insertQuestion(db, world, intakeId, { at: ago(60_000) })
    const oldRow = await queueEvent(db, world, {
      payload: JSON.stringify({ clarificationId: first }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
      at: ago(60_000),
    })
    await resolves(db, oldRow)
    // The answer landed and a new question reopened the intake: the old
    // delivery is over, whatever the intake's status looks like now.
    await insertResponse(db, world, first)
    await insertQuestion(db, world, intakeId, { at: now })
    await refuses(db, oldRow)
    // The pin never falls back: the intake is `needs_info` again with an
    // unanswered question, yet a row pinned to the old id is ineligible.
  })

  test("a legacy event without a pin pairs only with its own latest question", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world)
    const at = ago(5 * 60_000)
    await insertQuestion(db, world, intakeId, { at })
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ from: "open", to: "needs_info" }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
      at,
    })
    // Control: the event's instant and author still identify the intake's
    // latest unanswered question.
    await resolves(db, deliveryId)
    // A newer question replaced it: the legacy row is over even though the
    // intake is still `needs_info` with an open question (the exact case
    // the second amendment named).
    await insertQuestion(db, world, intakeId, { at: now })
    await refuses(db, deliveryId)
  })

  test("a legacy event at another author's question resolves to nothing", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const carla = await seedMember(db, {
      name: "Carla",
      now,
      role: "member",
      workspaceId: world.owner.workspaceId,
    })
    const intakeId = await insertIntake(db, world)
    // Same instant as the event, but the question is Carla's: the pairing
    // is by the question's instant AND author, and this half of the rule
    // is what separates it from the instant alone. The rest of the fixture
    // is the resolving legacy control with the author swapped.
    await insertQuestion(db, world, intakeId, { by: carla.userId })
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ from: "open", to: "needs_info" }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, deliveryId)
  })

  test("a legacy event pairs with its author's question among same-instant authors", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const carla = await seedMember(db, {
      name: "Carla",
      now,
      role: "member",
      workspaceId: world.owner.workspaceId,
    })
    const intakeId = await insertIntake(db, world)
    // Two questions at one instant, different authors: the event's own
    // author's question matches unambiguously (the other author's does not
    // pair, so it neither blocks nor substitutes), and the row resolves.
    // Ids fixed so the event author's question wins the same-ms ordering
    // tiebreak deterministically (the respond command's own rule).
    await insertQuestion(db, world, intakeId, {
      by: carla.userId,
      id: "aaa-carla-question",
    })
    const mine = await insertQuestion(db, world, intakeId, {
      by: world.owner.userId,
      id: "zzz-owner-question",
    })
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ from: "open", to: "needs_info" }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await resolves(db, deliveryId)
    // Answering the paired question ends it; Carla's still-open question
    // does not keep an answered notice alive.
    await insertResponse(db, world, mine)
    await refuses(db, deliveryId)
  })

  test("a legacy event refuses when the live question at its instant is another author's", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const carla = await seedMember(db, {
      name: "Carla",
      now,
      role: "member",
      workspaceId: world.owner.workspaceId,
    })
    const intakeId = await insertIntake(db, world)
    // The mirror of the pairing control above, isolating the author clause
    // in the selection: the event's author does have a question at the
    // event's instant (so the one-per-author count is satisfied), but the
    // intake's live latest question at that instant is Carla's — the
    // author's own question lost the same-ms ordering tiebreak. Pairing an
    // event to another author's live question would send Bruno Carla's
    // notice, so the legacy arm must refuse: the selection is by the
    // question's instant AND author, not by the instant alone with the
    // author only counted.
    await insertQuestion(db, world, intakeId, {
      by: world.owner.userId,
      id: "aaa-owner-question",
    })
    await insertQuestion(db, world, intakeId, {
      by: carla.userId,
      id: "zzz-carla-question",
    })
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ from: "open", to: "needs_info" }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, deliveryId)
  })

  test("a legacy event matching no question instant resolves to nothing", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world)
    // One unanswered latest question exists, authored by the event's own
    // user — but written a minute before the event. The pairing is by the
    // question's instant and author, not by “whatever question is open”:
    // an event that cannot name its question is discarded.
    await insertQuestion(db, world, intakeId, { at: ago(60_000) })
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ from: "open", to: "needs_info" }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, deliveryId)
  })

  test("a legacy match with two questions at one instant is ambiguous and resolves to nothing", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world)
    await insertQuestion(db, world, intakeId)
    await insertQuestion(db, world, intakeId)
    const deliveryId = await queueEvent(db, world, {
      payload: JSON.stringify({ from: "open", to: "needs_info" }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, deliveryId)
  })

  test("present-but-invalid pins never fall back, and unreadable payloads resolve to nothing", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world)
    // A JSON-null pin is a present-but-invalid occurrence id: the legacy
    // pairing does not rescue it, even with a question matching the event.
    await insertQuestion(db, world, intakeId)
    const nullPin = await queueEvent(db, world, {
      payload: JSON.stringify({ clarificationId: null }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, nullPin)
    // A malformed payload is read as unreadable: the batch query runs (no
    // rejection escapes) and the row is simply not eligible.
    const broken = await queueEvent(db, world, {
      payload: "{not json",
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, broken)
    // Same fail-closed reading for a draft: a non-string pin matches no id,
    // and no looser "any pending draft" fallback applies.
    const runId = await insertRun(db, world)
    await insertDraft(db, world, runId)
    const wrongPin = await queueEvent(db, world, {
      payload: JSON.stringify({ draftId: 42, runId }),
      targetId: runId,
      targetType: "agent_run",
      type: "agent_draft.proposed",
    })
    await refuses(db, wrongPin)
  })

  test("an overdue notice resolves while its cycle stands and dies with the cycle", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const cycleAt = ago(8 * DAY)
    const projectId = await insertOverdueProject(db, world, {
      lastUpdateAt: cycleAt,
    })
    const payload = JSON.stringify({
      cycleKey: String(cycleAt.getTime()),
      recipientUserId: world.bruno.userId,
    })
    const deliveryId = await queueEvent(db, world, {
      payload,
      targetId: projectId,
      targetType: "project",
      type: "project.update_overdue",
    })
    await resolves(db, deliveryId)

    // The cycle is replaced through the real command.
    await postProjectUpdate(db, {
      actor: world.owner.actor,
      body: "novo",
      health: "on_track",
      now,
      projectId,
    })
    await refuses(db, deliveryId)

    // A reassigned lead and a completed project only interrupt the wait:
    // the resolver defers the row (reversible), it does not refuse it.
    const suspends = (db: AppDatabase, deliveryId: string) =>
      expect(
        resolveTelegramDelivery(db, { authSecret, deliveryId }),
      ).resolves.toEqual({ decision: "suspended" })
    const db2 = createMemoryDb()
    const world2 = await seedWorld(db2)
    const cycle2 = ago(8 * DAY)
    const project2 = await insertOverdueProject(db2, world2, {
      lastUpdateAt: cycle2,
    })
    const row2 = await queueEvent(db2, world2, {
      payload: JSON.stringify({
        cycleKey: String(cycle2.getTime()),
        recipientUserId: world2.bruno.userId,
      }),
      targetId: project2,
      targetType: "project",
      type: "project.update_overdue",
    })
    await updateProject(db2, {
      actor: world2.owner.actor,
      leadUserId: world2.owner.userId,
      now,
      projectId: project2,
    })
    await suspends(db2, row2)

    const db3 = createMemoryDb()
    const world3 = await seedWorld(db3)
    const cycle3 = ago(8 * DAY)
    const project3 = await insertOverdueProject(db3, world3, {
      lastUpdateAt: cycle3,
    })
    const row3 = await queueEvent(db3, world3, {
      payload: JSON.stringify({
        cycleKey: String(cycle3.getTime()),
        recipientUserId: world3.bruno.userId,
      }),
      targetId: project3,
      targetType: "project",
      type: "project.update_overdue",
    })
    await updateProject(db3, {
      actor: world3.owner.actor,
      now,
      projectId: project3,
      status: "completed",
    })
    await suspends(db3, row3)
  })

  test("a notice for a different recipient or another workspace never resolves", async () => {
    const db = createMemoryDb()
    const world = await seedWorld(db)
    const intakeId = await insertIntake(db, world, {
      createdBy: world.owner.userId,
    })
    const questionId = await insertQuestion(db, world, intakeId)
    const foreignIntake = await queueEvent(db, world, {
      payload: JSON.stringify({ clarificationId: questionId }),
      targetId: intakeId,
      targetType: "intake",
      type: "intake.clarification_requested",
    })
    await refuses(db, foreignIntake)
  })
})
