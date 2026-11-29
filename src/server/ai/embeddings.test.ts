import { describe, expect, test, vi } from "vitest"
import type { AppEnv } from "@/server/env"
import {
  blobToFloat32,
  contentFor,
  contentHash,
  cosineSimilarity,
  EMBEDDINGS_BATCH_MAX,
  EMBEDDINGS_CONTENT_MAX,
  embedTexts,
  float32ToBlob,
  gatewayDocumentText,
  prepareEmbeddingDocument,
} from "./embeddings"

const fakeEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

const remoteEnv: AppEnv = {
  AI_API_KEY: "gateway-key",
  AI_BASE_URL: "https://llm.example.invalid/v1",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "production",
}

function okEmbeddings(count: number, dims: number): Response {
  return Response.json({
    data: Array.from({ length: count }, (_unused, index) => ({
      embedding: Array.from({ length: dims }, () => 0.25),
      index,
    })),
  })
}

describe("embedTexts", () => {
  test("posts the exact Vercel embedding request for queries and documents", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl: typeof fetch = async (url, init) => {
      requests.push({ init, url: String(url) })
      return okEmbeddings(1, 256)
    }
    const env = {
      ...remoteEnv,
      AI_CHAT_BASE_URL: "https://vercel.invalid/v1/",
      AI_GATEWAY_API_KEY: "fixture-vercel-key",
      OPENCODE_CINZEL_API_KEY: "fixture-zen-key",
    }
    for (const [kind, text, expected] of [
      ["query", "como resetar a senha", "como resetar a senha"],
      [
        "document",
        gatewayDocumentText({ description: "Corpo", title: "Título" }),
        "Título\nCorpo",
      ],
    ] as const) {
      const [vector] = await embedTexts(env, [text], kind, { fetchImpl })
      expect(vector).toHaveLength(256)
      const request = requests.at(-1)
      expect(request?.url).toBe("https://vercel.invalid/v1/embeddings")
      expect(request?.init?.method).toBe("POST")
      expect(new Headers(request?.init?.headers).get("authorization")).toBe(
        "Bearer fixture-vercel-key",
      )
      expect(JSON.parse(String(request?.init?.body))).toEqual({
        dimensions: 256,
        input: [expected],
        model: "openai/text-embedding-3-small",
      })
    }
    expect(requests).toHaveLength(2)
  })

  test("rejects the entire malformed Gateway response with a safe error", async () => {
    const secret = "fixture-vercel-key"
    const env = { ...remoteEnv, AI_GATEWAY_API_KEY: secret }
    const validRow = { embedding: Array(256).fill(0.25), index: 0 }
    for (const body of [
      secret,
      JSON.stringify({ data: [validRow, { index: 1 }] }),
      JSON.stringify({ data: [{ ...validRow, embedding: [secret] }] }),
      JSON.stringify({ data: [{ ...validRow, index: 1 }] }),
    ]) {
      const fetchImpl: typeof fetch = async () => new Response(body)
      await expect(
        embedTexts(env, ["busca"], "query", { fetchImpl }),
      ).rejects.toMatchObject({
        code: "EMBEDDINGS_RESPONSE_INVALID",
        message: "errors.ai.providerFailed",
      })
    }
  })

  test("does not expose the Gateway credential from a rejected request", async () => {
    const secret = "fixture-vercel-key"
    const fetchImpl: typeof fetch = async () => {
      throw new Error(`Bearer ${secret}`)
    }
    await expect(
      embedTexts(
        { ...remoteEnv, AI_GATEWAY_API_KEY: secret },
        ["busca"],
        "query",
        {
          fetchImpl,
        },
      ),
    ).rejects.toMatchObject({
      code: "EMBEDDINGS_REQUEST_FAILED",
      message: "errors.ai.providerFailed",
    })
  })

  test("returns no vectors for no texts", async () => {
    expect(await embedTexts(fakeEnv, [], "document")).toEqual([])
  })

  // Mutation captured: the fake provider must stay deterministic, so the
  // offline suites and the local E2E can rank by real cosine values.
  test("the fake provider is deterministic and honors the configured dimensions", async () => {
    const [first, again, other] = await embedTexts(
      fakeEnv,
      ["Tela de login", "Tela de login", "Relatório de despesas"],
      "document",
    )
    expect(first).toHaveLength(256)
    expect(Array.from(first)).toEqual(Array.from(again))
    expect(Array.from(first)).not.toEqual(Array.from(other))
    expect(
      (
        await embedTexts(
          { ...fakeEnv, AI_EMBEDDINGS_DIMENSIONS: "64" },
          ["Tela de login"],
          "document",
        )
      )[0],
    ).toHaveLength(64)
  })

  test("posts one request per 32 inputs with the model dimensions and prompt kind", async () => {
    const requests: { body: string; headers: Record<string, string> }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        input: string[]
        dimensions?: number
        model?: string
        prompt_name?: string
      }
      requests.push({
        body: JSON.stringify(body),
        headers: { ...(init?.headers as Record<string, string>) },
      })
      return okEmbeddings(body.input.length, body.dimensions ?? 256)
    }
    const texts = Array.from(
      { length: EMBEDDINGS_BATCH_MAX + 1 },
      (_unused, i) => `texto ${i}`,
    )
    const vectors = await embedTexts(remoteEnv, texts, "query", { fetchImpl })
    expect(vectors).toHaveLength(EMBEDDINGS_BATCH_MAX + 1)
    expect(requests).toHaveLength(2)
    const first = JSON.parse(requests[0]?.body ?? "{}") as {
      dimensions: number
      input: string[]
      model: string
      prompt_name: string
    }
    expect(first.input).toHaveLength(EMBEDDINGS_BATCH_MAX)
    expect(first.dimensions).toBe(256)
    expect(first.model).toBe("embeddinggemma-300m")
    expect(first.prompt_name).toBe("query")
    expect(requests[0]?.headers.Authorization).toBe("Bearer gateway-key")
    expect(requests[1]?.headers.Authorization).toBe("Bearer gateway-key")
  })

  // Mutation captured (DJA-182): the production gateway ignores
  // `prompt_name`, so the task instruction must ride in the input text
  // itself — on both sides (query and document) — or the model runs
  // without it and the ranking degrades.
  test("sends the task-prefixed text and keeps prompt_name (DJA-182)", async () => {
    const bodies: { input: string[]; prompt_name: string }[] = []
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as {
        input: string[]
        prompt_name: string
      }
      bodies.push({ input: body.input, prompt_name: body.prompt_name })
      return okEmbeddings(body.input.length, 256)
    }
    await embedTexts(remoteEnv, ["como resetar a senha"], "query", {
      fetchImpl,
    })
    expect(bodies[0]?.input).toEqual([
      "task: search result | query: como resetar a senha",
    ])
    expect(bodies[0]?.prompt_name).toBe("query")

    // Documents are composed by `contentFor`: the real title (or `none`)
    // plus the body ride the document prefix.
    const document = contentFor({
      description: "Corpo do documento",
      title: "Título",
    })
    expect(document).toBe("title: Título | text: Corpo do documento")
    await embedTexts(remoteEnv, [document], "document", { fetchImpl })
    expect(bodies[1]?.input).toEqual([
      "title: Título | text: Corpo do documento",
    ])
    expect(bodies[1]?.prompt_name).toBe("document")
  })

  // Mutation captured: a capacity 503 must retry once after a short
  // Retry-After instead of surfacing to the user as a provider failure.
  test("retries one capacity 503 after the Retry-After wait", async () => {
    const calls = vi.fn(async () => {
      if (calls.mock.calls.length === 1) {
        return new Response(
          JSON.stringify({ error: { code: "llm_capacity" } }),
          {
            headers: { "Retry-After": "1" },
            status: 503,
          },
        )
      }
      return okEmbeddings(1, 256)
    })
    const [vector] = await embedTexts(remoteEnv, ["texto"], "document", {
      fetchImpl: calls as unknown as typeof fetch,
    })
    expect(vector).toHaveLength(256)
    expect(calls).toHaveBeenCalledTimes(2)
  })

  test("throws the capacity key when the wait is long or the retry is refused", async () => {
    const longWait: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "llm_capacity" } }), {
        headers: { "Retry-After": "30" },
        status: 503,
      })
    await expect(
      embedTexts(remoteEnv, ["texto"], "document", { fetchImpl: longWait }),
    ).rejects.toMatchObject({ key: "errors.ai.capacity", status: 503 })

    // Without a usable Retry-After there is nothing to wait for.
    const noWait: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "llm_capacity" } }), {
        status: 503,
      })
    await expect(
      embedTexts(remoteEnv, ["texto"], "document", { fetchImpl: noWait }),
    ).rejects.toMatchObject({ key: "errors.ai.capacity" })

    // A second refusal (after a successful wait) also maps to capacity.
    let refusals = 0
    const doubleRefusal: typeof fetch = async () => {
      refusals += 1
      return new Response(JSON.stringify({ error: { code: "llm_capacity" } }), {
        headers: refusals === 1 ? { "Retry-After": "1" } : undefined,
        status: 503,
      })
    }
    await expect(
      embedTexts(remoteEnv, ["texto"], "document", {
        fetchImpl: doubleRefusal,
      }),
    ).rejects.toMatchObject({ key: "errors.ai.capacity" })
    expect(refusals).toBe(2)
  })

  test("a 503 without the capacity code is a provider failure, not capacity", async () => {
    const other: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "something_else" } }), {
        status: 503,
      })
    await expect(
      embedTexts(remoteEnv, ["texto"], "document", { fetchImpl: other }),
    ).rejects.toMatchObject({ key: "errors.ai.providerFailed" })
  })

  // Mutation captured: treating any second 503 as capacity would swallow a
  // genuine provider failure that arrives right after the one warranted
  // retry.
  test("re-validates a second 503: only llm_capacity stays the capacity key", async () => {
    let calls = 0
    const flapping: typeof fetch = async () => {
      calls += 1
      return new Response(
        JSON.stringify({
          error: { code: calls === 1 ? "llm_capacity" : "unrelated" },
        }),
        {
          headers: calls === 1 ? { "Retry-After": "1" } : undefined,
          status: 503,
        },
      )
    }
    await expect(
      embedTexts(remoteEnv, ["texto"], "document", { fetchImpl: flapping }),
    ).rejects.toMatchObject({
      key: "errors.ai.providerFailed",
      status: 503,
    })
    expect(calls).toBe(2)
  })

  // Mutation captured: a retry wait that ignores the signal keeps sleeping
  // (and sends the second request) long after the caller aborted.
  test("an abort during the capacity wait settles without the second request or a pending timer", async () => {
    vi.useFakeTimers()
    try {
      const requests: string[] = []
      const fetchImpl: typeof fetch = async (_input, init) => {
        requests.push(String(init?.body))
        if (requests.length === 1) {
          return new Response(
            JSON.stringify({ error: { code: "llm_capacity" } }),
            {
              headers: { "Retry-After": "5" },
              status: 503,
            },
          )
        }
        return okEmbeddings(1, 256)
      }
      const controller = new AbortController()
      const pending = embedTexts(remoteEnv, ["texto"], "document", {
        fetchImpl,
        signal: controller.signal,
      })
      const outcome = pending.then(
        () => "resolved",
        (error: unknown) => `rejected:${(error as Error).name}`,
      )
      await vi.advanceTimersByTimeAsync(1_000) // inside the 5 s wait
      controller.abort()
      expect(await outcome).toBe("rejected:AbortError")
      // The second request was never sent, and the wait's timer and the
      // abort listener are gone.
      expect(requests).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  // Mutation captured: a retry wait that drops the signal listener on a
  // normal settle would leave a pending timer behind.
  test("the capacity retry keeps working with a live signal and leaves no timer", async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const fetchImpl: typeof fetch = async () => {
        calls += 1
        return calls === 1
          ? new Response(JSON.stringify({ error: { code: "llm_capacity" } }), {
              headers: { "Retry-After": "1" },
              status: 503,
            })
          : okEmbeddings(1, 256)
      }
      const pending = embedTexts(remoteEnv, ["texto"], "document", {
        fetchImpl,
        signal: new AbortController().signal,
      })
      await vi.advanceTimersByTimeAsync(1_000)
      const [vector] = await pending
      expect(vector).toHaveLength(256)
      expect(calls).toBe(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  test("a second capacity refusal keeps the capacity key with a live signal", async () => {
    vi.useFakeTimers()
    try {
      let refusals = 0
      const fetchImpl: typeof fetch = async () => {
        refusals += 1
        return new Response(
          JSON.stringify({ error: { code: "llm_capacity" } }),
          {
            headers: refusals === 1 ? { "Retry-After": "1" } : undefined,
            status: 503,
          },
        )
      }
      const pending = embedTexts(remoteEnv, ["texto"], "document", {
        fetchImpl,
        signal: new AbortController().signal,
      })
      // Keep the rejection handled while the fake clock advances; the
      // assertion below still observes the rejection itself.
      void pending.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(pending).rejects.toMatchObject({
        key: "errors.ai.capacity",
        status: 503,
      })
      expect(refusals).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test("an already-aborted signal skips the retry wait and rejects with the abort reason", async () => {
    // The stub still answers the first refusal (a real fetch would not,
    // but the point is the wait): with the signal already aborted the
    // retry sleep must reject at once, without waiting the 5 s.
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: "llm_capacity" } }), {
        headers: { "Retry-After": "5" },
        status: 503,
      })
    const controller = new AbortController()
    controller.abort()
    const started = Date.now()
    await expect(
      embedTexts(remoteEnv, ["texto"], "document", {
        fetchImpl,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(Date.now() - started).toBeLessThan(500)
  })

  test("refuses when AI has no key and is not local", async () => {
    await expect(
      embedTexts(
        {
          APP_URL: "http://localhost:3000",
          BETTER_AUTH_SECRET: "x",
          ENV: "production",
        },
        ["texto"],
        "document",
      ),
    ).rejects.toMatchObject({ key: "errors.ai.notConfigured" })
  })
})

describe("vector encoding and math", () => {
  test("float32 round-trips through the on-disk blob encoding", () => {
    const vector = Float32Array.from([0.5, -0.25, 1 / 3, -7])
    const bytes = float32ToBlob(vector)
    expect(bytes.byteLength).toBe(vector.length * 4)
    expect(Array.from(blobToFloat32(bytes))).toEqual(Array.from(vector))
    // A view into a larger buffer also round-trips (drizzle hands back a
    // copy of the stored blob, but both shapes must be accepted).
    const larger = new Float32Array([0, 0, ...vector, 0, 0])
    const view = larger.subarray(2, 6)
    expect(Array.from(blobToFloat32(float32ToBlob(view)))).toEqual(
      Array.from(vector),
    )
  })

  test("cosine is a dot product for unit vectors and safe on shape mismatches", () => {
    const a = Float32Array.from([1, 0])
    const b = Float32Array.from([0, 1])
    expect(cosineSimilarity(a, a)).toBeCloseTo(1)
    expect(cosineSimilarity(a, b)).toBeCloseTo(0)
    expect(cosineSimilarity(a, Float32Array.from([1, 0, 0]))).toBe(0)
    expect(cosineSimilarity(Float32Array.from([]), a)).toBe(0)
  })
})

describe("content and hash", () => {
  test("distinguishes Gateway JSON strings when truncation splits a surrogate pair", async () => {
    const prefix = "x".repeat(EMBEDDINGS_CONTENT_MAX - 1)
    const split = await prepareEmbeddingDocument({ title: `${prefix}😀` }, true)
    const replacement = await prepareEmbeddingDocument(
      { title: `${prefix}\uFFFD` },
      true,
    )
    expect(split.content).toBe(`${prefix}\uD83D`)
    expect(replacement.content).toBe(`${prefix}\uFFFD`)
    expect(split.hash).not.toBe(replacement.hash)
  })

  // Mutation captured (DJA-182): a content change that only re-prefixes
  // the text (the task prefixes) must still reach the wire as the new
  // format, and the `none` marker keeps title-less documents deterministic.
  test("contentFor carries the document task prefix and caps the length", () => {
    expect(contentFor({ title: "Título" })).toBe("title: Título | text: ")
    expect(contentFor({ description: "Descrição", title: "Título" })).toBe(
      "title: Título | text: Descrição",
    )
    expect(
      contentFor({
        bodyMarkdown: "# Corpo",
        title: "Título",
      }),
    ).toBe("title: Título | text: # Corpo")
    // No title (or blank): the prefix writes the `none` marker.
    expect(contentFor({ description: "Só corpo", title: "  " })).toBe(
      "title: none | text: Só corpo",
    )
    const long = "x".repeat(EMBEDDINGS_CONTENT_MAX + 500)
    expect(contentFor({ title: long }).length).toBe(EMBEDDINGS_CONTENT_MAX)
  })

  test("contentHash is stable and content-sensitive", async () => {
    const first = await contentHash("Tela de login")
    const same = await contentHash("Tela de login")
    const other = await contentHash("Tela de logout")
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(first).toBe(same)
    expect(first).not.toBe(other)
  })
})
