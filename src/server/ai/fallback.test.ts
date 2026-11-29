import { describe, expect, test } from "vitest"
import { classifyModelFailure } from "./fallback"

describe("classifyModelFailure", () => {
  test("stops as budget on status 402", () => {
    expect(
      classifyModelFailure(new Error("payment required"), 402, undefined),
    ).toBe("budget")
  })

  test("stops as budget on a 429 carrying an explicit structured code", () => {
    expect(
      classifyModelFailure(
        new Error("unrecognized provider rejection"),
        429,
        undefined,
        "insufficient_quota",
      ),
    ).toBe("budget")
  })

  test("stops as budget on a 429 with the code attached to the error object", () => {
    const error = Object.assign(new Error("unrecognized provider rejection"), {
      code: "insufficient_quota",
    })
    expect(classifyModelFailure(error, 429, undefined)).toBe("budget")
  })

  test("the explicit structured code wins over the error's own code", () => {
    const error = Object.assign(new Error("unrecognized provider rejection"), {
      code: "not_a_quota_code",
    })
    expect(
      classifyModelFailure(error, 429, undefined, "insufficient_quota"),
    ).toBe("budget")
  })

  test("stops as budget on a 429 whose message is recognized", () => {
    expect(
      classifyModelFailure(new Error("budget exceeded"), 429, undefined),
    ).toBe("budget")
  })

  test("advances on a 429 with no code and an unrecognized message", () => {
    expect(
      classifyModelFailure(
        new Error("unrecognized provider rejection"),
        429,
        undefined,
      ),
    ).toBe("retry_next")
  })

  test("advances on a 5xx", () => {
    expect(
      classifyModelFailure(new Error("backend unavailable"), 500, undefined),
    ).toBe("retry_next")
  })

  test("is fatal on a 4xx other than 402/429", () => {
    expect(
      classifyModelFailure(new Error("malformed request"), 400, undefined),
    ).toBe("fatal")
  })

  test("is fatal on an abort", () => {
    const error = Object.assign(new Error("aborted"), { name: "AbortError" })
    expect(classifyModelFailure(error, undefined, undefined)).toBe("fatal")
  })
})
