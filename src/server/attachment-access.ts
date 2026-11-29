import {
  type AttachmentTargetType,
  isAttachmentTargetType,
} from "@/lib/attachment-fields"
import { canWriteWorkspace } from "@/lib/roles"
import type { ApiScope } from "./api-scopes"
import type { WorkspaceActor } from "./commands/actor"
import { ForbiddenError } from "./errors"

/**
 * Scope rules shared by the two attachment transports (MCP tools and the
 * private HTTP API). A human (cookie) actor carries no scope list: membership
 * and the command's own role gates are its checks. An API actor always
 * carries `scopes` (only `resolveApiActor` builds them), and then every
 * attachment operation needs TWO scopes: the base one (`artifacts:read` for
 * reads, `artifacts:write` for writes) and the scope of the TARGET — the
 * record the attachment belongs to — or the operation is refused:
 *
 *   issue        read `issues:read`      write `issues:write`
 *   project      read `workspace:read`  write `projects:write`
 *   initiative   read `workspace:read`  write `initiatives:write`
 *   artifact     read `artifacts:read` write `artifacts:write`
 *
 * A write scope never implies its read scope: `issues:write` alone cannot
 * read an issue's attachments. No scope or catalog is invented here; the
 * target's scope is the one the real issue/project/initiative/artifact
 * commands already use.
 */

/** An actor as seen by a transport: `scopes` only exists for API keys. */
export type TransportActor = WorkspaceActor & {
  scopes?: ReadonlyArray<ApiScope>
}

export type AttachmentAccessAction = "read" | "write"

/** The base scope an attachment operation always needs. */
export function attachmentBaseScope(action: AttachmentAccessAction): ApiScope {
  return action === "read" ? "artifacts:read" : "artifacts:write"
}

/** The scope the operation needs on the target record. */
export function attachmentTargetScope(
  targetType: AttachmentTargetType,
  action: AttachmentAccessAction,
): ApiScope {
  switch (targetType) {
    case "issue":
      return action === "read" ? "issues:read" : "issues:write"
    case "project":
      return action === "read" ? "workspace:read" : "projects:write"
    case "initiative":
      return action === "read" ? "workspace:read" : "initiatives:write"
    case "artifact":
      return action === "read" ? "artifacts:read" : "artifacts:write"
  }
}

function hasScope(actor: TransportActor, scope: ApiScope): boolean {
  return actor.scopes?.includes(scope) ?? false
}

/**
 * Base + target scope for API actors; humans pass through (the command layer
 * applies membership and role). Refusal is a plain `ForbiddenError` — a
 * scope denial is never a not-found, and a missing target stays the domain's
 * own `NotFoundError`.
 */
export function assertAttachmentScope(
  actor: TransportActor,
  targetType: AttachmentTargetType,
  action: AttachmentAccessAction,
): void {
  if (actor.scopes === undefined) return
  // Fail closed: an API actor whose target type is not one of the four
  // known shapes is refused, never passed through.
  if (!isAttachmentTargetType(targetType)) throw new ForbiddenError()
  if (!hasScope(actor, attachmentBaseScope(action))) {
    throw new ForbiddenError()
  }
  if (!hasScope(actor, attachmentTargetScope(targetType, action))) {
    throw new ForbiddenError()
  }
}

/**
 * Base scope alone, before the target is even resolved: an API key without
 * the base scope must not be allowed to resolve an attachment id (that would
 * leak pending uploads' existence through different error shapes).
 */
export function assertAttachmentBaseScope(
  actor: TransportActor,
  action: AttachmentAccessAction,
): void {
  if (actor.scopes === undefined) return
  if (!hasScope(actor, attachmentBaseScope(action))) {
    throw new ForbiddenError()
  }
}

/**
 * The `canUpload` capability exposed by the list endpoint: a human can
 * upload when the role can write the workspace; an API key can when it
 * carries the base write scope and the target's write scope. Callers get a
 * boolean only — no scope list, no secret.
 */
export function canUploadFor(
  actor: TransportActor,
  targetType: AttachmentTargetType,
): boolean {
  if (actor.scopes === undefined) return canWriteWorkspace(actor.role)
  if (!isAttachmentTargetType(targetType)) return false
  return (
    hasScope(actor, "artifacts:write") &&
    hasScope(actor, attachmentTargetScope(targetType, "write"))
  )
}
