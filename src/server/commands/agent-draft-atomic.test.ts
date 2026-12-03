import { Buffer } from "node:buffer"
import { eq, sql } from "drizzle-orm"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { describe, expect, test } from "vitest"
import { formatMention } from "@/lib/mentions"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import * as schema from "@/server/db/schema"
import { createLocalLibsqlDb } from "@/server/test/local-libsql-db"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { applyDraft, proposeDraft } from "./agent-draft"
import { startAgentRun } from "./agent-run"
import { createArtifact, updateArtifact } from "./artifact"
import { checkpointArtifactCollab } from "./collab-artifact"
import { createIssue } from "./issue"
import { notificationsPerUserMax } from "./notification"
import { createProject } from "./project"
import { archiveProject, trashProject } from "./project-lifecycle"
import type { AppDatabase } from "./types"

const tables = {
  activityEvent: schema.activityEvent,
  agentDraft: schema.agentDraft,
  agentRun: schema.agentRun,
  agentRunEvent: schema.agentRunEvent,
  artifact: schema.artifact,
  artifactLink: schema.artifactLink,
  artifactVersion: schema.artifactVersion,
  issue: schema.issue,
  issueLabel: schema.issueLabel,
  issueSubscription: schema.issueSubscription,
  notification: schema.notification,
  project: schema.project,
  team: schema.team,
  webhook: schema.webhook,
  webhookDelivery: schema.webhookDelivery,
}

async function snapshot(db: AppDatabase) {
  const result: Record<string, string[]> = {}
  // Entire tables, including pre-existing inbox/outbox rows: rollback must
  // restore retention deletions too, not merely remove this attempt's ids.
  for (const [name, table] of Object.entries(tables)) {
    result[name] = (await db.select().from(table))
      .map((row) => JSON.stringify(row))
      .sort()
  }
  return result
}

function differences(
  before: Record<string, string[]>,
  after: Record<string, string[]>,
) {
  const delta: Record<string, unknown> = {}
  for (const name of Object.keys(before)) {
    const removed = before[name].filter((row) => !after[name].includes(row))
    const added = after[name].filter((row) => !before[name].includes(row))
    if (removed.length || added.length) {
      delta[name] = {
        before: before[name].length,
        after: after[name].length,
        removed: removed.length,
        added: added.length,
      }
    }
  }
  return delta
}

async function outcome<T>(promise: Promise<T>) {
  return promise.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  )
}

function errorMessages(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return `${error.message}\n${errorMessages(error.cause)}`
}

const adapters = [
  {
    name: "SQLite sync",
    open: async () => {
      const db = createMemoryDb()
      return {
        db,
        close: () =>
          (db as unknown as { $client: { close(): void } }).$client.close(),
      }
    },
  },
  { name: "libsql batch", open: createLocalLibsqlDb },
]
const kinds = ["artifact.create", "artifact.update", "issue.create"] as const

