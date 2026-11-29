import {
  type IssuePriority,
  type IssueStatus,
  isIssuePriority,
  isIssueStatus,
} from "@/lib/issue-fields"

/** Narrow a persisted status string to the closed enum for the pickers. */
export function pickerStatus(value: string): IssueStatus {
  return isIssueStatus(value) ? value : "todo"
}

/** Narrow a persisted priority string to the closed enum for the pickers. */
export function pickerPriority(value: string): IssuePriority {
  return isIssuePriority(value) ? value : "none"
}
