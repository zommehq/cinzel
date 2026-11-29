import { describe, expect, it } from "vitest"
import { composerPromptAfterSend } from "./assistant-composer-state"

describe("composerPromptAfterSend (DJA-289)", () => {
  // The PR #90 decision protects long messages from being lost.
  const LONG_PROMPT = "x".repeat(8_000)

  it("leaves the emptied field empty when the send settles without error", () => {
    expect(composerPromptAfterSend(null, "envie isto", "")).toBe("")
    expect(composerPromptAfterSend(null, LONG_PROMPT, "")).toBe("")
  })

  it("keeps a draft typed while the answer streamed", () => {
    expect(composerPromptAfterSend(null, "envie isto", "próxima")).toBe(
      "próxima",
    )
    expect(
      composerPromptAfterSend(
        "errors.ai.providerFailed",
        "envie isto",
        "próxima",
      ),
    ).toBe("próxima")
  })

  it("puts the sent text back when the client is in error", () => {
    expect(
      composerPromptAfterSend("errors.ai.providerFailed", "envie isto", ""),
    ).toBe("envie isto")
    expect(
      composerPromptAfterSend("errors.ai.providerFailed", "envie isto", "  "),
    ).toBe("envie isto")
  })

  it("restores the text for every failure key the chat client can surface", () => {
    const failures = [
      "errors.ai.capacity",
      "errors.ai.notConfigured",
      "errors.ai.promptInvalid",
      "errors.ai.rateLimited",
      "errors.ai.providerFailed",
      "errors.issue.deleted",
    ] as const
    for (const key of failures) {
      expect(composerPromptAfterSend(key, LONG_PROMPT, ""), key).toBe(
        LONG_PROMPT,
      )
    }
  })
})
