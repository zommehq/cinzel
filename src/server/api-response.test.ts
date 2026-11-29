import { describe, expect, test } from "vitest"
import { apiErrorResponse, mapApiError } from "./api-response"
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "./errors"

describe("apiErrorResponse", () => {
  test("maps every AppError to its status with { code, key }", async () => {
    const cases = [
      [
        new UnauthorizedError(),
        401,
        "UNAUTHORIZED",
        "errors.common.unauthorized",
      ],
      [new ForbiddenError(), 403, "FORBIDDEN", "errors.common.forbidden"],
      [
        new NotFoundError("errors.issue.notFound"),
        404,
        "NOT_FOUND",
        "errors.issue.notFound",
      ],
      [
        new ValidationError("errors.issue.titleRequired"),
        400,
        "VALIDATION",
        "errors.issue.titleRequired",
      ],
    ] as const
    for (const [error, status, code, key] of cases) {
      const response = apiErrorResponse(error)
      expect(response.status).toBe(status)
      await expect(response.json()).resolves.toEqual({ code, key })
    }
  })

  test("unknown errors become 500 INTERNAL without a message", async () => {
    // Mutation captured: forwarding `error.message` would leak internals.
    const response = apiErrorResponse(new Error("D1_ERROR: no such table"))
    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({ code: "INTERNAL" })
    expect(JSON.stringify(body)).not.toContain("D1_ERROR")
    expect(mapApiError("not even an error").status).toBe(500)
  })
})
