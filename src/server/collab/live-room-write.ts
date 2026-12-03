/**
 * The live-room write adapter (CIN-89). The hub owns the room: it revalidates
 * the credential, membership and permission, compares the envelope's base
 * against the live text under its `saveMutex`, and only then reaches this
 * module with the verified request, the authorized actor and the hash of the
 * canonical version its transaction started from. Nothing here opens a
 * listener, reads a room or decides authorization: an apply is an effect the
 * caller has already authorized, and this module performs exactly one domain
 * command per write.
 *
 * That command is the same one the matching MCP `update_*` tool runs —
 * `updateProject`, `updateInitiative` or `updateArtifact` — carrying the
 * normalized content and the typed metadata together, so validation, the
 * other fields, atomicity, the returned detail, the audit authorship and the
 * artifact version rule stay exactly where the human path put them. The
 * canonical hash travels as the command's `expectedDescriptionHash` /
 * `expectedBodyMarkdownHash`: the live-room comparison proves the room, and
 * the command still refuses when the stored version moved under it. Business
 * rejections surface as the command's own `AppError`.
 */

import type { WorkspaceActor } from "@/server/commands/actor"
import {
  normalizeArtifactBody,
  updateArtifact,
} from "@/server/commands/artifact"
import {
  normalizeInitiativeDescription,
  updateInitiative,
} from "@/server/commands/initiative"
import {
  normalizeProjectDescription,
  updateProject,
} from "@/server/commands/project"
import type { AppDatabase } from "@/server/commands/types"
import type { LiveRoomTargetKind, LiveRoomWriteRequest } from "./live-room-rpc"

/**
 * Normalizes and validates write content by target, under the exact rule the
 * target's own command applies: descriptions are trimmed and capped by
 * `updateProject`/`updateInitiative`, a document body is stored byte-exact up
 * to its cap (`normalizeArtifactBody`). A content the target rejects throws
 * that command's `ValidationError` — the same error an out-of-room update of
 * the same text would throw.
 */
export function normalizeLiveRoomWriteContent(
  kind: LiveRoomTargetKind,
  content: string,
): string {
  switch (kind) {
    case "artifact":
      return normalizeArtifactBody(content)
    case "initiative":
      return normalizeInitiativeDescription(content)
    case "project":
      return normalizeProjectDescription(content)
  }
}

/** The detail each target's command returns, keyed by kind. */
export interface LiveRoomWriteOutputByKind {
  artifact: Awaited<ReturnType<typeof updateArtifact>>
  initiative: Awaited<ReturnType<typeof updateInitiative>>
  project: Awaited<ReturnType<typeof updateProject>>
}

export type LiveRoomWriteRequestFor<K extends LiveRoomTargetKind> = Extract<
  LiveRoomWriteRequest,
  { kind: K }
>

export interface LiveRoomWriteApplyInput<K extends LiveRoomTargetKind> {
  /** The actor the hub revalidated; the only author this write can record. */
  actor: WorkspaceActor
  /**
   * The hash of the canonical version the transaction started from, as the
   * hub read it under its `saveMutex`. It becomes the command's base check:
   * the write lands only while the stored description/body still hashes to
   * it, so a version that moved outside the room still refuses this write.
   */
  canonicalBaseHash: string
  /** The verified write: target, content and kind metadata, nothing else. */
  request: LiveRoomWriteRequestFor<K>
}

/**
 * Applies one verified live-room write through the target's own update
 * command: the normalized content and the typed metadata in a single call,
 * so one CAS and one audit trail cover the body and the fields together. The
 * target and the actor come exclusively from the authorized request — the
 * metadata schema cannot carry them, and the identity and base are spread
 * last regardless — and the command's detail (or its `AppError`) is returned
 * to the hub exactly as the current MCP operation yields it. The envelope's
 * `baseHash` names the live base the hub compared; the CAS here is the
 * canonical hash the caller passes.
 */
export function applyLiveRoomWrite<K extends LiveRoomTargetKind>(
  db: AppDatabase,
  input: LiveRoomWriteApplyInput<K>,
): Promise<LiveRoomWriteOutputByKind[K]>
export async function applyLiveRoomWrite(
  db: AppDatabase,
  input: LiveRoomWriteApplyInput<LiveRoomTargetKind>,
): Promise<LiveRoomWriteOutputByKind[LiveRoomTargetKind]> {
  const { actor, canonicalBaseHash, request } = input
  const content = normalizeLiveRoomWriteContent(request.kind, request.content)
  switch (request.kind) {
    case "project":
      return await updateProject(db, {
        ...request.metadata,
        actor,
        description: content,
        expectedDescriptionHash: canonicalBaseHash,
        projectId: request.target.id,
      })
    case "initiative":
      return await updateInitiative(db, {
        ...request.metadata,
        actor,
        description: content,
        expectedDescriptionHash: canonicalBaseHash,
        initiativeId: request.target.id,
      })
    case "artifact": {
      const { expectedVersion, ...fields } = request.metadata ?? {}
      return await updateArtifact(db, actor, {
        ...fields,
        artifactId: request.target.id,
        bodyMarkdown: content,
        expectedBodyMarkdownHash: canonicalBaseHash,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      })
    }
  }
}