for (const adapter of adapters) {
  describe(adapter.name, () => {
    for (const kind of kinds) {
      for (const mode of ["ABORT", "IGNORE", "REVIEW"] as const) {
        // Mutation captured: committing the domain batch before the decision
        // leaves effects behind; IGNORE also kills a post-commit rows check.
        test(`${kind} ${mode}: rollback integral e retry único`, async () => {
          const handle = await adapter.open()
          const db: AppDatabase = handle.db
          let triggerCreated = false
          try {
            const now = new Date("2026-11-06T12:00:00Z")
            const owner = await seedOwner(db, { now })
            const member = await seedMember(db, {
              now,
              role: "member",
              workspaceId: owner.workspaceId,
            })
            const project = await createProject(db, {
              actor: owner.actor,
              name: "Synthetic rollback project",
              now,
            })
            // No network or delivery worker: only a synthetic local outbox sink.
            await db.insert(schema.webhook).values({
              id: generateId(),
              createdAt: now,
              updatedAt: now,
              createdByUserId: owner.userId,
              workspaceId: owner.workspaceId,
              url: "https://synthetic.invalid/hook",
              secretCiphertext: "synthetic-not-a-credential",
            })
            const description = formatMention({
              name: "Synthetic member",
              userId: member.userId,
            })
            const existing = await createIssue(db, {
              actor: owner.actor,
              description,
              teamId: owner.teamId,
              projectId: project.id,
              title: "Existing fan-out",
              status: "in_progress",
              now,
            })
            expect(
              await db.select().from(schema.notification),
            ).not.toHaveLength(0)
            expect(
              await db.select().from(schema.webhookDelivery),
            ).not.toHaveLength(0)
            if (kind === "issue.create") {
              const [event] = await db
                .select()
                .from(schema.activityEvent)
                .where(eq(schema.activityEvent.issueId, existing.id))
              if (!event) throw new Error("Missing baseline event")
              // Fill the inbox to its real retention boundary, keeping every
              // original row in the snapshot; the next mention prunes one.
              const current = await db
                .select()
                .from(schema.notification)
                .where(eq(schema.notification.userId, member.userId))
              for (
                let offset = current.length;
                offset < notificationsPerUserMax;
                offset += 40
              ) {
                const ids = Array.from(
                  { length: Math.min(40, notificationsPerUserMax - offset) },
                  () => generateId(),
                )
                await db
                  .insert(schema.activityEvent)
                  .values(ids.map((id) => ({ ...event, id })))
                await db.insert(schema.notification).values(
                  ids.map((id) => ({
                    activityEventId: id,
                    createdAt: now,
                    id: generateId(),
                    issueId: existing.id,
                    userId: member.userId,
                    workspaceId: owner.workspaceId,
                  })),
                )
              }
            }
            const originalArtifact = await createArtifact(db, owner.actor, {
              bodyMarkdown: "# Original content",
              kind: "spec",
              title: "Existing artifact",
              now,
              links: [{ target: { id: project.id, type: "project" } }],
            })
            const run = await startAgentRun(db, owner.actor, {
              contextId: project.id,
              contextType: "project",
              model: "synthetic-model",
              prompt: "Propose a local change",
              provider: "fake",
              skillVersionIds: [],
            })
            const draft = await proposeDraft(db, {
              kind,
              run,
              payload:
                kind === "artifact.update"
                  ? {
                      artifactId: originalArtifact.id,
                      bodyMarkdown: "# Reviewed content",
                    }
                  : kind === "artifact.create"
                    ? {
                        kind: "spec",
                        title: "New artifact",
                        bodyMarkdown: "# New content",
                      }
                    : { teamId: owner.teamId, title: "New issue", description },
            })
            const before = await snapshot(db)
            const [beforeTeam] = await db
              .select()
              .from(schema.team)
              .where(eq(schema.team.id, owner.teamId))
            await db.run(
              sql.raw(
                mode === "REVIEW"
                  ? `CREATE TEMP TRIGGER cin106_decision_failure BEFORE UPDATE ON agent_run
                   WHEN OLD.id = '${run.id}' AND NEW.reviewStatus = 'reviewed'
                   BEGIN SELECT RAISE(ABORT, 'injected review status'); END`
                  : `CREATE TEMP TRIGGER cin106_decision_failure BEFORE UPDATE ON agent_draft
                   WHEN OLD.id = '${draft.id}' AND OLD.status = 'applying' AND NEW.status = 'applied'
                   BEGIN SELECT RAISE(${mode === "ABORT" ? "ABORT, 'injected draft decision'" : "IGNORE"}); END`,
              ),
            )
            triggerCreated = true
            const failed = await outcome(
              applyDraft(db, owner.actor, { draftId: draft.id, now }),
            )
            expect.soft(failed.error, "decision must reject").toBeDefined()
            if (mode !== "IGNORE")
              expect
                .soft(errorMessages(failed.error))
                .toContain(
                  mode === "REVIEW"
                    ? "injected review status"
                    : "injected draft decision",
                )
            else
              expect
                .soft(failed.error)
                .toMatchObject({ key: "errors.draft.alreadyDecided" })
            const [pending] = await db
              .select()
              .from(schema.agentDraft)
              .where(eq(schema.agentDraft.id, draft.id))
            expect.soft(pending).toMatchObject({
              status: "pending",
              appliedRecordId: null,
              decidedAt: null,
            })
            expect
              .soft(
                differences(before, await snapshot(db)),
                "no partial effect after rejected decision",
              )
              .toEqual({})
            await db.run(sql`DROP TRIGGER cin106_decision_failure`)
            triggerCreated = false
            const retried = await outcome(
              applyDraft(db, owner.actor, { draftId: draft.id, now }),
            )
            expect
              .soft(retried.error, "retry must recover after rollback")
              .toBeUndefined()
            expect.soft(retried.value).toMatchObject({
              status: "applied",
              decidedByUserId: owner.userId,
            })
            const [saved] = await db
              .select()
              .from(schema.agentDraft)
              .where(eq(schema.agentDraft.id, draft.id))
            const decisions = (
              await db.select().from(schema.activityEvent)
            ).filter(
              (event) =>
                event.type === "agent_draft.applied" &&
                JSON.parse(event.payload).draftId === draft.id,
            )
            expect.soft(decisions).toHaveLength(1)
            if (kind === "issue.create") {
              expect
                .soft(
                  (await db.select().from(schema.notification)).filter(
                    (row) =>
                      row.issueId === saved?.appliedRecordId &&
                      row.userId === member.userId,
                  ),
                )
                .toHaveLength(1)
              const issues = await db.select().from(schema.issue)
              expect.soft(issues).toHaveLength(before.issue.length + 1)
              expect
                .soft(issues.find((row) => row.id === saved?.appliedRecordId))
                .toMatchObject({
                  projectId: project.id,
                  number: beforeTeam.issueSequence + 1,
                  description,
                })
              const [afterTeam] = await db
                .select()
                .from(schema.team)
                .where(eq(schema.team.id, owner.teamId))
              expect
                .soft(afterTeam.issueSequence)
                .toBe(beforeTeam.issueSequence + 1)
              expect
                .soft(
                  (await db.select().from(schema.issueSubscription)).filter(
                    (row) =>
                      row.issueId === saved?.appliedRecordId &&
                      row.userId === member.userId,
                  ),
                )
                .toHaveLength(1)
            } else {
              expect
                .soft(await db.select().from(schema.artifact))
                .toHaveLength(
                  before.artifact.length + (kind === "artifact.create" ? 1 : 0),
                )
              expect
                .soft(await db.select().from(schema.artifactVersion))
                .toHaveLength(before.artifactVersion.length + 1)
              if (kind === "artifact.create") {
                expect
                  .soft(
                    (await db.select().from(schema.artifactLink)).filter(
                      (row) => row.artifactId === saved?.appliedRecordId,
                    ),
                  )
                  .toMatchObject([
                    { targetId: project.id, targetType: "project" },
                  ])
              } else {
                const [updated] = await db
                  .select()
                  .from(schema.artifact)
                  .where(eq(schema.artifact.id, originalArtifact.id))
                expect.soft(updated).toMatchObject({
                  bodyMarkdown: "# Reviewed content",
                  currentVersion: 2,
                })
              }
            }
            const settled = await snapshot(db)
            await expect
              .soft(applyDraft(db, owner.actor, { draftId: draft.id, now }))
              .rejects.toMatchObject({
                key: "errors.draft.alreadyDecided",
                status: 409,
              })
            expect
              .soft(
                differences(settled, await snapshot(db)),
                "third apply must not write",
              )
              .toEqual({})
          } finally {
            try {
              if (triggerCreated)
                await db.run(sql`DROP TRIGGER cin106_decision_failure`)
            } finally {
              handle.close()
            }
          }
        })
      }
    }
  })
}

