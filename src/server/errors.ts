import type { ErrorKey } from "@/lib/i18n/error-keys"

/**
 * Domain errors carry an i18n key, never localized prose: the server has no
 * locale, and the client translates `key` at render time. `message` is the key
 * itself so logs and stack traces stay readable, and so the key survives the
 * server-function boundary, which only preserves `message`.
 */
export class AppError extends Error {
  readonly code: string
  readonly key: ErrorKey
  readonly status: number

  constructor(key: ErrorKey, code: string, status: number) {
    super(key)
    this.name = "AppError"
    this.code = code
    this.key = key
    this.status = status
  }
}

export class ConflictError extends AppError {
  constructor(key: ErrorKey = "errors.common.conflict") {
    super(key, "CONFLICT", 409)
    this.name = "ConflictError"
  }
}

export class ForbiddenError extends AppError {
  constructor(key: ErrorKey = "errors.common.forbidden") {
    super(key, "FORBIDDEN", 403)
    this.name = "ForbiddenError"
  }
}

export class NotFoundError extends AppError {
  constructor(key: ErrorKey = "errors.common.notFound") {
    super(key, "NOT_FOUND", 404)
    this.name = "NotFoundError"
  }
}

/**
 * The agent key's fixed rate-limit window is exhausted (120/60 s per key,
 * `api-key-rate-limit.ts`). A 429 the client can back off on — deliberately
 * NOT the 401 of a bad credential: the two must be tellable apart, and the
 * wait until the window frees a slot travels as `Retry-After` seconds.
 */
export class RateLimitedError extends AppError {
  readonly retryAfterSeconds: number

  constructor(
    retryAfterSeconds: number,
    key: ErrorKey = "errors.common.rateLimited",
  ) {
    super(key, "RATE_LIMITED", 429)
    this.name = "RateLimitedError"
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/**
 * The request ran past its deadline (the MCP request deadline in
 * `mcp-http.ts`). The work is cancelled where it can be (the libSQL HTTP
 * calls share the deadline signal) and the caller gets a terminal error
 * instead of a response that never ends.
 */
export class TimeoutError extends AppError {
  constructor(key: ErrorKey = "errors.common.timeout") {
    super(key, "TIMEOUT", 504)
    this.name = "TimeoutError"
  }
}

export class UnauthorizedError extends AppError {
  constructor(key: ErrorKey = "errors.common.unauthorized") {
    super(key, "UNAUTHORIZED", 401)
    this.name = "UnauthorizedError"
  }
}

export class ValidationError extends AppError {
  constructor(key: ErrorKey) {
    super(key, "VALIDATION", 400)
    this.name = "ValidationError"
  }
}
