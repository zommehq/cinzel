export const APP_NAME = "Cinzel"

export const APP_SECTIONS = [
  "dashboard",
  "issues",
  "my-issues",
  "inbox",
  "intakes",
  "board",
  "views",
  "projects",
  "initiatives",
  "roadmap",
  "cycles",
  "documents",
  "assistant",
  "activity",
] as const

export function issuePath(issueId: string) {
  return `/issues/${issueId}` as const
}

export function formatUtcStamp(value: Date | string | number) {
  return new Date(value).toISOString().slice(0, 16).replace("T", " ")
}
