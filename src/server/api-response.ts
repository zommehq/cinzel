import { AppError } from "./errors"

/**
 * Maps an exception to an HTTP response for agent-facing transports (`/mcp`).
 *
 * Server functions let errors cross the TanStack boundary as-is; hand-rolled
 * HTTP routes have no such mapping, so the boundary lives here. The body
 * carries `{ code, key }` and never prose: `key` is the i18n key the client
 * translates, same as `AppError` everywhere else.
 */
export interface ApiErrorBody {
  code: string
  key?: string
}

export function mapApiError(error: unknown): {
  body: ApiErrorBody
  status: number
} {
  if (error instanceof AppError) {
    return { body: { code: error.code, key: error.key }, status: error.status }
  }
  // Unknown errors never leak their message: the consumer is external and the
  // message may carry query or infrastructure detail.
  return { body: { code: "INTERNAL" }, status: 500 }
}

export function apiErrorResponse(error: unknown): Response {
  const mapped = mapApiError(error)
  return Response.json(mapped.body, { status: mapped.status })
}
