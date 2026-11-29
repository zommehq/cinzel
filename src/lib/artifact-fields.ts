import type { MessageKey } from "@/lib/i18n/dictionary"

export const ARTIFACT_KINDS = [
  "intake",
  "roadmap",
  "epic",
  "story",
  "spec",
  "update_draft",
  "retro",
  "doc",
  "research",
] as const

export const ARTIFACT_STATUSES = ["draft", "published", "archived"] as const

/** Target types offered by the artifact editor. */
export const ARTIFACT_LINK_TARGET_TYPES = [
  "project",
  "initiative",
  "issue",
  "milestone",
  "intake",
  "agent_run",
  "activity_event",
  "url",
] as const

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]
export type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number]
export type ArtifactLinkTargetType = (typeof ARTIFACT_LINK_TARGET_TYPES)[number]
export type ArtifactLinkContractTargetType = ArtifactLinkTargetType

/**
 * Catalog keys for document enums, like `kindKey`/`statusKey` in
 * `issue-fields.ts`: a new kind or status without a label is a compile error
 * in every locale instead of an untranslated screen.
 */
export function artifactKindKey(kind: ArtifactKind): MessageKey {
  return `artifacts.kind.${kind}`
}

export function artifactStatusKey(status: ArtifactStatus): MessageKey {
  return `artifacts.status.${status}`
}

export function artifactLinkTypeKey(type: ArtifactLinkTargetType): MessageKey {
  return `artifacts.links.type.${type}`
}