// Delegate every operation to the real database, interleaving only before BEGIN/batch.
function beforeBatch(
  db: AppDatabase,
  interleave: () => Promise<void>,
): AppDatabase {
  const batchable = db as unknown as {
    batch?: (items: unknown[]) => Promise<unknown[]>
  }
  if (!batchable.batch) return beforeFirstBatch(db, interleave)
  let called = false
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch")
        return async (items: unknown[]) => {
          if (!called) {
            called = true
            await interleave()
          }
          return batchable.batch?.(items)
        }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

for (const adapter of adapters) {
  for (const scenario of [
    "no-op",
    "equivalent",
    "divergent",
    "no-op-divergent",
  ] as const) {
    test(`${adapter.name}: artifact.update ${scenario} before batch`, async () => {
      const handle = await adapter.open()
      try {
        const db: AppDatabase = handle.db
        const owner = await seedOwner(db)
        const artifact = await createArtifact(db, owner.actor, {
          kind: "spec",
          title: "Original",
          bodyMarkdown: "Original",
        })
        const run = await startAgentRun(db, owner.actor, {
          contextId: artifact.id,
          contextType: "artifact",
          model: "synthetic",
          prompt: "Update",
          provider: "fake",
          skillVersionIds: [],
        })
        const bodyMarkdown = scenario.startsWith("no-op")
          ? "Original"
          : "Desired"
        const draft = await proposeDraft(db, {
          run,
          kind: "artifact.update",
          payload: { artifactId: artifact.id, bodyMarkdown },
        })
        let afterConcurrent: Record<string, string[]> | undefined
        const appliedDb =
          scenario === "no-op"
            ? db
            : beforeBatch(db, async () => {
                await updateArtifact(db, owner.actor, {
                  artifactId: artifact.id,
                  bodyMarkdown:
                    scenario === "equivalent" ? "Desired" : "Divergent",
                })
                afterConcurrent = await snapshot(db)
              })
        if (scenario.endsWith("divergent")) {
          await expect(
            applyDraft(appliedDb, owner.actor, { draftId: draft.id }),
          ).rejects.toMatchObject({ key: "errors.draft.stale" })
          const after = await snapshot(db)
          // Catch releases the claim; the external update alone survives.
          if (!afterConcurrent) throw new Error("Missing concurrent snapshot")
          afterConcurrent.agentDraft = after.agentDraft
          expect(differences(afterConcurrent, after)).toEqual({})
          const [pending] = await db
            .select()
            .from(schema.agentDraft)
            .where(eq(schema.agentDraft.id, draft.id))
          expect(pending).toMatchObject({
            status: "pending",
            appliedRecordId: null,
          })
        } else {
          const applied = await applyDraft(appliedDb, owner.actor, {
            draftId: draft.id,
          })
          expect(applied).toMatchObject({
            status: "applied",
            appliedRecordId: artifact.id,
          })
          expect(await db.select().from(schema.artifactVersion)).toHaveLength(
            scenario === "no-op" ? 1 : 2,
          )
          const events = await db.select().from(schema.activityEvent)
          expect(
            events.filter((e) => e.type === "artifact.updated"),
          ).toHaveLength(scenario === "no-op" ? 0 : 1)
          expect(
            events.filter((e) => e.type === "agent_draft.applied"),
          ).toHaveLength(1)
          const [reviewed] = await db
            .select()
            .from(schema.agentRun)
            .where(eq(schema.agentRun.id, run.id))
          expect(reviewed.reviewStatus).toBe("reviewed")
        }
      } finally {
        handle.close()
      }
    })
  }
  for (const failure of ["ABORT", "NOTNULL"] as const) {
    test(`${adapter.name}: unrelated trigger ${failure} preserves its original cause`, async () => {
      const handle = await adapter.open()
      try {
        const db: AppDatabase = handle.db
        const owner = await seedOwner(db)
        const run = await startAgentRun(db, owner.actor, {
          contextType: "none",
          contextId: null,
          model: "synthetic",
          prompt: "Create",
          provider: "fake",
          skillVersionIds: [],
        })
        const draft = await proposeDraft(db, {
          run,
          kind: "artifact.create",
          payload: { kind: "spec", title: "New", bodyMarkdown: "Content" },
        })
        const before = await snapshot(db)
        await db.run(
          sql.raw(
            failure === "ABORT"
              ? `CREATE TEMP TRIGGER cin106_false_assertion BEFORE INSERT ON artifact BEGIN SELECT RAISE(ABORT, 'NOT NULL constraint failed: activity_event.createdAt'); END`
              : `CREATE TEMP TRIGGER cin106_false_assertion BEFORE INSERT ON artifact BEGIN INSERT INTO activity_event (id,workspaceId,createdAt,targetId,targetType,type) VALUES ('synthetic-constraint','${owner.workspaceId}',NULL,'synthetic','artifact','artifact.created'); END`,
          ),
        )
        try {
          const failed = await outcome(
            applyDraft(db, owner.actor, { draftId: draft.id }),
          )
          expect(errorMessages(failed.error)).toContain(
            "NOT NULL constraint failed: activity_event.createdAt",
          )
          expect(failed.error).not.toMatchObject({
            key: "errors.draft.alreadyDecided",
          })
          expect(differences(before, await snapshot(db))).toEqual({})
        } finally {
          await db.run(sql`DROP TRIGGER cin106_false_assertion`)
        }
      } finally {
        handle.close()
      }
    })
  }
}

for (const adapter of adapters) {
  for (const changed of ["runId", "kind", "status"] as const) {
    test(`${adapter.name}: decision identity ${changed} is bound to the claimed row`, async () => {
      const handle = await adapter.open()
      try {
        const db: AppDatabase = handle.db
        const owner = await seedOwner(db)
        const makeRun = () =>
          startAgentRun(db, owner.actor, {
            contextType: "none",
            contextId: null,
            model: "synthetic",
            prompt: "Create",
            provider: "fake",
            skillVersionIds: [],
          })
        const run = await makeRun()
        const otherRun = await makeRun()
        const draft = await proposeDraft(db, {
          run,
          kind: "artifact.create",
          payload: { kind: "spec", title: "New", bodyMarkdown: "Content" },
        })
        let concurrent: Record<string, string[]> | undefined
        const raced = beforeBatch(db, async () => {
          await db
            .update(schema.agentDraft)
            .set(
              changed === "runId"
                ? { runId: otherRun.id }
                : changed === "kind"
                  ? { kind: "issue.create" }
                  : { status: "rejected" },
            )
            .where(eq(schema.agentDraft.id, draft.id))
          concurrent = await snapshot(db)
        })
        await expect(
          applyDraft(raced, owner.actor, { draftId: draft.id }),
        ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided" })
        const after = await snapshot(db)
        if (!concurrent) throw new Error("Missing identity interleave")
        // applyDraft only releases its still-applying claim after rollback.
        if (changed !== "status") {
          const [pending] = await db
            .select()
            .from(schema.agentDraft)
            .where(eq(schema.agentDraft.id, draft.id))
          expect(pending).toMatchObject({
            status: "pending",
            appliedRecordId: null,
          })
          concurrent.agentDraft = after.agentDraft
        }
        if (changed !== "kind") {
          // The existing catch recomputes the old run after the external move/rejection.
          concurrent.agentRun = concurrent.agentRun
            .map((encoded) => {
              const row = JSON.parse(encoded)
              return row.id === run.id
                ? JSON.stringify({ ...row, reviewStatus: "reviewed" })
                : encoded
            })
            .sort()
        }
        expect(differences(concurrent, after)).toEqual({})
      } finally {
        handle.close()
      }
    })
  }
}

/** Observes a real failed transaction after rollback, before the caller's catch. */
function afterFailedBatch(
  db: AppDatabase,
  interleave: () => Promise<void>,
): AppDatabase {
  const batchable = db as unknown as {
    batch?: (items: unknown[]) => Promise<unknown[]>
  }
  const dialect = new SQLiteSyncDialect()
  let called = false
  const once = async () => {
    if (!called) {
      called = true
      await interleave()
    }
  }
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch" && batchable.batch)
        return async (items: unknown[]) => {
          try {
            return await batchable.batch?.(items)
          } catch (error) {
            await once()
            throw error
          }
        }
      if (prop === "run" && !batchable.batch)
        return async (...args: Parameters<typeof db.run>) => {
          const result = await db.run(...args)
          const query =
            typeof args[0] === "string"
              ? args[0]
              : dialect.sqlToQuery(args[0].getSQL()).sql
          if (query === "rollback") await once()
          return result
        }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

for (const adapter of adapters) {
  for (const timing of [
    "before batch",
    "archive only",
    "decision rollback",
    "review rollback",
  ] as const) {
    // Mutation captured: bypassing plan.rethrow loses project.deleted on the
    // domain FK; indiscriminate rethrow replaces a later ABORT after rollback.
    test(`${adapter.name}: F1 project trash ${timing}`, async () => {
      const handle = await adapter.open()
      const db: AppDatabase = handle.db
      let triggerCreated = false
      try {
        const owner = await seedOwner(db)
        const project = await createProject(db, {
          actor: owner.actor,
          name: "F1 synthetic project",
        })
        // Archiving is required before trash; alone it leaves projectIsLive true.
        await archiveProject(db, { actor: owner.actor, projectId: project.id })
        const run = await startAgentRun(db, owner.actor, {
          contextType: "project",
          contextId: project.id,
          model: "synthetic",
          provider: "fake",
          prompt: "Create",
          skillVersionIds: [],
        })
        const draft = await proposeDraft(db, {
          run,
          kind: "artifact.create",
          payload: {
            kind: "spec",
            title: "F1 artifact",
            bodyMarkdown: "Synthetic",
          },
        })
        const before = await snapshot(db)
        let concurrent: Record<string, string[]> | undefined
        const trash = async () => {
          await trashProject(db, {
            actor: owner.actor,
            projectId: project.id,
            expectedIssueCount: 0,
          })
          concurrent = await snapshot(db)
        }
        let appliedDb = db
        if (timing === "before batch") appliedDb = beforeBatch(db, trash)
        else if (timing !== "archive only") {
          const isDecision = timing === "decision rollback"
          await db.run(
            sql.raw(
              isDecision
                ? `CREATE TEMP TRIGGER cin106_f1_abort BEFORE UPDATE ON agent_draft WHEN OLD.id = '${draft.id}' AND NEW.status = 'applied' BEGIN SELECT RAISE(ABORT, 'injected F1 decision'); END`
                : `CREATE TEMP TRIGGER cin106_f1_abort BEFORE UPDATE ON agent_run WHEN OLD.id = '${run.id}' AND NEW.reviewStatus = 'reviewed' BEGIN SELECT RAISE(ABORT, 'injected F1 review'); END`,
            ),
          )
          triggerCreated = true
          appliedDb = afterFailedBatch(db, trash)
        }
        const failed = await outcome(
          applyDraft(appliedDb, owner.actor, { draftId: draft.id }),
        )
        if (timing === "archive only") {
          expect(failed.error).toBeUndefined()
          expect(failed.value).toMatchObject({
            status: "applied",
            appliedRecordType: "artifact",
          })
          expect(await db.select().from(schema.artifact)).toHaveLength(1)
          expect(await db.select().from(schema.artifactVersion)).toHaveLength(1)
          expect(await db.select().from(schema.artifactLink)).toMatchObject([
            { targetId: project.id, targetType: "project" },
          ])
        } else {
          expect(await db.select().from(schema.artifact)).toHaveLength(0)
          expect(await db.select().from(schema.artifactVersion)).toHaveLength(0)
          expect(await db.select().from(schema.artifactLink)).toHaveLength(0)
          const [pending] = await db
            .select()
            .from(schema.agentDraft)
            .where(eq(schema.agentDraft.id, draft.id))
          expect(pending).toMatchObject({
            status: "pending",
            appliedRecordId: null,
            decidedAt: null,
          })
          const [trashed] = await db
            .select()
            .from(schema.project)
            .where(eq(schema.project.id, project.id))
          expect(trashed.deletedAt).not.toBeNull()
          if (!concurrent) throw new Error("Missing real trash interleave")
          concurrent.agentDraft = before.agentDraft
          expect(differences(concurrent, await snapshot(db))).toEqual({})
          if (timing === "before batch")
            expect(failed.error, "F1 public error key").toMatchObject({
              key: "errors.project.deleted",
              code: "VALIDATION",
            })
          else {
            expect(errorMessages(failed.error)).toContain(
              timing === "decision rollback"
                ? "injected F1 decision"
                : "injected F1 review",
            )
            expect(failed.error).not.toMatchObject({
              key: "errors.project.deleted",
            })
          }
        }
      } finally {
        try {
          if (triggerCreated) await db.run(sql`DROP TRIGGER cin106_f1_abort`)
        } finally {
          handle.close()
        }
      }
    })
  }
}

describe("artifact.update body base (CIN-89)", () => {
  async function seeded() {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const artifact = await createArtifact(db, owner.actor, {
      bodyMarkdown: "base body",
      kind: "spec",
      title: "Original",
    })
    const run = await startAgentRun(db, owner.actor, {
      contextId: artifact.id,
      contextType: "artifact",
      model: "synthetic",
      prompt: "Update",
      provider: "fake",
      skillVersionIds: [],
    })
    return { artifact, db, member, owner, run }
  }

  /** One silent room step: the body moves while the version stays put. */
  function roomEdit(f: Awaited<ReturnType<typeof seeded>>, body: string) {
    return checkpointArtifactCollab(f.db, f.member.actor, {
      artifactId: f.artifact.id,
      bodyMarkdown: body,
      contributorUserIds: [f.member.userId],
      generation: "generation-1",
      now: new Date(Date.now() + 60_000),
      observedBodyMarkdown: "base body",
      state: Buffer.from("room-state"),
    })
  }

  async function storedPayload(
    db: ReturnType<typeof createMemoryDb>,
    id: string,
  ) {
    const [row] = await db
      .select()
      .from(schema.agentDraft)
      .where(eq(schema.agentDraft.id, id))
    return JSON.parse(row.payload) as Record<string, unknown>
  }

  async function dropBaseRow(
    db: ReturnType<typeof createMemoryDb>,
    id: string,
    payload: Record<string, unknown>,
  ) {
    await db
      .update(schema.agentDraft)
      .set({ payload: JSON.stringify(payload) })
      .where(eq(schema.agentDraft.id, id))
  }

  test("the proposal keeps the server-read base, never the model's", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: {
        artifactId: f.artifact.id,
        baseMarkdownHash: "f".repeat(64),
        bodyMarkdown: "agent body",
      },
      run: f.run,
    })
    expect(await storedPayload(f.db, draft.id)).toMatchObject({
      baseMarkdownHash: await contentHash("base body"),
    })
  })

  test("acceptance after a silent room edit answers the stale draft and keeps the text", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, bodyMarkdown: "agent body" },
      run: f.run,
    })
    await roomEdit(f, "hub edit")
    await expect(
      applyDraft(f.db, f.owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.stale", status: 409 })
    await expect(
      applyDraft(f.db, f.owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.stale", status: 409 })
    const [row] = await f.db
      .select()
      .from(schema.artifact)
      .where(eq(schema.artifact.id, f.artifact.id))
    expect(row).toMatchObject({ bodyMarkdown: "hub edit", currentVersion: 1 })
    const [pending] = await f.db
      .select()
      .from(schema.agentDraft)
      .where(eq(schema.agentDraft.id, draft.id))
    expect(pending.status).toBe("pending")
  })

  test("acceptance with the base still matching applies normally", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, bodyMarkdown: "agent body" },
      run: f.run,
    })
    const applied = await applyDraft(f.db, f.owner.actor, { draftId: draft.id })
    expect(applied).toMatchObject({ status: "applied" })
    const [row] = await f.db
      .select()
      .from(schema.artifact)
      .where(eq(schema.artifact.id, f.artifact.id))
    expect(row).toMatchObject({ bodyMarkdown: "agent body", currentVersion: 2 })
  })

  test("a legacy draft without a base still applies against the version it names", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, bodyMarkdown: "agent body" },
      run: f.run,
    })
    await dropBaseRow(f.db, draft.id, {
      artifactId: f.artifact.id,
      bodyMarkdown: "agent body",
    })
    const applied = await applyDraft(f.db, f.owner.actor, { draftId: draft.id })
    expect(applied).toMatchObject({ status: "applied" })
  })

  test("a legacy draft conflicts once the body left its version", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, bodyMarkdown: "agent body" },
      run: f.run,
    })
    await dropBaseRow(f.db, draft.id, {
      artifactId: f.artifact.id,
      bodyMarkdown: "agent body",
    })
    await roomEdit(f, "hub edit")
    await expect(
      applyDraft(f.db, f.owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.stale", status: 409 })
    const [row] = await f.db
      .select()
      .from(schema.artifact)
      .where(eq(schema.artifact.id, f.artifact.id))
    expect(row.bodyMarkdown).toBe("hub edit")
  })

  test("the stored base carries the check when the version row is missing", async () => {
    // With no version row to compare against, only the server-read base can
    // prove the body still matches — the legacy fallback alone would refuse.
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, bodyMarkdown: "agent body" },
      run: f.run,
    })
    await f.db
      .delete(schema.artifactVersion)
      .where(eq(schema.artifactVersion.artifactId, f.artifact.id))
    const applied = await applyDraft(f.db, f.owner.actor, { draftId: draft.id })
    expect(applied).toMatchObject({ status: "applied" })
  })

  test("an approval edit cannot choose the body base", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, bodyMarkdown: "agent body" },
      run: f.run,
    })
    await expect(
      applyDraft(f.db, f.owner.actor, {
        draftId: draft.id,
        edits: {
          baseMarkdownHash: "0".repeat(64),
          bodyMarkdown: "reviewed body",
        },
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    await roomEdit(f, "hub edit")
    await expect(
      applyDraft(f.db, f.owner.actor, {
        draftId: draft.id,
        edits: { title: "Rescued title" },
      }),
    ).rejects.toMatchObject({ key: "errors.draft.stale", status: 409 })
  })

  test("a title-only draft lands over a diverged body", async () => {
    const f = await seeded()
    const draft = await proposeDraft(f.db, {
      kind: "artifact.update",
      payload: { artifactId: f.artifact.id, title: "Renamed" },
      run: f.run,
    })
    await roomEdit(f, "hub edit")
    const applied = await applyDraft(f.db, f.owner.actor, { draftId: draft.id })
    expect(applied).toMatchObject({ status: "applied" })
    const [row] = await f.db
      .select()
      .from(schema.artifact)
      .where(eq(schema.artifact.id, f.artifact.id))
    expect(row).toMatchObject({ bodyMarkdown: "hub edit", title: "Renamed" })
  })
})
