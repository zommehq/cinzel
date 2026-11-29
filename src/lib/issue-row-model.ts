import type { IssueRowModel } from "@/components/app/issue-row"
import {
  isIssuePriority,
  isIssueStatus,
  isLabelColor,
} from "@/lib/issue-fields"

/**
 * What the issue list, My issues, a saved view, a cycle and the board
 * hand to the row or the card. Callers may carry more columns
 * (`listIssues`); only these are read.
 */
export type IssueRowSource = {
  assigneeKind?: string | null
  assigneeImage?: string | null
  assigneeName: string | null
  assigneeUserId?: string | null
  blockedByCount: number
  createdAt?: Date | number | string | null
  dueDate: string | null
  estimate: number | null
  id: string
  key: string
  labels: ReadonlyArray<{ color: string; id: string; name: string }>
  parentKey: string | null
  priority: string
  projectName: string | null
  status: string
  subIssueCount: number
  subIssueDoneCount: number
  title: string
}

/**
 * The single list-row mapping. Priority, status and label color that are
 * not in the catalog fall back to `none`, `todo` and `gray`.
 */
export function toIssueRow(issue: IssueRowSource): IssueRowModel {
  return {
    assigneeKind: issue.assigneeKind,
    assigneeImage: issue.assigneeImage,
    assigneeName: issue.assigneeName,
    assigneeUserId: issue.assigneeUserId,
    blockedByCount: issue.blockedByCount,
    createdAt: issue.createdAt,
    dueDate: issue.dueDate,
    estimate: issue.estimate,
    id: issue.id,
    key: issue.key,
    labels: issue.labels.map((label) => ({
      color: isLabelColor(label.color) ? label.color : "gray",
      id: label.id,
      name: label.name,
    })),
    parentKey: issue.parentKey,
    priority: isIssuePriority(issue.priority) ? issue.priority : "none",
    projectName: issue.projectName,
    status: isIssueStatus(issue.status) ? issue.status : "todo",
    subIssueCount: issue.subIssueCount,
    subIssueDoneCount: issue.subIssueDoneCount,
    title: issue.title,
  }
}
