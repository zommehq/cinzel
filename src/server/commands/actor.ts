import {
  canAdministerWorkspace,
  canWriteWorkspace,
  type WorkspaceRole,
} from "@/lib/roles"
import { ForbiddenError } from "@/server/errors"

/**
 * Who a command runs as. Humans and AI agents share the same permission,
 * validation, and audit path; `kind` only tells the audit trail apart.
 */
export type WorkspaceActorKind = "human" | "ai_agent"
/** Activity rows may also be written by the offline root recovery command. */
export type ActivityActorKind = WorkspaceActorKind | "root"

export interface WorkspaceActor {
  /** Api key id behind an `ai_agent` actor; absent for humans. */
  credentialId?: string
  email: string
  kind: WorkspaceActorKind
  role: WorkspaceRole
  userId: string
  workspaceId: string
}

export function assertWorkspaceAdmin(actor: WorkspaceActor): WorkspaceActor {
  if (!canAdministerWorkspace(actor.role)) {
    throw new ForbiddenError("errors.workspace.forbidden")
  }
  return actor
}

export function assertWorkspaceWrite(actor: WorkspaceActor): WorkspaceActor {
  if (!canWriteWorkspace(actor.role)) {
    throw new ForbiddenError("errors.workspace.forbidden")
  }
  return actor
}

/**
 * Operations that once required a human (capturing an Intake, deciding an AI
 * draft or run) accept the humans and the AI agents acting through an API key
 * of their user (operator decision, 2026-10-02). Only API keys build
 * `ai_agent` actors, always with `credentialId`; an agent actor without one is
 * refused. The in-app assistant runs as the session's human and only proposes
 * drafts, so this opens nothing new to it.
 */
export function assertAccountableActor(actor: WorkspaceActor): WorkspaceActor {
  if (actor.kind === "human") return actor
  if (actor.kind === "ai_agent" && actor.credentialId) return actor
  throw new ForbiddenError()
}
