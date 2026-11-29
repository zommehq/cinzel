import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { LIVE_PRESENCE_TTL_MS, type LivePollInput } from "@/lib/live-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  issue,
  pagePresence,
  user,
  workspace,
} from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { activityEventRow, createIssue } from "./issue"
import { liveCursor, pollLive } from "./live"
import { removeMember } from "./membership"
import { createProject } from "./project"
import type { AppDatabase } from "./types"

const now = new Date("2026-10-28T12:00:00Z")
const later = (ms: number) => new Date(now.getTime() + ms)
const scopeOf = (actor: WorkspaceActor) => ({
  id: actor.workspaceId,
  type: "board" as const,
})
const inputOf = (
  actor: WorkspaceActor,
  input: Partial<LivePollInput> = {},
): LivePollInput => ({
  cursor: "0",
  heartbeat: false,
  scope: scopeOf(actor),
  ...input,
})
async function event(
  db: AppDatabase,
  actor: WorkspaceActor,
  type = "issue.title_changed",
  payload: unknown = {},
  issueId?: string,
) {
  const row = {
    ...activityEventRow({
      actor,
      now,
      type,
      issueId,
      target: issueId
        ? undefined
        : { id: actor.workspaceId, type: "workspace" },
    }),
    payload: JSON.stringify(payload),
  }
  await db.insert(activityEvent).values(row)
  return row
}
async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now })
  return { db, ...owner }
}

