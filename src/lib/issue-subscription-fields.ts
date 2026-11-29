/**
 * A member's explicit choice about one issue (DJA-442). `watching` adds
 * them to the issue's audience; `ignoring` takes them out of it even when
 * they are its assignee, creator or a commenter. No row keeps the implicit
 * audience. Stored on `issue_subscription.state`.
 */
export const ISSUE_SUBSCRIPTION_STATES = ["watching", "ignoring"] as const

export type IssueSubscriptionState = (typeof ISSUE_SUBSCRIPTION_STATES)[number]

/** The caller's subscription to one issue, as `get_issue` and the page read it. */
export type IssueSubscriptionView = {
  /** True while the caller follows the issue: notified of its updates. */
  effective: boolean
  /** True when the caller is the assignee, the creator or a commenter. */
  implicit: boolean
  /** The stored choice, or null when the implicit rule applies. */
  state: IssueSubscriptionState | null
}

export function isIssueSubscriptionState(
  value: string,
): value is IssueSubscriptionState {
  return (ISSUE_SUBSCRIPTION_STATES as readonly string[]).includes(value)
}
