import { Buffer } from "node:buffer"
import { asc, eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  agentRun,
  artifact,
  artifactLink,
  artifactVersion,
  intake,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { ARTIFACT_TOOLS } from "../mcp/tools/artifacts"
import { type McpActor, runTool } from "../mcp-tools"
import type { WorkspaceActor } from "./actor"
import { startAgentRun } from "./agent-run"
import {
  createArtifact,
  findArtifactLinkByTarget,
  getArtifact,
  getArtifactVersion,
  linkArtifact,
  listArtifacts,
  listArtifactVersions,
  restoreArtifact,
  trashArtifact,
  unlinkArtifact,
  updateArtifact,
} from "./artifact"
import { checkpointArtifactCollab, openArtifactCollab } from "./collab-artifact"
import { createInitiative } from "./initiative"
import { createIntake } from "./intake"
import { createIssue } from "./issue"
import { createMilestone } from "./milestone"
import { createProject } from "./project"

async function eventsForArtifact(
  db: ReturnType<typeof createMemoryDb>,
  id: string,
) {
  return db
    .select({
      actorCredentialId: activityEvent.actorCredentialId,
      actorKind: activityEvent.actorKind,
      actorUserId: activityEvent.actorUserId,
      id: activityEvent.id,
      issueId: activityEvent.issueId,
      payload: activityEvent.payload,
      targetId: activityEvent.targetId,
      targetType: activityEvent.targetType,
      type: activityEvent.type,
      workspaceId: activityEvent.workspaceId,
    })
    .from(activityEvent)
    .where(eq(activityEvent.targetId, id))
    .orderBy(asc(activityEvent.createdAt), asc(activityEvent.id))
}

async function versionsForArtifact(
  db: ReturnType<typeof createMemoryDb>,
  id: string,
) {
  return db
    .select()
    .from(artifactVersion)
    .where(eq(artifactVersion.artifactId, id))
    .orderBy(asc(artifactVersion.version))
}

describe("artifact commands", () => {
  // Mutation captured: dropping the workspace predicate exposes or accepts another tenant's event.
  test("links only existing activity events in the actor workspace and keeps unlink auditable", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Activity link target",
    })
    const foreignDocument = await createArtifact(db, outside.actor, {
      kind: "spec",
      title: "Private title that must not leak",
    })
    const ownEvent = (await eventsForArtifact(db, document.id))[0]
    const foreignEvent = (await eventsForArtifact(db, foreignDocument.id))[0]
    expect(ownEvent).toBeDefined()
    expect(foreignEvent).toBeDefined()
    if (!ownEvent || !foreignEvent) throw new Error("activity fixture missing")

    const link = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: ownEvent.id, type: "activity_event" },
    })
    expect(link).toMatchObject({
      missing: false,
      targetId: ownEvent.id,
      targetType: "activity_event",
      title: "artifact.created",
    })
    expect(link.title).not.toContain("Activity link target")
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: document.id,
        target: { id: ownEvent.id, type: "activity_event" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.linkDuplicate" })

    for (const id of [foreignEvent.id, "missing-activity-event"]) {
      await expect(
        linkArtifact(db, owner.actor, {
          artifactId: document.id,
          target: { id, type: "activity_event" },
        }),
      ).rejects.toMatchObject({ key: "errors.artifact.linkTargetNotFound" })
    }
    const foreignResult = await getArtifact(db, owner.actor, document.id)
    expect(JSON.stringify(foreignResult.links)).not.toContain(
      "Private title that must not leak",
    )

    await unlinkArtifact(db, owner.actor, {
      artifactId: document.id,
      linkId: link.id,
    })
    expect(
      (await eventsForArtifact(db, document.id))
        .filter((event) => event.type === "artifact.unlinked")
        .map((event) => JSON.parse(event.payload)),
    ).toContainEqual(
      expect.objectContaining({
        targetId: ownEvent.id,
        targetType: "activity_event",
      }),
    )
  })

  test("creates version 1 and records the human actor in the snapshot and event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createArtifact(db, owner.actor, {
      fields: { z: 2, a: 1 },
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "  Artifact contract  ",
    })

    expect(created).toMatchObject({
      bodyMarkdown: "",
      currentVersion: 1,
      fields: { a: 1, z: 2 },
      kind: "spec",
      owner: { id: owner.userId, name: "Owner" },
      ownerUserId: owner.userId,
      status: "draft",
      title: "Artifact contract",
      workspaceId: owner.workspaceId,
    })
    const [version] = await versionsForArtifact(db, created.id)
    expect(version).toMatchObject({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: owner.userId,
      fieldsJson: '{"a":1,"z":2}',
      title: "Artifact contract",
      version: 1,
      workspaceId: owner.workspaceId,
    })
    const events = await eventsForArtifact(db, created.id)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: owner.userId,
      issueId: null,
      targetId: created.id,
      targetType: "artifact",
      type: "artifact.created",
      workspaceId: owner.workspaceId,
    })
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      kind: "spec",
      version: 1,
    })
  })

  test("creates a version and updated event only for normalized content changes", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "Draft",
    })
    const updated = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      bodyMarkdown: "# Ready\n",
      expectedVersion: 1,
      now: new Date("2026-09-01T11:00:00Z"),
      title: "  Published draft  ",
    })

    expect(updated).toMatchObject({
      bodyMarkdown: "# Ready\n",
      currentVersion: 2,
      title: "Published draft",
    })
    expect(await versionsForArtifact(db, created.id)).toHaveLength(2)
    const events = await eventsForArtifact(db, created.id)
    const updatedEvent = events.find(
      (event) => event.type === "artifact.updated",
    )
    expect(JSON.parse(updatedEvent?.payload ?? "{}")).toEqual({
      changed: ["title", "body"],
      version: 2,
    })
    await expect(
      listArtifactVersions(db, owner.actor, created.id),
    ).resolves.toMatchObject([
      { title: "Published draft", version: 2 },
      { title: "Draft", version: 1 },
    ])
    await expect(
      getArtifactVersion(db, owner.actor, created.id, 2),
    ).resolves.toMatchObject({
      bodyMarkdown: "# Ready\n",
      fields: {},
      title: "Published draft",
      version: 2,
    })
  })

  test("returns the current detail without a version or event for a normalized no-op", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createArtifact(db, owner.actor, {
      fields: { alpha: 1, nested: { left: true, right: false } },
      kind: "retro",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "No changes",
    })
    const updated = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      fields: { nested: { right: false, left: true }, alpha: 1 },
      now: new Date("2026-09-02T10:00:00Z"),
      title: "  No changes  ",
    })

    expect(updated.updatedAt).toEqual(created.updatedAt)
    expect(updated.currentVersion).toBe(1)
    expect(await versionsForArtifact(db, created.id)).toHaveLength(1)
    expect(await eventsForArtifact(db, created.id)).toHaveLength(1)
  })

  test("records status and owner changes without creating a version", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "Ownership",
    })
    const updated = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      now: new Date("2026-09-01T11:00:00Z"),
      ownerUserId: member.userId,
      status: "published",
    })

    expect(updated).toMatchObject({
      currentVersion: 1,
      ownerUserId: member.userId,
      status: "published",
    })
    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      created.updatedAt.getTime(),
    )
    expect(await versionsForArtifact(db, created.id)).toHaveLength(1)
    const events = await eventsForArtifact(db, created.id)
    expect(events.map((event) => event.type)).toContain(
      "artifact.status_changed",
    )
    expect(events.map((event) => event.type)).toContain(
      "artifact.owner_changed",
    )
    const statusEvent = events.find(
      (event) => event.type === "artifact.status_changed",
    )
    const ownerEvent = events.find(
      (event) => event.type === "artifact.owner_changed",
    )
    expect(JSON.parse(statusEvent?.payload ?? "{}")).toEqual({
      from: "draft",
      to: "published",
    })
    expect(JSON.parse(ownerEvent?.payload ?? "{}")).toEqual({
      from: owner.userId,
      to: member.userId,
    })
  })

  test("rejects stale expectedVersion without changing the document, version, or events", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Versioned",
    })
    await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      expectedVersion: 1,
      title: "Current",
    })
    const eventCount = (await eventsForArtifact(db, created.id)).length

    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: created.id,
        expectedVersion: 1,
        title: "Stale write",
      }),
    ).rejects.toMatchObject({
      key: "errors.artifact.versionConflict",
      status: 409,
    })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({
      currentVersion: 2,
      title: "Current",
    })
    expect(await versionsForArtifact(db, created.id)).toHaveLength(2)
    expect(await eventsForArtifact(db, created.id)).toHaveLength(eventCount)
  })

  test("validates title, body, fields, kind, status, and workspace owner", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)

    await expect(
      createArtifact(db, owner.actor, { kind: "spec", title: "   " }),
    ).rejects.toMatchObject({ key: "errors.artifact.titleRequired" })
    await expect(
      createArtifact(db, owner.actor, { kind: "spec", title: "x".repeat(201) }),
    ).rejects.toMatchObject({ key: "errors.artifact.titleTooLong" })
    await expect(
      createArtifact(db, owner.actor, {
        bodyMarkdown: "x".repeat(200_001),
        kind: "spec",
        title: "Large",
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.bodyTooLong" })
    await expect(
      createArtifact(
        db,
        owner.actor,
        JSON.parse('{"kind":"spec","title":"Fields","fields":[]}'),
      ),
    ).rejects.toMatchObject({ key: "errors.artifact.fieldsInvalid" })
    await expect(
      createArtifact(db, owner.actor, {
        fields: { value: "x".repeat(16_384) },
        kind: "spec",
        title: "Large fields",
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.fieldsInvalid" })
    await expect(
      createArtifact(
        db,
        owner.actor,
        JSON.parse('{"kind":"not-a-kind","title":"Invalid kind"}'),
      ),
    ).rejects.toMatchObject({ key: "errors.artifact.invalidKind" })
    await expect(
      createArtifact(
        db,
        owner.actor,
        JSON.parse(
          '{"kind":"spec","status":"invalid","title":"Invalid status"}',
        ),
      ),
    ).rejects.toMatchObject({ key: "errors.artifact.invalidStatus" })
    await expect(
      createArtifact(db, owner.actor, {
        kind: "spec",
        ownerUserId: outside.userId,
        title: "Foreign owner",
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.ownerNotMember" })
  })

  test("reclassifies the kind through the versioned update path, like a field change", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createArtifact(db, owner.actor, {
      bodyMarkdown: "# Same body",
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "Reclassify",
    })
    const updated = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      expectedVersion: 1,
      kind: "research",
      now: new Date("2026-09-01T11:00:00Z"),
    })

    expect(updated).toMatchObject({
      bodyMarkdown: "# Same body",
      currentVersion: 2,
      kind: "research",
      title: "Reclassify",
    })
    // A kind-only change behaves the same as a title-only change: one new
    // version row with the unchanged content and one artifact.updated event
    // naming the field that changed.
    const titleOnly = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "Title only",
    })
    await updateArtifact(db, owner.actor, {
      artifactId: titleOnly.id,
      expectedVersion: 1,
      now: new Date("2026-09-01T11:00:00Z"),
      title: "Renamed",
    })
    const kindVersions = await versionsForArtifact(db, created.id)
    expect(kindVersions).toHaveLength(2)
    expect(kindVersions[1]).toMatchObject({
      bodyMarkdown: "# Same body",
      title: "Reclassify",
      version: 2,
    })
    const titleVersions = await versionsForArtifact(db, titleOnly.id)
    expect(titleVersions).toHaveLength(2)
    const kindEvent = (await eventsForArtifact(db, created.id)).find(
      (event) => event.type === "artifact.updated",
    )
    const titleEvent = (await eventsForArtifact(db, titleOnly.id)).find(
      (event) => event.type === "artifact.updated",
    )
    expect(JSON.parse(kindEvent?.payload ?? "{}")).toEqual({
      changed: ["kind"],
      version: 2,
    })
    expect(JSON.parse(titleEvent?.payload ?? "{}")).toEqual({
      changed: ["title"],
      version: 2,
    })
  })

  test("keeps the kind change inside the same optimistic version and event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Mixed change",
    })
    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: created.id,
        expectedVersion: 1,
        kind: "epic",
      }),
    ).resolves.toMatchObject({ currentVersion: 2, kind: "epic" })

    // A stale expectedVersion is refused before the kind write reaches the row.
    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: created.id,
        expectedVersion: 1,
        kind: "research",
      }),
    ).rejects.toMatchObject({
      key: "errors.artifact.versionConflict",
      status: 409,
    })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({ currentVersion: 2, kind: "epic" })
    expect(await versionsForArtifact(db, created.id)).toHaveLength(2)
    expect(
      (await eventsForArtifact(db, created.id)).filter(
        (event) => event.type === "artifact.updated",
      ),
    ).toHaveLength(1)

    // An invalid kind is refused like at creation, without touching the row.
    await expect(
      updateArtifact(
        db,
        owner.actor,
        JSON.parse(
          JSON.stringify({ artifactId: created.id, kind: "not-a-kind" }),
        ),
      ),
    ).rejects.toMatchObject({ key: "errors.artifact.invalidKind" })
    const noOp = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      expectedVersion: 2,
      kind: "epic",
    })
    expect(noOp).toMatchObject({ currentVersion: 2, kind: "epic" })
    expect(await versionsForArtifact(db, created.id)).toHaveLength(2)
    expect(
      (await eventsForArtifact(db, created.id)).filter(
        (event) => event.type === "artifact.updated",
      ),
    ).toHaveLength(1)
  })

  test("findArtifactLinkByTarget resolves the stored link without crossing workspaces", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "doc",
      title: "Target links",
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Target issue",
    })
    const issueLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: issue.id, type: "issue" },
    })
    expect(
      await findArtifactLinkByTarget(db, owner.actor, {
        artifactId: document.id,
        target: { id: issue.id, type: "issue" },
      }),
    ).toEqual({ linkId: issueLink.id })

    // URL targets match only after the same normalization and masking
    // linkArtifact applies before storing: the same raw URL (padded here)
    // resolves to the stored link.
    const urlLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: {
        type: "url",
        url: "https://example.com/doc?token=secret&view=full",
      },
    })
    expect(
      await findArtifactLinkByTarget(db, owner.actor, {
        artifactId: document.id,
        target: {
          type: "url",
          url: " https://example.com/doc?token=secret&view=full ",
        },
      }),
    ).toEqual({ linkId: urlLink.id })

    // A target that was never linked, a link of another type, an
    // unnormalizable URL and an artifact from another workspace all answer
    // with the same not-found key the unlink uses.
    await expect(
      findArtifactLinkByTarget(db, owner.actor, {
        artifactId: document.id,
        target: { id: "never-linked", type: "project" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      findArtifactLinkByTarget(db, owner.actor, {
        artifactId: document.id,
        target: { id: issue.id, type: "milestone" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      findArtifactLinkByTarget(db, owner.actor, {
        artifactId: document.id,
        target: { type: "url", url: "not a url" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    const foreignDocument = await createArtifact(db, outside.actor, {
      kind: "doc",
      title: "Foreign target links",
    })
    await expect(
      findArtifactLinkByTarget(db, owner.actor, {
        artifactId: foreignDocument.id,
        target: { id: issue.id, type: "issue" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
  })

  test("creates workspace-scoped links, resolves their titles, and stores only masked URLs", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Delivery",
    })
    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "Strategy",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Launch",
      projectId: project.id,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Fix authentication",
    })
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Linked document",
    })
    const projectLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: project.id, type: "project" },
    })
    await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: initiative.id, type: "initiative" },
    })
    await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: milestone.id, type: "milestone" },
    })
    await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: issue.id, type: "issue" },
    })
    const urlLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: {
        label: "  Merge request  ",
        type: "url",
        url: "https://example.com/pr/5?access_token=secret-token#code=frag-secret",
      },
    })

    expect(projectLink.title).toBe("Delivery")
    expect(urlLink).toMatchObject({
      label: "Merge request",
      missing: false,
      title: "Merge request",
      targetId: null,
      targetType: "url",
      url: "https://example.com/pr/5?access_token=REDACTED#code=REDACTED",
    })
    const benignUrls = [
      "https://example.com/docs/BEARER",
      "https://example.com/docs/bearer",
      "https://example.com/docs/BEARERTOKEN",
      "https://example.com/BEARERS",
      "https://bearer.example/docs",
      "https://x.io/?q=bearer+of+words",
      "https://x.io/?q=BEARER",
      "https://github.com/o/r/pull/12?tab=files",
    ]
    for (const url of benignUrls) {
      const link = await linkArtifact(db, owner.actor, {
        artifactId: document.id,
        target: { type: "url", url },
      })
      const [persisted] = await db
        .select()
        .from(artifactLink)
        .where(eq(artifactLink.id, link.id))
      expect(persisted?.url).toBe(url)
      expect(persisted?.targetKey).toBe(url)
    }
    const detail = await getArtifact(db, owner.actor, document.id)
    expect(detail.links.map((link) => link.title)).toEqual(
      expect.arrayContaining([
        "Delivery",
        "Strategy",
        "Launch",
        `${issue.key} · Fix authentication`,
        "Merge request",
      ]),
    )
    const links = await db.select().from(artifactLink)
    const events = await eventsForArtifact(db, document.id)
    const eventPayloads = events.map((event) => JSON.parse(event.payload))
    expect(JSON.stringify({ eventPayloads, links })).not.toContain(
      "secret-token",
    )
    expect(JSON.stringify({ eventPayloads, links })).not.toContain(
      "frag-secret",
    )
    expect(eventPayloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          linkId: urlLink.id,
          targetType: "url",
        }),
      ]),
    )
    expect(
      eventPayloads.find((payload) => payload.linkId === urlLink.id),
    ).toEqual({
      linkId: urlLink.id,
      targetType: "url",
    })
    expect(urlLink.url).toBe(
      "https://example.com/pr/5?access_token=REDACTED#code=REDACTED",
    )
  })

  test("masks control-split Bearer links before persisting URLs and audit events", async () => {
    // Mutation captured: dropping control-aware Bearer inspection persists the credential in url and targetKey.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Control-split URL",
    })
    const controls = ["\t", "\n", "\r", "\v", "\f", "\u0000", "\u007f"]
    const prefixes = ["bearer", "BEARER", "BeArEr"]
    const depths = [0, 1, 5]
    let sequence = 0

    for (const control of controls) {
      for (const separator of [" ", ...controls]) {
        for (const depth of depths) {
          const prefix = prefixes[sequence % prefixes.length] ?? "Bearer"
          const split = (sequence % (prefix.length - 1)) + 1
          const credential =
            prefix.slice(0, split) +
            control +
            prefix.slice(split) +
            separator +
            "syntheticcredential123"
          let encoded = credential
          for (let index = 0; index < depth; index += 1) {
            encoded = encodeURIComponent(encoded)
          }
          const link = await linkArtifact(db, owner.actor, {
            artifactId: document.id,
            target: {
              type: "url",
              url: `https://example.com/callback?note=${encoded}&case=${sequence}`,
            },
          })
          const [persisted] = await db
            .select()
            .from(artifactLink)
            .where(eq(artifactLink.id, link.id))
          expect(link.url).toBe(
            `https://example.com/callback?note=REDACTED&case=${sequence}`,
          )
          expect(persisted?.url).toBe(link.url)
          expect(persisted?.targetKey).toBe(link.url)
          sequence += 1
        }
      }
    }

    const eventsBeforeRejectedPaths = await eventsForArtifact(db, document.id)
    const linksBeforeRejectedPaths = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.artifactId, document.id))
    for (const [controlIndex, control] of controls.entries()) {
      const prefix = prefixes[controlIndex % prefixes.length] ?? "Bearer"
      const credential = `${prefix.slice(0, 1)}${control}${prefix.slice(1)}\vsyntheticcredential123`
      for (const depth of depths) {
        let encoded = credential
        for (let index = 0; index < depth; index += 1) {
          encoded = encodeURIComponent(encoded)
        }
        await expect(
          linkArtifact(db, owner.actor, {
            artifactId: document.id,
            target: { type: "url", url: `https://example.com/path/${encoded}` },
          }),
        ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })
        expect(
          await db
            .select()
            .from(artifactLink)
            .where(eq(artifactLink.artifactId, document.id)),
        ).toHaveLength(linksBeforeRejectedPaths.length)
        expect(await eventsForArtifact(db, document.id)).toHaveLength(
          eventsBeforeRejectedPaths.length,
        )
      }
    }

    expect(
      JSON.stringify(await eventsForArtifact(db, document.id)),
    ).not.toContain("syntheticcredential123")
    expect(sequence).toBe(
      controls.length * (controls.length + 1) * depths.length,
    )
  })

  test("keeps free text out of create, initial link, standalone link and unlink event payloads", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const markers = {
      initialLabel: "Bearer initial-label-secret-marker",
      initialPath: "initial-path-free-marker",
      initialQuery: "initial-nested-query-free-marker",
      standaloneLabel: "Bearer standalone-label-secret-marker",
      standalonePath: "standalone-path-free-marker",
      standaloneQuery: "standalone-nested-query-free-marker",
      title: "artifact-title-free-marker",
    }
    const initialUrl = `https://example.com/review/${markers.initialPath}?redirect=https%3A%2F%2Fnested.example%2F%3Fnote%3D${markers.initialQuery}`
    const standaloneUrl = `https://example.com/review/${markers.standalonePath}?redirect=https%3A%2F%2Fnested.example%2F%3Fnote%3D${markers.standaloneQuery}`
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      links: [
        {
          target: { label: markers.initialLabel, type: "url", url: initialUrl },
        },
      ],
      title: `Artifact ${markers.title}`,
    })
    const initialLink = document.links.find((link) => link.url === initialUrl)
    expect(initialLink).toBeDefined()
    if (!initialLink) throw new Error("initial URL fixture missing")

    const standaloneLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: {
        label: markers.standaloneLabel,
        type: "url",
        url: standaloneUrl,
      },
    })
    const [standaloneCanonicalLink] = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.id, standaloneLink.id))
    expect(standaloneCanonicalLink).toMatchObject({
      label: markers.standaloneLabel,
      url: standaloneUrl,
    })
    await unlinkArtifact(db, owner.actor, {
      artifactId: document.id,
      linkId: standaloneLink.id,
    })

    const canonicalLinks = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.artifactId, document.id))
    expect(canonicalLinks).toEqual([
      expect.objectContaining({
        id: initialLink.id,
        label: markers.initialLabel,
        url: initialUrl,
      }),
    ])
    const events = await eventsForArtifact(db, document.id)
    expect(events.map((event) => event.type).sort()).toEqual(
      [
        "artifact.created",
        "artifact.linked",
        "artifact.linked",
        "artifact.unlinked",
      ].sort(),
    )
    const createdEvent = events.find(
      (event) => event.type === "artifact.created",
    )
    const linkedInitialEvent = events.find(
      (event) =>
        event.type === "artifact.linked" &&
        JSON.parse(event.payload).linkId === initialLink.id,
    )
    const linkedStandaloneEvent = events.find(
      (event) =>
        event.type === "artifact.linked" &&
        JSON.parse(event.payload).linkId === standaloneLink.id,
    )
    const unlinkedStandaloneEvent = events.find(
      (event) => event.type === "artifact.unlinked",
    )
    expect(JSON.parse(createdEvent?.payload ?? "{}")).toEqual({
      kind: "spec",
      version: 1,
    })
    expect(JSON.parse(linkedInitialEvent?.payload ?? "{}")).toEqual({
      linkId: initialLink.id,
      targetType: "url",
    })
    expect(JSON.parse(linkedStandaloneEvent?.payload ?? "{}")).toEqual({
      linkId: standaloneLink.id,
      targetType: "url",
    })
    expect(JSON.parse(unlinkedStandaloneEvent?.payload ?? "{}")).toEqual({
      linkId: standaloneLink.id,
      targetType: "url",
    })
    const eventPayloads = events.map((event) => event.payload).join("\n")
    for (const marker of Object.values(markers)) {
      expect(eventPayloads).not.toContain(marker)
    }
  })

  test("returns the linked milestone project id with its title", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Delivery",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Launch",
      projectId: project.id,
    })
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Launch plan",
    })
    await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: milestone.id, type: "milestone" },
    })

    const detail = await getArtifact(db, owner.actor, document.id)
    expect(
      detail.links.find((link) => link.targetId === milestone.id),
    ).toMatchObject({
      projectId: project.id,
      targetType: "milestone",
      title: milestone.name,
    })
  })

  test("links intakes and agent runs with workspace scoping, redaction, filters and tombstones", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Intake and run links",
    })
    const ownerIntake = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Customer request",
    })
    const outsideIntake = await createIntake(db, {
      actor: outside.actor,
      teamId: outside.teamId,
      title: "Private request",
    })
    const ownerRun = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Review the request",
      provider: "fake",
    })
    const outsideRun = await startAgentRun(db, outside.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Private run",
      provider: "fake",
    })

    const intakeLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: ownerIntake.id, type: "intake" },
    })
    const runLink = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: ownerRun.id, type: "agent_run" },
    })
    await db
      .update(agentRun)
      .set({ prompt: "Authorization: Bearer raw-run-secret" })
      .where(eq(agentRun.id, ownerRun.id))

    expect(intakeLink).toMatchObject({
      missing: false,
      targetType: "intake",
      title: "Customer request",
    })
    expect(runLink).toMatchObject({
      missing: false,
      targetType: "agent_run",
      title: "Review the request",
    })
    const detail = await getArtifact(db, owner.actor, document.id)
    expect(detail.links.find((link) => link.id === runLink.id)?.title).toBe(
      "Authorization: Bearer [redacted]",
    )
    expect(JSON.stringify(detail.links)).not.toContain("raw-run-secret")
    await expect(
      listArtifacts(db, owner.actor, { intakeId: ownerIntake.id }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: document.id })],
    })
    await expect(
      listArtifacts(db, owner.actor, { agentRunId: ownerRun.id }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: document.id })],
    })
    await expect(
      listArtifacts(db, owner.actor, { intakeId: outsideIntake.id }),
    ).resolves.toMatchObject({ items: [] })
    await expect(
      listArtifacts(db, owner.actor, { agentRunId: outsideRun.id }),
    ).resolves.toMatchObject({ items: [] })

    for (const target of [
      { id: outsideIntake.id, type: "intake" as const },
      { id: outsideRun.id, type: "agent_run" as const },
      { id: "missing-intake", type: "intake" as const },
      { id: "missing-run", type: "agent_run" as const },
    ]) {
      await expect(
        linkArtifact(db, owner.actor, { artifactId: document.id, target }),
      ).rejects.toMatchObject({ key: "errors.artifact.linkTargetNotFound" })
    }

    await unlinkArtifact(db, owner.actor, {
      artifactId: document.id,
      linkId: intakeLink.id,
    })
    expect(
      (await eventsForArtifact(db, document.id))
        .filter((event) => event.type === "artifact.unlinked")
        .map((event) => JSON.parse(event.payload)),
    ).toContainEqual(
      expect.objectContaining({
        targetId: ownerIntake.id,
        targetType: "intake",
      }),
    )

    await trashArtifact(db, owner.actor, { artifactId: document.id })
    await expect(
      listArtifacts(db, owner.actor, { agentRunId: ownerRun.id }),
    ).resolves.toMatchObject({ items: [] })
    await expect(
      listArtifacts(db, owner.actor, {
        agentRunId: ownerRun.id,
        deleted: true,
      }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: document.id })],
    })
    expect(
      await db.select().from(intake).where(eq(intake.id, ownerIntake.id)),
    ).toHaveLength(1)
  })

  test("rejects duplicate or cross-workspace targets and invalid external URLs", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const artifact = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Links",
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Local",
    })
    const outsideProject = await createProject(db, {
      actor: outside.actor,
      name: "Private",
    })
    await linkArtifact(db, owner.actor, {
      artifactId: artifact.id,
      target: { id: project.id, type: "project" },
    })

    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: artifact.id,
        target: { id: project.id, type: "project" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.linkDuplicate" })
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: artifact.id,
        target: { id: outsideProject.id, type: "project" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.linkTargetNotFound" })
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: artifact.id,
        target: { type: "url", url: "ftp://example.com/file" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: artifact.id,
        target: { type: "url", url: "https://user:password@example.com/" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })
  })

  // Mutation captured: skipping nested URL normalization persists an inner credential marker.
  test("persists normalized nested external URLs with their redirect still usable", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Nested URL redaction",
    })
    const nestedUrl =
      "https://nested.example/review?access_token=known-nested-marker&view=full"
    const link = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: {
        type: "url",
        url: `https://outer.example/redirect?next=${encodeURIComponent(nestedUrl)}`,
      },
    })
    const [persisted] = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.id, link.id))

    expect(persisted?.url).toBe(link.url)
    expect(persisted?.url).not.toContain("known-nested-marker")
    const redirect = new URL(persisted?.url ?? "").searchParams.get("next")
    expect(redirect).toBe(
      "https://nested.example/review?access_token=REDACTED&view=full",
    )
    expect(() => new URL(redirect ?? "")).not.toThrow()
  })

  // Mutation captured: skipping normalization before either insert persists a decodable credential signature.
  test("normalizes URLs from artifact creation and linkArtifact before persistence", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    let encodedCreateSignature = "ghp_1234567890abcdef".replace("g", "%67")
    for (let index = 1; index < 5; index += 1) {
      encodedCreateSignature = encodeURIComponent(encodedCreateSignature)
    }
    const created = await createArtifact(db, owner.actor, {
      kind: "spec",
      links: [
        {
          target: {
            type: "url",
            url: `https://example.com/review?note=${encodedCreateSignature}&author=reviewer`,
          },
        },
      ],
      title: "URL normalization",
    })
    const initialLink = created.links.find((item) => item.targetType === "url")
    expect(initialLink?.url).toBe(
      "https://example.com/review?note=REDACTED&author=reviewer",
    )
    const [persistedCreateLink] = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.id, initialLink?.id ?? ""))
    expect(persistedCreateLink?.url).toBe(initialLink?.url)

    let encodedLinkSignature = "ghp_fedcba0987654321".replace("g", "%67")
    for (let index = 1; index < 5; index += 1) {
      encodedLinkSignature = encodeURIComponent(encodedLinkSignature)
    }
    const linked = await linkArtifact(db, owner.actor, {
      artifactId: created.id,
      target: {
        type: "url",
        url: `https://example.com/callback?note=${encodedLinkSignature}&view=full`,
      },
    })
    expect(linked.url).toBe(
      "https://example.com/callback?note=REDACTED&view=full",
    )

    const [persistedLinkedUrl] = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.id, linked.id))
    expect(persistedLinkedUrl?.url).toBe(linked.url)

    const nested = "https://nested.example/callback?view=full"
    let overEncoded = nested
    for (let index = 0; index < 4; index += 1) {
      overEncoded = encodeURIComponent(overEncoded)
    }
    await expect(
      createArtifact(db, owner.actor, {
        kind: "spec",
        links: [
          {
            target: {
              type: "url",
              url: `https://example.com/?redirect=${overEncoded}`,
            },
          },
        ],
        title: "Rejected nested URL",
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: created.id,
        target: {
          type: "url",
          url: `https://example.com/#redirect=${overEncoded}`,
        },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })

    for (const depth of [3, 4, 5]) {
      let encodedPathSignature = "ghp_1234567890abcdef".replace("g", "%67")
      for (let index = 1; index < depth; index += 1) {
        encodedPathSignature = encodeURIComponent(encodedPathSignature)
      }
      await expect(
        linkArtifact(db, owner.actor, {
          artifactId: created.id,
          target: {
            type: "url",
            url: `https://example.com/path/${encodedPathSignature}`,
          },
        }),
      ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })
    }

    let encodedBearer = "Bearer%09a%09syntheticcredential123"
    for (let index = 1; index < 5; index += 1) {
      encodedBearer = encodeURIComponent(encodedBearer)
    }
    const bearerLink = await linkArtifact(db, owner.actor, {
      artifactId: created.id,
      target: {
        type: "url",
        url: `https://example.com/callback?note=${encodedBearer}`,
      },
    })
    const [persistedBearer] = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.id, bearerLink.id))
    expect(persistedBearer?.url).toBe(
      "https://example.com/callback?note=REDACTED",
    )
    expect(persistedBearer?.url).not.toContain("syntheticcredential123")
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: created.id,
        target: {
          type: "url",
          url: `https://example.com/path/${encodedBearer}`,
        },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.urlInvalid" })

    const outside = await seedOwner(db)
    await expect(
      linkArtifact(db, outside.actor, {
        artifactId: created.id,
        target: { type: "url", url: "https://example.com/?author=reviewer" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    expect(
      JSON.stringify(await getArtifact(db, owner.actor, created.id)),
    ).not.toContain("ghp_1234567890abcdef")
    expect(
      JSON.stringify(await getArtifact(db, owner.actor, created.id)),
    ).not.toContain("ghp_fedcba0987654321")
    const payloads = (await eventsForArtifact(db, created.id))
      .map((event) => event.payload)
      .join("\n")
    expect(payloads).not.toContain("ghp_")
    expect(payloads).not.toContain("example.com")
  })

  test("unlinks atomically and records the removed target in activity", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Delivery",
    })
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Unlink",
    })
    const link = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: project.id, type: "project" },
    })

    await expect(
      unlinkArtifact(db, owner.actor, {
        artifactId: document.id,
        linkId: link.id,
      }),
    ).resolves.toBeUndefined()
    expect(
      await db.select().from(artifactLink).where(eq(artifactLink.id, link.id)),
    ).toEqual([])
    const events = await eventsForArtifact(db, document.id)
    const unlinked = events.find((event) => event.type === "artifact.unlinked")
    expect(JSON.parse(unlinked?.payload ?? "{}")).toMatchObject({
      linkId: link.id,
      targetId: project.id,
      targetType: "project",
    })
  })

  test("treats % and _ in the title search as literal characters", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const percent = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "100% rollout",
    })
    const underscore = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "snake_case notes",
    })
    await createArtifact(db, owner.actor, { kind: "spec", title: "Plain" })

    const byPercent = await listArtifacts(db, owner.actor, { query: "%" })
    expect(byPercent.items.map((item) => item.id)).toEqual([percent.id])
    const byUnderscore = await listArtifacts(db, owner.actor, { query: "_" })
    expect(byUnderscore.items.map((item) => item.id)).toEqual([underscore.id])
  })

  test("a full version names the actor but not the api key behind it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const agent = {
      ...owner.actor,
      credentialId: "key_hidden",
      kind: "ai_agent" as const,
    }
    const created = await createArtifact(db, agent, {
      kind: "spec",
      title: "By agent",
    })

    const version = await getArtifactVersion(db, owner.actor, created.id, 1)
    expect(version.actor).toMatchObject({ id: owner.userId, kind: "ai_agent" })
    expect(JSON.stringify(version)).not.toContain("key_hidden")
  })

  test("lists by kind, project, and case-insensitive title; hides archived and pages without repeats", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Linked project",
    })
    const first = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "Platform architecture",
    })
    const second = await createArtifact(db, owner.actor, {
      kind: "retro",
      now: new Date("2026-09-02T10:00:00Z"),
      title: "Platform review",
    })
    const archived = await createArtifact(db, owner.actor, {
      kind: "spec",
      now: new Date("2026-09-03T10:00:00Z"),
      status: "archived",
      title: "Platform archived",
    })
    await linkArtifact(db, owner.actor, {
      artifactId: second.id,
      target: { id: project.id, type: "project" },
    })

    const defaultPage = await listArtifacts(db, owner.actor, { limit: 1 })
    expect(defaultPage.items.map((item) => item.id)).not.toContain(archived.id)
    expect(defaultPage.items[0]?.projects).toEqual([
      { id: project.id, name: "Linked project" },
    ])
    expect(defaultPage.nextCursor).not.toBeNull()
    const nextPage = await listArtifacts(db, owner.actor, {
      cursor: defaultPage.nextCursor ?? undefined,
      limit: 1,
    })
    expect(nextPage.items.map((item) => item.id)).not.toEqual(
      expect.arrayContaining(defaultPage.items.map((item) => item.id)),
    )
    expect(
      [...defaultPage.items, ...nextPage.items].map((item) => item.id),
    ).toContain(first.id)
    await expect(
      listArtifacts(db, owner.actor, { kind: "spec" }),
    ).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: first.id }),
      ]),
    })
    await expect(
      listArtifacts(db, owner.actor, { projectId: project.id }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: second.id })],
    })
    await expect(
      listArtifacts(db, owner.actor, { query: "pLaTfOrM" }),
    ).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: first.id }),
      ]),
    })
    await expect(
      listArtifacts(db, owner.actor, { status: "archived" }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: archived.id })],
    })
  })

  test("filters first-level fields by exact JSON type, key, workspace, and page", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const hostileKey = `field 'quoted" ] $.x OR 1=1 --`
    const stringValue = await createArtifact(db, owner.actor, {
      fields: { [hostileKey]: "1" },
      kind: "spec",
      title: "String field",
    })
    const numberValue = await createArtifact(db, owner.actor, {
      fields: { [hostileKey]: 1 },
      kind: "spec",
      title: "Number field",
    })
    const booleanValue = await createArtifact(db, owner.actor, {
      fields: { [hostileKey]: true },
      kind: "spec",
      title: "Boolean field",
    })
    const nullValue = await createArtifact(db, owner.actor, {
      fields: { [hostileKey]: null },
      kind: "spec",
      title: "Null field",
    })
    await createArtifact(db, owner.actor, {
      fields: { nested: { [hostileKey]: "1" } },
      kind: "spec",
      title: "Nested field",
    })
    await createArtifact(db, owner.actor, {
      fields: { different: "1" },
      kind: "spec",
      title: "Absent field",
    })
    const foreignString = await createArtifact(db, outside.actor, {
      fields: { [hostileKey]: "1" },
      kind: "spec",
      title: "Foreign string field",
    })

    const query = (value: string | number | boolean | null) =>
      listArtifacts(db, owner.actor, { field: { key: hostileKey, value } })
    await expect(query("1")).resolves.toMatchObject({
      items: [expect.objectContaining({ id: stringValue.id })],
    })
    await expect(query(1)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: numberValue.id })],
    })
    await expect(query(true)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: booleanValue.id })],
    })
    await expect(query(null)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: nullValue.id })],
    })
    const visible = await query("1")
    expect(visible.items.map((item) => item.id)).not.toContain(foreignString.id)

    const olderMatch = await createArtifact(db, owner.actor, {
      fields: { bucket: "page" },
      kind: "spec",
      now: new Date("2026-09-01T10:00:00Z"),
      title: "Older match",
    })
    const newerMatch = await createArtifact(db, owner.actor, {
      fields: { bucket: "page" },
      kind: "spec",
      now: new Date("2026-09-02T10:00:00Z"),
      title: "Newer match",
    })
    await createArtifact(db, owner.actor, {
      fields: { bucket: "other" },
      kind: "spec",
      now: new Date("2026-09-03T10:00:00Z"),
      title: "Newer non-match",
    })
    await createArtifact(db, owner.actor, {
      fields: { bucket: "page" },
      kind: "retro",
      now: new Date("2026-09-04T10:00:00Z"),
      title: "Newer other kind",
    })
    const firstPage = await listArtifacts(db, owner.actor, {
      field: { key: "bucket", value: "page" },
      kind: "spec",
      limit: 1,
    })
    expect(firstPage.items.map((item) => item.id)).toEqual([newerMatch.id])
    expect(firstPage.nextCursor).not.toBeNull()
    const secondPage = await listArtifacts(db, owner.actor, {
      cursor: firstPage.nextCursor ?? undefined,
      field: { key: "bucket", value: "page" },
      kind: "spec",
      limit: 1,
    })
    expect(secondPage.items.map((item) => item.id)).toEqual([olderMatch.id])
    expect(secondPage.nextCursor).toBeNull()
  })

  test("rejects field filters outside the persisted JSON byte limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    await expect(
      listArtifacts(db, owner.actor, { field: { key: "", value: "value" } }),
    ).rejects.toMatchObject({ key: "errors.artifact.fieldsInvalid" })
    await expect(
      listArtifacts(db, owner.actor, {
        field: { key: "k".repeat(16_384), value: "value" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.fieldsInvalid" })
  })

  test("hides foreign documents for get, update, link, and version reads", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Private",
    })

    await expect(
      getArtifact(db, outside.actor, document.id),
    ).rejects.toMatchObject({
      key: "errors.artifact.notFound",
    })
    await expect(
      updateArtifact(db, outside.actor, {
        artifactId: document.id,
        title: "Probe",
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      linkArtifact(db, outside.actor, {
        artifactId: document.id,
        target: { type: "url", url: "https://example.com/" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      listArtifactVersions(db, outside.actor, document.id),
    ).rejects.toMatchObject({
      key: "errors.artifact.notFound",
    })
    await expect(
      getArtifactVersion(db, outside.actor, document.id, 1),
    ).rejects.toMatchObject({
      key: "errors.artifact.notFound",
    })
    await expect(listArtifacts(db, outside.actor)).resolves.toMatchObject({
      items: [],
    })
  })

  test("tombstones hide normal reads and mutations, then restore archived state without changing history", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Delivery",
    })
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      status: "archived",
      title: "Archived document",
    })
    const activeDocument = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Active document",
    })
    await expect(listArtifacts(db, owner.actor)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: activeDocument.id })],
    })
    const link = await linkArtifact(db, owner.actor, {
      artifactId: document.id,
      target: { id: project.id, type: "project" },
    })
    const originalVersions = await versionsForArtifact(db, document.id)
    const originalLinks = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.artifactId, document.id))

    await trashArtifact(db, owner.actor, {
      artifactId: document.id,
      now: new Date("2026-09-10T10:00:00Z"),
    })
    await trashArtifact(db, owner.actor, {
      artifactId: activeDocument.id,
      now: new Date("2026-09-10T10:01:00Z"),
    })

    const [trashed] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, document.id))
    expect(trashed).toMatchObject({
      deletedByUserId: owner.userId,
      deletedAt: new Date("2026-09-10T10:00:00Z"),
      status: "archived",
    })
    await expect(listArtifacts(db, owner.actor)).resolves.toMatchObject({
      items: [],
    })
    await expect(
      listArtifacts(db, owner.actor, { deleted: true }),
    ).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: document.id, status: "archived" }),
        expect.objectContaining({ id: activeDocument.id, status: "draft" }),
      ]),
    })
    await expect(
      getArtifact(db, owner.actor, document.id),
    ).rejects.toMatchObject({
      key: "errors.artifact.notFound",
    })
    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: document.id,
        title: "Must stay hidden",
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      linkArtifact(db, owner.actor, {
        artifactId: document.id,
        target: { type: "url", url: "https://example.com/" },
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      unlinkArtifact(db, owner.actor, {
        artifactId: document.id,
        linkId: link.id,
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      listArtifactVersions(db, owner.actor, document.id),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await expect(
      getArtifactVersion(db, owner.actor, document.id, 1),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    expect(await versionsForArtifact(db, document.id)).toEqual(originalVersions)
    expect(
      await db
        .select()
        .from(artifactLink)
        .where(eq(artifactLink.artifactId, document.id)),
    ).toEqual(originalLinks)

    await restoreArtifact(db, owner.actor, {
      artifactId: document.id,
      now: new Date("2026-09-11T10:00:00Z"),
    })

    await expect(
      getArtifact(db, owner.actor, document.id),
    ).resolves.toMatchObject({
      id: document.id,
      status: "archived",
      title: "Archived document",
    })
    await expect(listArtifacts(db, owner.actor)).resolves.toMatchObject({
      items: [],
    })
    await expect(
      listArtifacts(db, owner.actor, { status: "archived" }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: document.id })],
    })
    await expect(
      listArtifacts(db, owner.actor, { deleted: true }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ id: activeDocument.id })],
    })
    const [restored] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, document.id))
    expect(restored).toMatchObject({ deletedAt: null, deletedByUserId: null })
    expect(await versionsForArtifact(db, document.id)).toEqual(originalVersions)
    expect(
      await db
        .select()
        .from(artifactLink)
        .where(eq(artifactLink.artifactId, document.id)),
    ).toEqual(originalLinks)
    expect(
      (await eventsForArtifact(db, document.id)).map((event) => event.type),
    ).toContain("artifact.deleted")
    expect(
      (await eventsForArtifact(db, document.id)).map((event) => event.type),
    ).toContain("artifact.restored")
    await restoreArtifact(db, owner.actor, { artifactId: activeDocument.id })
    await expect(listArtifacts(db, owner.actor)).resolves.toMatchObject({
      items: [expect.objectContaining({ id: activeDocument.id })],
    })
  })

  test("trash and restore are workspace scoped and require write access", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outside = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Private",
    })

    await expect(
      trashArtifact(db, outside.actor, { artifactId: document.id }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await trashArtifact(db, owner.actor, { artifactId: document.id })
    await expect(
      restoreArtifact(db, outside.actor, { artifactId: document.id }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    await restoreArtifact(db, member.actor, { artifactId: document.id })
    await expect(
      getArtifact(db, owner.actor, document.id),
    ).resolves.toMatchObject({
      id: document.id,
    })
  })

  test("a stale concurrent trash attempt records only the winning event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Concurrent trash",
    })
    const interleavedDb = beforeFirstBatch(db, () =>
      trashArtifact(db, owner.actor, { artifactId: document.id }),
    )

    await expect(
      trashArtifact(interleavedDb, owner.actor, { artifactId: document.id }),
    ).rejects.toMatchObject({
      key: "errors.artifact.versionConflict",
      status: 409,
    })
    const events = await eventsForArtifact(db, document.id)
    expect(
      events.filter((event) => event.type === "artifact.deleted"),
    ).toHaveLength(1)
    const [trashed] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, document.id))
    expect(trashed?.deletedAt).toBeInstanceOf(Date)
  })

  test("persists the complete actor identity for an AI-authored version and event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const agent = {
      ...owner.actor,
      credentialId: "key_artifact_1",
      kind: "ai_agent" as const,
    }
    const created = await createArtifact(db, agent, {
      kind: "spec",
      title: "AI document",
    })
    const [version] = await versionsForArtifact(db, created.id)
    const events = await eventsForArtifact(db, created.id)

    expect(version).toMatchObject({
      actorCredentialId: "key_artifact_1",
      actorKind: "ai_agent",
      actorUserId: owner.userId,
    })
    expect(events[0]).toMatchObject({
      actorCredentialId: "key_artifact_1",
      actorKind: "ai_agent",
      actorUserId: owner.userId,
    })
  })

  test("rolls back artifact and version when the creation event fails", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await db.run(sql`
      create trigger fail_artifact_created before insert on activity_event
      when new.type = 'artifact.created'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      createArtifact(db, owner.actor, { kind: "spec", title: "Rollback" }),
    ).rejects.toThrow(/injected/)
    expect(await db.select().from(artifact)).toEqual([])
    expect(await db.select().from(artifactVersion)).toEqual([])
  })

  test("creates doc and research artifacts and filters them by kind", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const research = await createArtifact(db, owner.actor, {
      kind: "research",
      title: "Architecture research",
    })
    const doc = await createArtifact(db, owner.actor, {
      kind: "doc",
      title: "Notes document",
    })
    const spec = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Unchanged spec",
    })
    expect(research.kind).toBe("research")
    expect(doc.kind).toBe("doc")
    const byResearch = await listArtifacts(db, owner.actor, {
      kind: "research",
    })
    expect(byResearch.items.map((item) => item.id)).toEqual([research.id])
    const byDoc = await listArtifacts(db, owner.actor, { kind: "doc" })
    expect(byDoc.items.map((item) => item.id)).toEqual([doc.id])
    const bySpec = await listArtifacts(db, owner.actor, { kind: "spec" })
    expect(bySpec.items.map((item) => item.id)).toEqual([spec.id])
    // The kinds survive a round trip through the detail view.
    expect((await getArtifact(db, owner.actor, doc.id)).kind).toBe("doc")
  })
})

describe("artifact write base (CIN-89)", () => {
  const toolById = (id: string) => {
    const item = ARTIFACT_TOOLS.find((candidate) => candidate.id === id)
    if (!item) throw new Error(`unknown tool ${id}`)
    return item
  }
  const toolText = (result: { content: Array<{ text?: string }> }) =>
    JSON.parse(result.content[0]?.text ?? "null") as Record<string, unknown>

  /** One silent room step, in the shape the hub sends it: the body moves
   * while the artifact stays at its published version. */
  function hubCheckpoint(input: {
    actor: WorkspaceActor
    artifactId: string
    bodyMarkdown: string
    db: ReturnType<typeof createMemoryDb>
    observedBodyMarkdown: string
    now: Date
  }) {
    return checkpointArtifactCollab(input.db, input.actor, {
      artifactId: input.artifactId,
      bodyMarkdown: input.bodyMarkdown,
      contributorUserIds: [input.actor.userId],
      generation: "generation-1",
      now: input.now,
      observedBodyMarkdown: input.observedBodyMarkdown,
      state: Buffer.from("room-state"),
    })
  }

  async function seeded(bodyMarkdown = "base body") {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createArtifact(db, owner.actor, {
      bodyMarkdown,
      kind: "doc",
      title: "Write base",
    })
    return { created, db, member, owner }
  }

  test("the detail carries the hash of the current body, refreshed by each write", async () => {
    const { created, db, owner } = await seeded()
    const detail = await getArtifact(db, owner.actor, created.id)
    expect(detail.bodyMarkdownHash).toBe(await contentHash("base body"))
    const saved = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      bodyMarkdown: "first body",
      expectedBodyMarkdownHash: detail.bodyMarkdownHash,
      expectedVersion: detail.currentVersion,
    })
    expect(saved.bodyMarkdownHash).toBe(await contentHash("first body"))
    const reread = await getArtifact(db, owner.actor, created.id)
    expect(reread.bodyMarkdownHash).toBe(await contentHash("first body"))
  })

  test("a body update carrying the current hash lands and records the version", async () => {
    const { created, db, owner } = await seeded()
    const base = await contentHash("base body")
    const saved = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      bodyMarkdown: "agent body",
      expectedBodyMarkdownHash: base,
    })
    expect(saved).toMatchObject({
      bodyMarkdown: "agent body",
      currentVersion: 2,
    })
    expect(await versionsForArtifact(db, created.id)).toHaveLength(2)
  })

  test("a stale body hash is refused and keeps the body, version and events", async () => {
    const { created, db, member, owner } = await seeded()
    const staleBase = await contentHash("base body")
    await hubCheckpoint({
      actor: member.actor,
      db,
      artifactId: created.id,
      bodyMarkdown: "hub edit",
      observedBodyMarkdown: "base body",
      now: new Date(Date.now() + 60_000),
    })
    const eventCount = (await eventsForArtifact(db, created.id)).length

    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: created.id,
        bodyMarkdown: "agent body",
        expectedBodyMarkdownHash: staleBase,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({
      key: "errors.artifact.versionConflict",
      status: 409,
    })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({
      bodyMarkdown: "hub edit",
      currentVersion: 1,
    })
    expect(await versionsForArtifact(db, created.id)).toHaveLength(1)
    expect(await eventsForArtifact(db, created.id)).toHaveLength(eventCount)
  })

  test("a malformed body hash is refused and preserves the current text", async () => {
    const { created, db, owner } = await seeded()
    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: created.id,
        bodyMarkdown: "agent body",
        expectedBodyMarkdownHash: "not-a-sha",
      }),
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({ bodyMarkdown: "base body" })
  })

  test("a legacy body update conflicts while the body diverged from its published version", async () => {
    const { created, db, member, owner } = await seeded()
    await hubCheckpoint({
      actor: member.actor,
      db,
      artifactId: created.id,
      bodyMarkdown: "hub edit",
      observedBodyMarkdown: "base body",
      now: new Date(Date.now() + 60_000),
    })
    await expect(
      updateArtifact(db, owner.actor, {
        artifactId: created.id,
        bodyMarkdown: "agent body",
      }),
    ).rejects.toMatchObject({
      key: "errors.artifact.versionConflict",
      status: 409,
    })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({ bodyMarkdown: "hub edit" })
  })

  test("a legacy body update still lands while the body matches its published version", async () => {
    const { created, db, owner } = await seeded()
    const saved = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      bodyMarkdown: "agent body",
    })
    expect(saved).toMatchObject({
      bodyMarkdown: "agent body",
      currentVersion: 2,
    })
  })

  test("title, status and owner changes are never blocked by a diverged body", async () => {
    const { created, db, member, owner } = await seeded()
    await hubCheckpoint({
      actor: member.actor,
      db,
      artifactId: created.id,
      bodyMarkdown: "hub edit",
      observedBodyMarkdown: "base body",
      now: new Date(Date.now() + 60_000),
    })
    const saved = await updateArtifact(db, owner.actor, {
      artifactId: created.id,
      expectedBodyMarkdownHash: "0".repeat(64),
      status: "published",
      title: "Renamed anyway",
    })
    // The bogus hash is never consulted (no bodyMarkdown in the write); the
    // title change bumps the version and records the room's body unchanged.
    expect(saved).toMatchObject({
      bodyMarkdown: "hub edit",
      currentVersion: 2,
      status: "published",
      title: "Renamed anyway",
    })
  })

  test("a checkpoint landing between the read and the batch conflicts the body write", async () => {
    // The race the guard must catch: the base was valid at the read, the
    // room moved before the batch ran.
    const { created, db, member, owner } = await seeded()
    const base = await contentHash("base body")
    const raced = beforeFirstBatch(db, async () => {
      await hubCheckpoint({
        actor: member.actor,
        artifactId: created.id,
        bodyMarkdown: "hub edit",
        db,
        observedBodyMarkdown: "base body",
        now: new Date(Date.now() + 60_000),
      })
    })
    await expect(
      updateArtifact(raced, owner.actor, {
        artifactId: created.id,
        bodyMarkdown: "agent body",
        expectedBodyMarkdownHash: base,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.versionConflict" })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({ bodyMarkdown: "hub edit" })
  })

  test("a body-only move after the read conflicts through the batch's body pin", async () => {
    // Discriminates the body pinned in the write guard: a write that moved
    // the text without touching the version keeps the stale write out.
    const { created, db, owner } = await seeded()
    const base = await contentHash("base body")
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(artifact)
        .set({ bodyMarkdown: "silent move" })
        .where(eq(artifact.id, created.id))
    })
    await expect(
      updateArtifact(raced, owner.actor, {
        artifactId: created.id,
        bodyMarkdown: "agent body",
        expectedBodyMarkdownHash: base,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.versionConflict" })
    await expect(
      getArtifact(db, owner.actor, created.id),
    ).resolves.toMatchObject({ bodyMarkdown: "silent move" })
  })

  test("update_artifact through the real MCP entry keeps the live room's text", async () => {
    const { created, db, member, owner } = await seeded("v one")
    const agent: McpActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["artifacts:read", "artifacts:write"] as ApiScope[],
    }
    // Two human sessions open the room; one edits and checkpoints.
    expect(
      (await openArtifactCollab(db, owner.actor, { artifactId: created.id }))
        .readOnly,
    ).toBe(false)
    const opened = await openArtifactCollab(db, member.actor, {
      artifactId: created.id,
    })
    expect(opened.bodyMarkdownHash).toBe(await contentHash("v one"))
    const before = toolText(
      await runTool(
        toolById("get_artifact"),
        { actor: agent, db },
        { artifactId: created.id },
      ),
    )
    expect(before.bodyMarkdownHash).toBe(await contentHash("v one"))
    await hubCheckpoint({
      actor: member.actor,
      db,
      artifactId: created.id,
      bodyMarkdown: "human edit",
      observedBodyMarkdown: "v one",
      now: new Date(Date.now() + 60_000),
    })
    const stale = await runTool(
      toolById("update_artifact"),
      { actor: agent, db },
      {
        artifactId: created.id,
        bodyMarkdown: "agent edit",
        expectedBodyMarkdownHash: before.bodyMarkdownHash,
        expectedVersion: before.currentVersion,
      },
    )
    expect(stale.isError).toBe(true)
    expect(toolText(stale)).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
    })
    const fresh = toolText(
      await runTool(
        toolById("get_artifact"),
        { actor: agent, db },
        { artifactId: created.id },
      ),
    )
    expect(fresh).toMatchObject({ bodyMarkdown: "human edit" })
    const retried = await runTool(
      toolById("update_artifact"),
      { actor: agent, db },
      {
        artifactId: created.id,
        bodyMarkdown: "merged edit",
        expectedBodyMarkdownHash: fresh.bodyMarkdownHash,
        expectedVersion: fresh.currentVersion,
      },
    )
    expect(retried.isError).toBeFalsy()
    expect(toolText(retried)).toMatchObject({ bodyMarkdown: "merged edit" })
    const input = toolById("update_artifact").input
    expect(
      input.safeParse({
        artifactId: "a",
        expectedBodyMarkdownHash: "z".repeat(64),
      }).success,
    ).toBe(true)
    expect(
      input.safeParse({ artifactId: "a", expectedBodyMarkdownHash: "z" })
        .success,
    ).toBe(false)
  })
})