describe("polling ao vivo", () => {
  test("cabeça vazia, último evento e isolamento de outro workspace", async () => {
    const db = createMemoryDb()
    const id = generateId()
    await db
      .insert(workspace)
      .values({ id, name: "Vazio", createdAt: now, updatedAt: now })
    const member = await seedMember(db, {
      workspaceId: id,
      role: "member",
      now,
    })
    expect(await liveCursor(db, member.actor)).toBe("0")
    const first = await event(db, member.actor)
    const cursor = await liveCursor(db, member.actor)
    expect(cursor).toMatch(new RegExp(`^[1-9][0-9]*\\.${first.id}$`))
    const other = await seedOwner(db, { now })
    await event(db, other.actor)
    expect(await liveCursor(db, member.actor)).toBe(cursor)
  })

  test("eventos seguem inserção, não timestamp, e poll repetido preserva cursor", async () => {
    const { db, actor } = await fixture()
    const cursor = await liveCursor(db, actor)
    const a = await event(db, actor, "workspace.created")
    const other = await seedOwner(db, { now })
    await event(db, other.actor)
    const b = {
      ...activityEventRow({
        actor,
        now: later(-1000),
        target: { id: actor.workspaceId, type: "workspace" },
        type: "workspace.updated",
      }),
    }
    await db.insert(activityEvent).values(b)
    const result = await pollLive(db, actor, inputOf(actor, { cursor }), now)
    expect(result.events.map((row) => row.type)).toEqual([a.type, b.type])
    expect(result.cursor.endsWith(`.${b.id}`)).toBe(true)
    expect(result).toMatchObject({ reset: false, overflow: false })
    const repeated = await pollLive(
      db,
      actor,
      inputOf(actor, { cursor: result.cursor }),
      now,
    )
    expect(repeated).toMatchObject({ cursor: result.cursor, events: [] })
  })

  test("refs só contém ids declarados, deduplica e nunca devolve título", async () => {
    const { db, actor } = await fixture()
    const cursor = await liveCursor(db, actor)
    const a = generateId(),
      b = generateId()
    await event(db, actor, "issue.project_changed", {
      from: a,
      to: b,
      title: "SEGREDO-LIVE",
    })
    await event(db, actor, "issue.relation_added", {
      relatedIssueId: b,
      type: "blocks",
    })
    await event(db, actor, "issue.title_changed", {
      title: "SEGREDO-LIVE",
      from: "SEGREDO-LIVE",
      to: a,
    })
    await event(db, actor, "issue.project_changed", { from: a, to: a })
    await event(db, actor, "issue.project_changed", {
      from: "",
      to: "texto-hostil",
    })
    await event(db, actor, "initiative.project_linked", { projectId: b })
    await event(db, actor, "artifact.unlinked", {
      targetId: a,
      linkId: b,
      targetType: "project",
    })
    const result = await pollLive(db, actor, inputOf(actor, { cursor }), now)
    expect(result.events.map((row) => row.refs)).toEqual([
      [a, b],
      [b],
      [],
      [a],
      [],
      [b],
      [],
    ])
    expect(JSON.stringify(result)).not.toContain("SEGREDO-LIVE")
    expect(JSON.stringify(result)).not.toContain("texto-hostil")
    expect(Object.keys(result.events[0]).sort()).toEqual(
      [
        "issueId",
        "issueParentId",
        "issueProjectId",
        "issueTeamId",
        "refs",
        "targetId",
        "targetType",
        "type",
      ].sort(),
    )
  })

  test("join inclui valores atuais de issue na lixeira e arquivada", async () => {
    const { db, actor, teamId } = await fixture()
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Issue",
      now,
    })
    const cursor = await liveCursor(db, actor)
    const project = await createProject(db, { actor, name: "Projeto", now })
    await event(db, actor, "issue.status_changed", {}, created.id)
    await db
      .update(issue)
      .set({ projectId: project.id, deletedAt: now, archivedAt: now })
      .where(eq(issue.id, created.id))
    const result = await pollLive(db, actor, inputOf(actor, { cursor }), now)
    expect(
      result.events.find((row) => row.issueId === created.id),
    ).toMatchObject({ issueTeamId: teamId, issueProjectId: project.id })
    expect(
      result.events.find((row) => row.type === "project.created"),
    ).toMatchObject({
      issueId: null,
      issueParentId: null,
      issueTeamId: null,
      issueProjectId: null,
    })
  })

  test("200 eventos cabem e 201 dão overflow com cabeça", async () => {
    const { db, actor } = await fixture()
    const cursor = await liveCursor(db, actor)
    for (let i = 0; i < 200; i++) await event(db, actor)
    expect(
      (await pollLive(db, actor, inputOf(actor, { cursor }), now)).events,
    ).toHaveLength(200)
    await event(db, actor)
    expect(
      await pollLive(db, actor, inputOf(actor, { cursor }), now),
    ).toMatchObject({
      overflow: true,
      reset: false,
      events: [],
      cursor: await liveCursor(db, actor),
    })
  })

  test("reset de id trocado, workspace errado e rowid futuro", async () => {
    const { db, actor } = await fixture()
    const own = await liveCursor(db, actor)
    const other = await seedOwner(db, { now })
    const foreign = await liveCursor(db, other.actor)
    for (const cursor of [
      own.replace(/\.[^.]+$/, ".trocado"),
      foreign,
      "9999999999999999999.futuro",
    ]) {
      expect(
        await pollLive(db, actor, inputOf(actor, { cursor }), now),
      ).toMatchObject({ reset: true, overflow: false, events: [], cursor: own })
    }
  })

  test.each(["abc", "1", "01.x", "x".repeat(65), "1.a.b", "0.x"])(
    "cursor malformado %s",
    async (cursor) => {
      const { db, actor } = await fixture()
      await expect(
        pollLive(db, actor, inputOf(actor, { cursor }), now),
      ).rejects.toThrow("errors.live.cursorInvalid")
    },
  )

  test("heartbeat deduplica abas, exclui ator e respeita limite inclusivo do TTL", async () => {
    const { db, actor } = await fixture()
    const member = await seedMember(db, {
      workspaceId: actor.workspaceId,
      role: "member",
      now,
    })
    await pollLive(db, actor, inputOf(actor, { heartbeat: true }), now)
    expect(
      (
        await pollLive(
          db,
          member.actor,
          inputOf(member.actor, { heartbeat: true }),
          now,
        )
      ).presence.map((row) => row.id),
    ).toEqual([actor.userId])
    expect(
      (
        await pollLive(db, actor, inputOf(actor, { heartbeat: true }), later(1))
      ).presence.map((row) => row.id),
    ).toEqual([member.userId])
    expect(await db.select().from(pagePresence)).toHaveLength(2)
    expect(
      (await pollLive(db, actor, inputOf(actor), later(LIVE_PRESENCE_TTL_MS)))
        .presence,
    ).toHaveLength(1)
    expect(
      (
        await pollLive(
          db,
          actor,
          inputOf(actor),
          later(LIVE_PRESENCE_TTL_MS + 1),
        )
      ).presence,
    ).toEqual([])
  })

  test("presença exclui ex-membro, agente e banido, com controle humano", async () => {
    const { db, actor } = await fixture()
    const members = await Promise.all(
      ["Saiu", "Agente", "Banido", "Humano"].map((name) =>
        seedMember(db, {
          workspaceId: actor.workspaceId,
          role: "member",
          name,
          now,
        }),
      ),
    )
    for (const member of members.filter((_, index) => index !== 1))
      await pollLive(
        db,
        member.actor,
        inputOf(member.actor, { heartbeat: true }),
        now,
      )
    await removeMember(db, { actor, userId: members[0].userId, now })
    await db
      .update(user)
      .set({ kind: "agent" })
      .where(eq(user.id, members[1].userId))
    await db.insert(pagePresence).values({
      workspaceId: actor.workspaceId,
      userId: members[1].userId,
      scopeType: "board",
      scopeId: actor.workspaceId,
      lastSeenAt: now,
    })
    await db
      .update(user)
      .set({ banned: true })
      .where(eq(user.id, members[2].userId))
    expect((await pollLive(db, actor, inputOf(actor), now)).presence).toEqual([
      { id: members[3].userId, name: "Humano", image: null },
    ])
  })

  test("ordena presença por heartbeat decrescente e nome", async () => {
    const { db, actor } = await fixture()
    const members = await Promise.all(
      ["Z", "B", "A"].map((name) =>
        seedMember(db, {
          workspaceId: actor.workspaceId,
          role: "member",
          name,
          now,
        }),
      ),
    )
    for (let i = 0; i < members.length; i++)
      await pollLive(
        db,
        members[i].actor,
        inputOf(members[i].actor, { heartbeat: true }),
        later(i === 0 ? 0 : 1),
      )
    expect(
      (await pollLive(db, actor, inputOf(actor), later(2))).presence.map(
        (row) => row.name,
      ),
    ).toEqual(["A", "B", "Z"])
  })

  test("escopos estrangeiros e ausentes falham antes de escrever; sem heartbeat não valida", async () => {
    const { db, actor } = await fixture()
    const other = await seedOwner(db, { now })
    const foreignIssue = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Outra",
      now,
    })
    const foreignProject = await createProject(db, {
      actor: other.actor,
      name: "Outro",
      now,
    })
    const foreignScopes = [
      { type: "issue" as const, id: foreignIssue.id },
      { type: "project" as const, id: foreignProject.id },
      { type: "board" as const, id: other.teamId },
    ]
    for (const scope of foreignScopes) {
      for (const id of [scope.id, generateId()]) {
        await expect(
          pollLive(
            db,
            actor,
            inputOf(actor, { heartbeat: true, scope: { ...scope, id } }),
            now,
          ),
        ).rejects.toThrow(
          new NotFoundError(
            `errors.${scope.type === "board" ? "team" : scope.type}.notFound`,
          ),
        )
        await pollLive(
          db,
          actor,
          inputOf(actor, { scope: { ...scope, id } }),
          now,
        )
        expect(await db.select().from(pagePresence)).toEqual([])
      }
    }
    await pollLive(db, actor, inputOf(actor, { heartbeat: true }), now)
    expect(await db.select().from(pagePresence)).toHaveLength(1)
  })

  test("escopos issue na lixeira, projeto e time próprios aceitam heartbeat", async () => {
    const { db, actor, teamId } = await fixture()
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Lixeira",
      now,
    })
    await db
      .update(issue)
      .set({ deletedAt: now, archivedAt: now })
      .where(eq(issue.id, created.id))
    const project = await createProject(db, { actor, name: "Próprio", now })
    for (const scope of [
      { type: "issue" as const, id: created.id },
      { type: "project" as const, id: project.id },
      { type: "board" as const, id: teamId },
    ])
      await pollLive(db, actor, inputOf(actor, { heartbeat: true, scope }), now)
    expect(await db.select().from(pagePresence)).toHaveLength(3)
  })

  test("prune só remove linhas do mesmo escopo mais velhas que dez TTLs", async () => {
    const { db, actor, teamId } = await fixture()
    const member = await seedMember(db, {
      workspaceId: actor.workspaceId,
      role: "member",
      now,
    })
    const stamp = later(-10 * LIVE_PRESENCE_TTL_MS - 1)
    await pollLive(
      db,
      member.actor,
      inputOf(member.actor, { heartbeat: true }),
      stamp,
    )
    await pollLive(
      db,
      member.actor,
      inputOf(member.actor, {
        heartbeat: true,
        scope: { type: "board", id: teamId },
      }),
      stamp,
    )
    await pollLive(db, actor, inputOf(actor, { heartbeat: true }), now)
    const rows = await db.select().from(pagePresence)
    expect(rows).toHaveLength(2)
    expect(
      rows.some(
        (row) => row.userId === member.userId && row.scopeId === teamId,
      ),
    ).toBe(true)
    expect(
      rows.some(
        (row) =>
          row.userId === member.userId && row.scopeId === actor.workspaceId,
      ),
    ).toBe(false)
  })

  test("poll sem heartbeat não escreve e vários heartbeats não gravam atividade", async () => {
    const { db, actor } = await fixture()
    const before = await db.select().from(activityEvent)
    await pollLive(db, actor, inputOf(actor), now)
    expect(await db.select().from(pagePresence)).toEqual([])
    for (let i = 0; i < 3; i++)
      await pollLive(db, actor, inputOf(actor, { heartbeat: true }), later(i))
    expect(await db.select().from(activityEvent)).toEqual(before)
  })

  test("falha só na escrita do heartbeat preserva eventos e presença com warning fixo", async () => {
    let fail = false
    const db = createMemoryDb({
      onQuery: (query) => {
        if (fail && query.startsWith('insert into "page_presence"'))
          throw new Error("SEGREDO-DB")
      },
    })
    const { actor } = await seedOwner(db, { now })
    const member = await seedMember(db, {
      workspaceId: actor.workspaceId,
      role: "member",
      now,
    })
    await pollLive(
      db,
      member.actor,
      inputOf(member.actor, { heartbeat: true }),
      now,
    )
    const cursor = await liveCursor(db, actor)
    await event(db, actor)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      fail = true
      const result = await pollLive(
        db,
        actor,
        inputOf(actor, { cursor, heartbeat: true }),
        now,
      )
      expect(result.events).toHaveLength(1)
      expect(result.presence.map((row) => row.id)).toEqual([member.userId])
      expect(warn.mock.calls).toEqual([["cinzel live heartbeat failed"]])
    } finally {
      warn.mockRestore()
    }
  })
})

test("filha criada depois do cursor projeta o pai atual, inclusive após troca e remoção", async () => {
  const { db, actor, teamId } = await fixture()
  const parent = await createIssue(db, { actor, teamId, title: "Pai", now })
  const other = await createIssue(db, {
    actor,
    teamId,
    title: "Outro pai",
    now,
  })
  const cursor = await liveCursor(db, actor)
  const child = await createIssue(db, {
    actor,
    teamId,
    title: "Filha nova",
    parentId: parent.id,
    now,
  })
  const read = () => pollLive(db, actor, inputOf(actor, { cursor }), now)
  expect(
    (await read()).events.find((e) => e.issueId === child.id),
  ).toMatchObject({ type: "issue.created", issueParentId: parent.id })
  await db
    .update(issue)
    .set({ parentId: other.id, deletedAt: now })
    .where(eq(issue.id, child.id))
  expect(
    (await read()).events.find((e) => e.issueId === child.id),
  ).toMatchObject({ issueParentId: other.id })
  await db.update(issue).set({ parentId: null }).where(eq(issue.id, child.id))
  expect(
    (await read()).events.find((e) => e.issueId === child.id),
  ).toMatchObject({ issueParentId: null })
})
