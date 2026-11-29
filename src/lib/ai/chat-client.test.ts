import { describe, expect, it, vi } from "vitest"
import type { Translate } from "@/lib/i18n/dictionary"
import { isKnownErrorKey, translateErrorKey } from "@/lib/i18n/errors"
import {
  type AssistantChatClient,
  aiErrorKeyForHttpStatus,
  aiErrorKeyFromBody,
  buildAssistantForwardedProps,
  createAssistantChatClient,
} from "./chat-client"

const t: Translate = (key) => key

describe("isKnownErrorKey", () => {
  it("accepts known errors.* leaves of the catalog", () => {
    expect(isKnownErrorKey("errors.issue.deleted")).toBe(true)
    expect(isKnownErrorKey("errors.ai.promptInvalid")).toBe(true)
  })

  it("refuses unknown keys, subtrees, non-errors and non-strings", () => {
    expect(isKnownErrorKey("errors.doesNotExist")).toBe(false)
    expect(isKnownErrorKey("errors.auth"), "a subtree is not a leaf").toBe(
      false,
    )
    expect(isKnownErrorKey("issue.deleted")).toBe(false)
    expect(isKnownErrorKey("errors.")).toBe(false)
    expect(isKnownErrorKey(undefined)).toBe(false)
    expect(isKnownErrorKey({ key: "errors.issue.deleted" })).toBe(false)
  })
})

describe("translateErrorKey", () => {
  it("translates a known key and falls back for unknown ones", () => {
    expect(translateErrorKey("errors.issue.deleted", t)).toBe(
      "errors.issue.deleted",
    )
    expect(translateErrorKey("errors.doesNotExist", t)).toBe(
      "errors.common.unknown",
    )
  })
})

describe("aiErrorKeyFromBody", () => {
  it("surfaces a known errors.* key from a 4xx body", () => {
    expect(
      aiErrorKeyFromBody(400, {
        code: "VALIDATION",
        key: "errors.issue.deleted",
      }),
    ).toBe("errors.issue.deleted")
  })

  it("refuses unknown keys, missing keys, non-object and array bodies", () => {
    expect(
      aiErrorKeyFromBody(400, { code: "VALIDATION", key: "errors.missing" }),
    ).toBeNull()
    expect(aiErrorKeyFromBody(400, { code: "VALIDATION" })).toBeNull()
    expect(aiErrorKeyFromBody(400, { key: 42 })).toBeNull()
    expect(aiErrorKeyFromBody(400, { key: "errors." })).toBeNull()
    expect(aiErrorKeyFromBody(400, null)).toBeNull()
    expect(aiErrorKeyFromBody(400, "errors.issue.deleted")).toBeNull()
    expect(aiErrorKeyFromBody(400, ["errors.issue.deleted"])).toBeNull()
  })

  it("never reads a 5xx body (not a contract)", () => {
    expect(
      aiErrorKeyFromBody(500, {
        code: "INTERNAL",
        key: "errors.issue.deleted",
      }),
    ).toBeNull()
    expect(
      aiErrorKeyFromBody(503, {
        code: "UPSTREAM",
        key: "errors.issue.deleted",
      }),
    ).toBeNull()
  })
})

describe("aiErrorKeyForHttpStatus", () => {
  it.each([
    [401, "errors.ai.providerFailed"],
    [404, "errors.ai.providerFailed"],
    [429, "errors.ai.rateLimited"],
    [500, "errors.ai.providerFailed"],
    [502, "errors.ai.providerFailed"],
    [503, "errors.ai.notConfigured"],
    [504, "errors.ai.providerFailed"],
  ] as const)("maps HTTP %i to %s", (status, key) => {
    expect(aiErrorKeyForHttpStatus(status)).toBe(key)
  })
})

describe("buildAssistantForwardedProps", () => {
  it("builds the forwarded property body without a DOM", () => {
    expect(
      buildAssistantForwardedProps({
        contexts: [
          { id: "project-1", type: "project" },
          { id: "issue-2", type: "issue" },
        ],
        locale: "pt-BR",
      }),
    ).toEqual({
      contexts: [
        { id: "project-1", type: "project" },
        { id: "issue-2", type: "issue" },
      ],
      locale: "pt-BR",
    })
  })
  it("sends an empty array without a legacy context property", () => {
    expect(
      buildAssistantForwardedProps({ contexts: [], locale: "en" }),
    ).toEqual({ contexts: [], locale: "en" })
  })
})

