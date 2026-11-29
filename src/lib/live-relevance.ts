import type { LiveEvent } from "./live-fields"

const metadata = new Set(["label", "member", "team", "workspace"])
const artifactLink = (event: LiveEvent) =>
  event.type === "artifact.linked" || event.type === "artifact.unlinked"
export function issuePageRelevance(input: {
  issueId: string
  parentId: string | null
  childIds: readonly string[]
  relatedIssueIds: readonly string[]
  projectId: string | null
  cycleId: string | null
}) {
  const ids = new Set([
    input.issueId,
    input.parentId,
    ...input.childIds,
    ...input.relatedIssueIds,
  ])
  return (event: LiveEvent) =>
    (event.issueId !== null && ids.has(event.issueId)) ||
    event.issueParentId === input.issueId ||
    event.refs.includes(input.issueId) ||
    (event.targetType === "project" && event.targetId === input.projectId) ||
    (event.targetType === "cycle" && event.targetId === input.cycleId) ||
    metadata.has(event.targetType) ||
    artifactLink(event)
}
export function boardRelevance(input: {
  teamId: string | null
  issueIds: readonly string[]
}) {
  const ids = new Set(input.issueIds)
  return (event: LiveEvent) =>
    (event.issueId !== null &&
      (input.teamId === null ||
        event.issueTeamId === input.teamId ||
        ids.has(event.issueId))) ||
    metadata.has(event.targetType) ||
    event.targetType === "project" ||
    event.targetType === "cycle"
}
export function projectPageRelevance(input: {
  projectId: string
  issueIds: readonly string[]
  artifactIds: readonly string[]
}) {
  const issues = new Set(input.issueIds),
    artifacts = new Set(input.artifactIds)
  return (event: LiveEvent) =>
    event.issueProjectId === input.projectId ||
    (event.issueId !== null && issues.has(event.issueId)) ||
    event.refs.includes(input.projectId) ||
    (event.targetType === "project" && event.targetId === input.projectId) ||
    (event.targetType === "artifact" && artifacts.has(event.targetId)) ||
    artifactLink(event) ||
    metadata.has(event.targetType)
}
