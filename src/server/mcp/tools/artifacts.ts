// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import type { LiveRoomArtifactMetadata } from "@/server/collab/live-room-rpc"
import {
  createArtifact,
  findArtifactLinkByTarget,
  getArtifact,
  getArtifactVersion,
  linkArtifact,
  listArtifacts,
  listArtifactVersions,
  normalizeArtifactBody,
  normalizeTitle,
  restoreArtifact,
  stableFieldsJson,
  trashArtifact,
  unlinkArtifact,
  updateArtifact,
} from "@/server/commands/artifact"
import { ARTIFACT_KINDS, ARTIFACT_STATUSES } from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import {
  liveRoomReadOverride,
  liveRoomWriteBaseHash,
  liveRoomWriteOverride,
  type McpTool,
} from "../types"
import {
  artifactFieldFilterInput,
  artifactLinkInput,
  artifactLinkInputForCommand,
  artifactLinkTargetInput,
  tool,
} from "./shared"
import { urlField } from "./urls"

/** Tools of the `artifacts` area (documents). */
export const ARTIFACT_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Pages workspace documents, most recently updated first: items with id, kind, status, title, owner, linked projects, currentVersion, updatedAt and app url, plus nextCursor (null on the last page; pass it back as cursor). Filters combine with AND. Archived documents are hidden unless status is archived; trashed documents are listed only with deleted true (then archived ones are included unless status filters them), to find an id for restore_artifact. Use get_artifact for the body, fields, links and versions. Because the order follows updatedAt, a write to a document while paging moves it and shifts the cursor: page without writing in between, or start again from the first page after a write. A malformed or non-canonical cursor fails with VALIDATION errors.common.unknown (pass only the nextCursor this tool returned); an oversized field filter with errors.artifact.fieldsInvalid.",
    id: "list_artifacts",
    input: z
      .object({
        cursor: z
          .string()
          .optional()
          .describe(
            "nextCursor from the previous list_artifacts page; omit for the first page",
          ),
        agentRunId: z
          .string()
          .optional()
          .describe(
            "Only documents linked to this agent run id (from list_agent_runs)",
          ),
        deleted: z
          .boolean()
          .optional()
          .describe(
            "true lists only documents in the trash (any status, archived included, unless status is set); false or omitted lists only documents not in the trash",
          ),
        field: artifactFieldFilterInput
          .optional()
          .describe(
            "Only documents whose fields object has this top-level key equal to this scalar value; omitted applies no field filter",
          ),
        initiativeId: z
          .string()
          .optional()
          .describe(
            "Only documents linked to this initiative id (from list_initiatives)",
          ),
        intakeId: z
          .string()
          .optional()
          .describe(
            "Only documents linked to this intake id (from list_intakes)",
          ),
        issueId: z
          .string()
          .optional()
          .describe(
            "Only documents linked to this issue id (from list_issues; the id, not the DJA-12 key)",
          ),
        kind: z
          .enum(ARTIFACT_KINDS)
          .optional()
          .describe(
            "Only documents of this kind: intake, roadmap, epic, story, spec, update_draft (draft of a project or initiative update), retro (retrospective), doc (general document) or research; omitted lists every kind",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Page size, 1 to 100; default 50"),
        milestoneId: z
          .string()
          .optional()
          .describe(
            "Only documents linked to this milestone id (from list_milestones)",
          ),
        projectId: z
          .string()
          .optional()
          .describe(
            "Only documents linked to this project id (from list_projects)",
          ),
        query: z
          .string()
          .optional()
          .describe(
            "Text the title must contain (% and _ are matched literally); omitted or empty does not filter by title",
          ),
        status: z
          .enum(ARTIFACT_STATUSES)
          .optional()
          .describe(
            "Only documents in this status: draft, published or archived; omitted lists draft and published (archived hidden)",
          ),
      })
      .strict(),
    run: async (ctx, input) => {
      const page = await listArtifacts(ctx.db, ctx.actor, input)
      return {
        items: page.items.map((row) => ({
          ...row,
          ...urlField(ctx.appUrl, "document", row.id, ctx.workspaceSlug),
        })),
        nextCursor: page.nextCursor,
      }
    },
    scope: "artifacts:read",
    title: "List documents",
  }),
  tool({
    description:
      "Returns one document: title, bodyMarkdown, bodyMarkdownHash (lowercase SHA-256 of bodyMarkdown, the base for a safe body write), fields, kind, status, owner, currentVersion, app url, links (id, targetType, targetId, url, label, title, missing when the target is gone) and versions (version, title, actor, createdAt, newest first) without older bodies; read an older body with get_artifact_version. While the document is open in a collaborative room and the server has the live read enabled, bodyMarkdown and bodyMarkdownHash carry the live room content and the hash of that exact content, not the stored checkpoint (which lags live edits and can sit under the same currentVersion); links, fields, currentVersion and versions still come from the database, and a live read that is refused or times out fails the call with FORBIDDEN errors.workspace.forbidden or TIMEOUT instead of silently answering with the stale checkpoint. Send currentVersion as expectedVersion and bodyMarkdownHash as expectedBodyMarkdownHash to update_artifact. Document ids come from list_artifacts. An unknown or trashed id fails with NOT_FOUND errors.artifact.notFound.",
    id: "get_artifact",
    input: z
      .object({
        artifactId: z
          .string()
          .describe("Document id from list_artifacts or create_artifact"),
      })
      .strict(),
    run: async (ctx, input) => {
      const [detail, versions] = await Promise.all([
        getArtifact(ctx.db, ctx.actor, input.artifactId),
        listArtifactVersions(ctx.db, ctx.actor, input.artifactId),
      ])
      // The command reads authorized the document first; the live room
      // replaces only the body text and its hash, keeping links, fields,
      // currentVersion and the versions list from the database.
      const live = await liveRoomReadOverride(ctx, "artifact", detail.id)
      return {
        ...detail,
        ...urlField(ctx.appUrl, "document", detail.id, ctx.workspaceSlug),
        ...(live
          ? {
              bodyMarkdown: live.content,
              bodyMarkdownHash: live.contentHash,
            }
          : {}),
        versions,
      }
    },
    scope: "artifacts:read",
    title: "Get document",
  }),
  tool({
    description:
      "Creates a workspace document at version 1 and returns its detail (as get_artifact, without versions) with its app url. Use it to save an intake write-up, roadmap, epic, story, spec, update draft, retrospective, doc or research note; links can be attached in the same call. Status defaults to draft and owner to the caller. VALIDATION errors: errors.artifact.titleRequired, titleTooLong, bodyTooLong, fieldsInvalid, ownerNotMember, linkTargetNotFound, linkDuplicate, urlInvalid, labelTooLong.",
    id: "create_artifact",
    input: z
      .object({
        bodyMarkdown: z
          .string()
          .optional()
          .describe(
            "Markdown body, at most 200,000 characters; omitted creates an empty body",
          ),
        fields: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "JSON object of structured fields: strings, finite numbers, booleans, null, arrays and nested objects, at most 16 KiB serialized (errors.artifact.fieldsInvalid otherwise); omitted is {}. Top-level scalar keys can be matched with list_artifacts field",
          ),
        kind: z
          .enum(ARTIFACT_KINDS)
          .describe(
            "Document kind: intake, roadmap, epic, story, spec, update_draft (draft of a project or initiative update), retro (retrospective), doc (general document) or research",
          ),
        links: z
          .array(artifactLinkInput)
          .optional()
          .describe(
            "Links created with the document, each { target } as in link_artifact; two links to the same target fail with errors.artifact.linkDuplicate; omitted creates none",
          ),
        ownerUserId: z
          .string()
          .optional()
          .describe(
            "User id of the workspace member who owns the document (member ids from get_workspace); omitted makes the caller the owner",
          ),
        status: z
          .enum(ARTIFACT_STATUSES)
          .optional()
          .describe(
            "Initial status: draft (default), published or archived (hidden from list_artifacts unless filtered)",
          ),
        title: z
          .string()
          .describe("Document title, 1 to 200 characters after trimming"),
      })
      .strict(),
    run: (ctx, input) =>
      createArtifact(ctx.db, ctx.actor, {
        ...input,
        links: input.links?.map(artifactLinkInputForCommand),
      }).then((detail) => ({
        ...detail,
        ...urlField(ctx.appUrl, "document", detail.id, ctx.workspaceSlug),
      })),
    scope: "artifacts:write",
    title: "Create document",
  }),
  tool({
    description:
      "Changes a document's title, body, fields, kind, status or owner and returns its detail; omitted properties keep their value. A change to title, body, fields or kind stores a new version (currentVersion + 1); status or owner alone does not. Pass expectedVersion = the currentVersion from get_artifact: if another save landed first the call fails with CONFLICT errors.artifact.versionConflict; re-read with get_artifact, merge and retry with the new currentVersion. A body change should also pass expectedBodyMarkdownHash = the bodyMarkdownHash from get_artifact: while a live session edits the document its body can move without a version bump, and a write without a still-current base fails with the same CONFLICT errors.artifact.versionConflict (re-read, merge, retry); omitted, the body write lands only while the stored body still is the one currentVersion records. While the document is open in a collaborative room and the server has the live write enabled, the new body, its base, expectedVersion and every other accepted field go to the room in one write and the room's applied response comes back: the base is then required (send the bodyMarkdownHash get_artifact reports, which carries the live text), an omitted or stale base is refused with the same CONFLICT errors.artifact.versionConflict, a refused room write fails the call with FORBIDDEN errors.workspace.forbidden and records no database change, and a TIMEOUT fails the call without any further write here but may still have applied in the room (the answer can be lost after the commit): re-read the document with get_artifact before retrying. The hub confirming no live room keeps the database behavior described here. Title, status, owner, kind or field saves never need a body base. Nothing different from the stored values returns the detail unchanged. Same VALIDATION errors as create_artifact; an unknown or trashed id is NOT_FOUND errors.artifact.notFound.",
    id: "update_artifact",
    input: z
      .object({
        artifactId: z
          .string()
          .describe("Document id from list_artifacts or create_artifact"),
        bodyMarkdown: z
          .string()
          .optional()
          .describe(
            "New Markdown body replacing the whole body, at most 200,000 characters; omitted keeps it",
          ),
        expectedBodyMarkdownHash: z
          .string()
          .length(64)
          .optional()
          .describe(
            "Lowercase SHA-256 bodyMarkdownHash read from get_artifact, naming the exact body this bodyMarkdown replaces; if the stored body no longer hashes to it the call fails with errors.artifact.versionConflict (a collaborative checkpoint can move the body without a version bump). Omitted keeps the legacy behavior: the body write lands only while the stored body still is the one currentVersion records. Consulted whenever bodyMarkdown is supplied, even if it equals the stored body. While a collaborative room holds the document this base is required: the write goes to the room, and an omitted or malformed hash reaches it as no base and conflicts",
          ),
        expectedVersion: z
          .number()
          .int()
          .optional()
          .describe(
            "Integer currentVersion read from get_artifact or list_artifacts; a mismatch fails with errors.artifact.versionConflict. Omitted skips the check, so a newer save can be overwritten",
          ),
        fields: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "New JSON object of structured fields: strings, finite numbers, booleans, null, arrays and nested objects, at most 16 KiB serialized (errors.artifact.fieldsInvalid otherwise); replaces the whole object (no merge), omitted keeps it",
          ),
        kind: z
          .enum(ARTIFACT_KINDS)
          .optional()
          .describe(
            "New kind: intake, roadmap, epic, story, spec, update_draft (draft of a project or initiative update), retro (retrospective), doc (general document) or research; omitted keeps it",
          ),
        ownerUserId: z
          .string()
          .nullable()
          .optional()
          .describe(
            "New owner's user id (a workspace member, from get_workspace); null clears the owner, omitted keeps it",
          ),
        status: z
          .enum(ARTIFACT_STATUSES)
          .optional()
          .describe(
            "New status: draft, published or archived (archived hides it from list_artifacts unless filtered); omitted keeps it",
          ),
        title: z
          .string()
          .optional()
          .describe(
            "New title, 1 to 200 characters after trimming; omitted keeps it",
          ),
      })
      .strict(),
    run: async (ctx, input) => {
      const canonical = () => updateArtifact(ctx.db, ctx.actor, input)
      // Only a body change takes the room path: a title, fields, kind,
      // status or owner update follows the existing command, and without a
      // configured writer (or with the hub confirming no room) the command
      // runs as always.
      if (input.bodyMarkdown === undefined || !ctx.writeLiveRoom)
        return canonical()
      // The title and the fields take the command's own validators before
      // the request leaves: the room signer would reject what the command
      // answers with its VALIDATION keys (an empty or over-long title, a
      // non-JSON or oversized fields object), and the tool would answer
      // INTERNAL. What rides is the validated value: the trimmed title, and
      // the fields re-parsed from the canonical JSON the validator produced
      // (the parse of a produced JSON is JSON — no cast of unvalidated
      // input, and the wire's 16 KiB rule measures the same bytes).
      let fields: LiveRoomArtifactMetadata["fields"] | undefined
      if (input.fields !== undefined) {
        fields = JSON.parse(
          stableFieldsJson(input.fields),
        ) as LiveRoomArtifactMetadata["fields"]
      }
      const metadata: LiveRoomArtifactMetadata = {
        ...(input.expectedVersion !== undefined
          ? { expectedVersion: input.expectedVersion }
          : {}),
        ...(fields === undefined ? {} : { fields }),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.ownerUserId !== undefined
          ? { ownerUserId: input.ownerUserId }
          : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.title !== undefined
          ? { title: normalizeTitle(input.title) }
          : {}),
      }
      return liveRoomWriteOverride(
        ctx,
        "artifact",
        input.artifactId,
        {
          baseHash: liveRoomWriteBaseHash(input.expectedBodyMarkdownHash),
          content: normalizeArtifactBody(input.bodyMarkdown),
          metadata,
        },
        canonical,
      )
    },
    scope: "artifacts:write",
    title: "Update document",
  }),
  tool({
    description:
      "Adds one link from a document to a workspace record or an external URL and returns the stored link (id, targetType, targetId, url, label, title, missing, createdAt). Record ids: project from list_projects, initiative from list_initiatives, issue from list_issues (id, not key), milestone from list_milestones, intake from list_intakes, agent_run from list_agent_runs, activity_event from list_activity_link_options. URL query secrets and run prompt secrets are masked before output. VALIDATION errors: errors.artifact.linkTargetNotFound (no such record here), linkDuplicate (already linked), urlInvalid, labelTooLong.",
    id: "link_artifact",
    input: z
      .object({
        artifactId: z
          .string()
          .describe("Document id from list_artifacts or create_artifact"),
        target: artifactLinkTargetInput.describe(
          'What to link: { type, id } for a workspace record or { type: "url", url, label? } for an external page',
        ),
      })
      .strict(),
    run: ({ actor, db }, input) => linkArtifact(db, actor, input),
    scope: "artifacts:write",
    title: "Link document",
  }),
  tool({
    description:
      "Removes a document link and records the change in workspace activity. Pass exactly one of linkId (the link id from get_artifact) or target (the same target shape link_artifact takes: a record id or an external URL); a target with no matching link is a not-found (NOT_FOUND errors.artifact.notFound). Passing both or neither fails with VALIDATION errors.common.unknown.",
    id: "unlink_artifact",
    input: z
      .object({
        artifactId: z
          .string()
          .describe("Document id from list_artifacts or create_artifact"),
        linkId: z
          .string()
          .optional()
          .describe(
            "Id of the link to remove, from get_artifact links[].id; omit when passing target",
          ),
        target: artifactLinkTargetInput
          .optional()
          .describe(
            "The linked record or URL to remove, in link_artifact's target shape; omit when passing linkId",
          ),
      })
      .strict()
      .refine(
        (value) =>
          (value.linkId === undefined) !== (value.target === undefined),
        { message: "pass exactly one of linkId or target" },
      ),
    run: async ({ actor, db }, input) => {
      const { linkId, target, artifactId } = input
      // The schema's exactly-one refine cannot ride the JSON-schema
      // transport, so the malformed shapes are refused here instead of
      // guessed: both, or neither.
      if (linkId === undefined) {
        if (target === undefined) {
          throw new ValidationError("errors.common.unknown")
        }
        const found = await findArtifactLinkByTarget(db, actor, {
          artifactId,
          target,
        })
        return unlinkArtifact(db, actor, { artifactId, linkId: found.linkId })
      }
      if (target !== undefined) {
        throw new ValidationError("errors.common.unknown")
      }
      return unlinkArtifact(db, actor, { artifactId, linkId })
    },
    scope: "artifacts:write",
    title: "Unlink document",
  }),
  tool({
    description:
      "Moves a workspace document to the trash and returns { artifactId, deleted: true }; a document already in the trash is a not-found (errors.artifact.notFound). Trashed documents disappear from list_artifacts (unless deleted is true) and get_artifact; restore one with restore_artifact. Document ids come from list_artifacts.",
    id: "trash_artifact",
    input: z
      .object({
        artifactId: z
          .string()
          .min(1)
          .describe("Document id from list_artifacts"),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      trashArtifact(db, actor, { artifactId: input.artifactId }).then(() => ({
        artifactId: input.artifactId,
        deleted: true,
      })),
    scope: "artifacts:write",
    title: "Trash document",
  }),
  tool({
    description:
      "Brings a trashed workspace document back, with its versions and links, and returns { artifactId, restored: true }; a document that is not in the trash is a not-found (errors.artifact.notFound). The id is the one trash_artifact took; list_artifacts with deleted true lists the trashed documents.",
    id: "restore_artifact",
    input: z
      .object({
        artifactId: z
          .string()
          .min(1)
          .describe(
            "Id of the trashed document: the artifactId passed to trash_artifact, or an id from list_artifacts with deleted true",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      restoreArtifact(db, actor, { artifactId: input.artifactId }).then(() => ({
        artifactId: input.artifactId,
        restored: true,
      })),
    scope: "artifacts:write",
    title: "Restore document",
  }),
  tool({
    description:
      "Returns one stored version of a workspace document: title, body Markdown, fields, actor and timestamps. version is the number from get_artifact's versions list; the document id comes from list_artifacts. An unknown version or a trashed document fails with NOT_FOUND errors.artifact.notFound.",
    id: "get_artifact_version",
    input: z
      .object({
        artifactId: z
          .string()
          .min(1)
          .describe("Document id from list_artifacts"),
        version: z
          .number()
          .describe(
            "Version number from get_artifact's versions (1 is the first save)",
          ),
      })
      .strict(),
    run: ({ actor, db }, input) =>
      getArtifactVersion(db, actor, input.artifactId, input.version),
    scope: "artifacts:read",
    title: "Get document version",
  }),
]