describe("createAssistantChatClient (injected fetch)", () => {
  it("sends the selected context and locale as AG-UI forwarded props", async () => {
    const request = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body: unknown = JSON.parse(String(init?.body))
        expect(body).toEqual(
          expect.objectContaining({
            forwardedProps: {
              contexts: [
                { id: "artifact-1", type: "artifact" },
                { id: "project-2", type: "project" },
              ],
              locale: "en",
            },
            messages: [expect.objectContaining({ role: "user" })],
          }),
        )
        expect(JSON.stringify(body)).toContain("Draft an update")
        return new Response(null, { status: 503 })
      },
    )
    const client = createAssistantChatClient(request)

    await client.send({
      contexts: [
        { id: "artifact-1", type: "artifact" },
        { id: "project-2", type: "project" },
      ],
      locale: "en",
      prompt: "Draft an update",
    })

    expect(request).toHaveBeenCalledTimes(1)
    expect(client.error()).toBe("errors.ai.notConfigured")
    client.dispose()
  })
  function jsonResponse(status: number, body: unknown) {
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
      status,
    })
  }

  async function sendAndSettle(
    fetchImpl: typeof fetch,
    prompt = "oi",
  ): Promise<AssistantChatClient> {
    let resolveClient!: (client: AssistantChatClient) => void
    let rejectClient!: (cause: unknown) => void
    const settle = new Promise<AssistantChatClient>((resolve, reject) => {
      resolveClient = resolve
      rejectClient = reject
    })
    const client = createAssistantChatClient(fetchImpl)
    const deadline = Date.now() + 10_000
    const check = () => {
      if (client.status() === "error" || client.status() === "done") {
        client.dispose()
        if (client.status() === "error") resolveClient(client)
        else
          rejectClient(
            new Error(`expected an error, status is ${client.status()}`),
          )
        return
      }
      if (Date.now() > deadline) {
        client.dispose()
        rejectClient(new Error(`still ${client.status()} after 10 s`))
        return
      }
      setTimeout(check, 25)
    }
    void client
      .send({
        contexts: [],
        locale: "pt-BR",
        prompt,
      })
      .then(() => check())
      .catch((cause) => {
        client.dispose()
        // A rejected send already set the error state.
        if (client.status() === "error") resolveClient(client)
        else rejectClient(cause)
      })
    return settle
  }

  it("surfaces the refusal key from a 4xx JSON body (trashed context)", async () => {
    const client = await sendAndSettle(() =>
      Promise.resolve(
        jsonResponse(400, { code: "VALIDATION", key: "errors.issue.deleted" }),
      ),
    )
    expect(client.error()).toBe("errors.issue.deleted")
  })

  it("keeps the status fallback for an unknown key in a 4xx body", async () => {
    const client = await sendAndSettle(() =>
      Promise.resolve(
        jsonResponse(400, { code: "VALIDATION", key: "errors.doesNotExist" }),
      ),
    )
    expect(client.error()).toBe("errors.ai.promptInvalid")
  })

  it("keeps the status fallback for a non-JSON 4xx body", async () => {
    const client = await sendAndSettle(() =>
      Promise.resolve(
        new Response("gateway said no", {
          headers: { "content-type": "text/plain" },
          status: 400,
        }),
      ),
    )
    expect(client.error()).toBe("errors.ai.promptInvalid")
  })

  it("keeps the status mapping for a 5xx answer", async () => {
    const client = await sendAndSettle(() =>
      Promise.resolve(jsonResponse(503, { code: "INTERNAL" })),
    )
    expect(client.error()).toBe("errors.ai.notConfigured")
  })

  it("still exposes the error key to the renderer helper", async () => {
    const client = await sendAndSettle(() =>
      Promise.resolve(
        jsonResponse(400, { code: "VALIDATION", key: "errors.issue.deleted" }),
      ),
    )
    const error = client.error()
    expect(error).not.toBeNull()
    const translated =
      error && isKnownErrorKey(error) ? translateErrorKey(error, t) : null
    expect(translated).toBe("errors.issue.deleted")
  })
})
