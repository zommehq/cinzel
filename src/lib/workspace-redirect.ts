/**
 * Redirect after a team-to-workspace move (DJA-640, item 9). When the detail
 * read of an issue, project or document fails in the page's workspace, the
 * route loader checks the user's other workspaces and redirects to the
 * record's new home; anything else keeps the error of today.
 *
 * The server-function error travels as an `Error` whose `message` is the
 * i18n key (`AppError`), so the key is the only thing to match on.
 */

const RECORD_NOT_FOUND_KEYS = new Set([
  "errors.artifact.notFound",
  "errors.issue.notFound",
  "errors.project.notFound",
])

/** True only for the three detail reads the redirect covers. */
export function isRecordNotFoundError(error: unknown): boolean {
  return error instanceof Error && RECORD_NOT_FOUND_KEYS.has(error.message)
}
