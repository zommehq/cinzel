/**
 * Live page updates and presence (DJA-579, ADR 0006 slice S1). An open
 * issue, project or board page polls `pollLiveFn` while the tab is visible:
 * the answer lists the workspace's activity events since the page's cursor
 * and the other members viewing the same scope. The page decides which
 * events touch what it shows and reloads its loader for those. No SSE and
 * no long connection: EdgeR holds a process for every open stream.
 */

/** Poll period while the tab is visible. */
export const LIVE_POLL_INTERVAL_MS = 3_000
/** Longest wait between polls after consecutive failures (doubling from the period). */
export const LIVE_POLL_MAX_BACKOFF_MS = 30_000
/** How often a visible page renews its presence (`heartbeat: true`). */
export const LIVE_HEARTBEAT_INTERVAL_MS = 15_000
/** A member counts as viewing while their last heartbeat is this recent. */
export const LIVE_PRESENCE_TTL_MS = 45_000
/** Most events one poll returns; more than this answers `overflow`. */
export const LIVE_EVENTS_LIMIT = 200

export const LIVE_SCOPE_TYPES = ["issue", "project", "board"] as const

export type LiveScopeType = (typeof LIVE_SCOPE_TYPES)[number]

/**
 * What a page shows: an issue or a project by id, or a board by its team
 * id. A board without a team filter uses the workspace id.
 */
export type LiveScope = { id: string; type: LiveScopeType }

/**
 * Opaque to the client. `<rowid>.<eventId>` of the newest activity event of
 * the caller's workspace that the server has read, or `0` when the
 * workspace has none yet.
 */
export type LiveCursor = string

/** One activity event, reduced to ids: no title, text or payload value. */
export type LiveEvent = {
  /** The event's issue, when it has one. */
  issueId: string | null
  /** Current parent of the event issue; null without an issue or parent. */
  issueParentId: string | null
  /** Current project of `issueId`; null without an issue or when it has none. */
  issueProjectId: string | null
  /** Current team of `issueId`; null without an issue. */
  issueTeamId: string | null
  /** Ids the payload names (its keys stored as ids), such as `from`/`to` or `relatedIssueId`. */
  refs: string[]
  targetId: string
  targetType: string
  type: string
}

/** A current human member who viewed the scope within `LIVE_PRESENCE_TTL_MS`. */
export type LivePresenceUser = {
  id: string
  image: string | null
  name: string
}

export type LivePollInput = {
  cursor: LiveCursor
  /** Renew the caller's presence in `scope` (sent every `LIVE_HEARTBEAT_INTERVAL_MS`). */
  heartbeat: boolean
  scope: LiveScope
}

export type LivePollResult = {
  /** Cursor for the next poll. */
  cursor: LiveCursor
  /** Events since the cursor, oldest first; empty on `reset` or `overflow`. */
  events: LiveEvent[]
  /** More than `LIVE_EVENTS_LIMIT` events since the cursor: reload once. */
  overflow: boolean
  /** Viewers of the scope other than the caller, most recent first. */
  presence: LivePresenceUser[]
  /** The cursor no longer names an event of this workspace (restore, VACUUM): reload once. */
  reset: boolean
}

export function isLiveScopeType(value: string): value is LiveScopeType {
  return (LIVE_SCOPE_TYPES as readonly string[]).includes(value)
}
