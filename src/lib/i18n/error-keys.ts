import type { MessageKey } from "./dictionary"

/**
 * Only the `errors.*` branch of the catalog. Domain code throws these keys and
 * never user-facing prose, so the server carries no locale and the client
 * translates at render time. Imported type-only: the Worker bundle stays free
 * of the catalogs.
 */
export type ErrorKey = Extract<MessageKey, `errors.${string}`>
