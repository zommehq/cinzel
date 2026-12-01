const FINAL_TEXT = "Rascunho pronto para revisão."
/** Deterministic transcription of any upload on the fake provider. */
export const FAKE_TRANSCRIPT = "Ditado de teste pronto para revisão."
const FAKE_MODEL = "fake"
/** Deterministic dimension of the fake embedding output. */
const FAKE_EMBEDDINGS_DIMENSIONS = 256

/**
 * Hashed bag-of-words embedding for the fake provider: word-shape tokens are
 * hashed into a signed axis, so texts sharing words end up close in cosine
 * space and the search/duplicate/related flows work offline and
 * deterministically.
 */
function fakeEmbedding(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0)
  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
  for (const token of normalized.match(/\p{L}[\p{L}\p{N}-]*/gu) ?? []) {
    if (token.length < 2) continue
    let hash = 0x811c9dc5
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193)
    }
    const dimension = (hash >>> 0) % dimensions
    const sign = hash & 0x80000000 ? -1 : 1
    vector[dimension] += sign
  }
  let norm = 0
  for (const value of vector) norm += value * value
  if (norm > 0) {
    norm = Math.sqrt(norm)
    for (let index = 0; index < dimensions; index += 1) {
      vector[index] /= norm
    }
  }
  return vector
}

interface FakeRequest {
  dimensions?: unknown
  input?: unknown
  instructions?: unknown
  messages?: unknown
  model?: unknown
  prompt_name?: unknown
  tools?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getText(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  return value
    .filter(isRecord)
    .map((part) => {
      if (typeof part.text === "string") return part.text
      if (typeof part.content === "string") return part.content
      return ""
    })
    .join("")
}

function messageText(value: unknown): string {
  if (!isRecord(value)) return ""
  return getText(value.content)
}

function userPrompt(request: FakeRequest): string {
  const messages = Array.isArray(request.messages) ? request.messages : []
  for (const message of [...messages].reverse()) {
    if (isRecord(message) && message.role === "user") {
      return messageText(message)
    }
  }

  const input = Array.isArray(request.input) ? request.input : []
  for (const message of [...input].reverse()) {
    if (isRecord(message) && message.role === "user") {
      return messageText(message)
    }
  }
  return ""
}

function firstTeamId(request: FakeRequest): string {
  const chunks: string[] = []
  if (typeof request.instructions === "string")
    chunks.push(request.instructions)
  for (const value of [request.messages, request.input]) {
    if (!Array.isArray(value)) continue
    for (const message of value) {
      if (!isRecord(message)) continue
      chunks.push(getText(message.content))
    }
  }
  for (const chunk of chunks) {
    const match = /<team\s+id="([^"]+)"/.exec(chunk)
    if (match?.[1]) return match[1]
  }
  return ""
}

function hasToolResult(request: FakeRequest): boolean {
  const messages = Array.isArray(request.messages) ? request.messages : []
  if (
    messages.some((message) => isRecord(message) && message.role === "tool")
  ) {
    return true
  }

  const input = Array.isArray(request.input) ? request.input : []
  return input.some(
    (item) => isRecord(item) && item.type === "function_call_output",
  )
}

function requestFrom(body: BodyInit | null | undefined): FakeRequest {
  if (typeof body !== "string") return {}
  try {
    const value: unknown = JSON.parse(body)
    return isRecord(value) ? value : {}
  } catch {
    return {}
  }
}

function draftProposal(request: FakeRequest, prompt: string) {
  const trimmed = prompt.trimStart()
  const issue = trimmed.startsWith("issue:")
  const intake = trimmed.startsWith("intake:")
  const weekly = trimmed.startsWith("weekly:")
  if (weekly) {
    return {
      name: "propose_weekly_update",
      argumentsValue: {
        body: "Resumo semanal para revisão.",
        health: "on_track",
      },
    }
  }
  const source = issue
    ? trimmed.slice(6).trimStart()
    : intake
      ? trimmed.slice(7).trimStart()
      : prompt
  const lines = source.split(/\r?\n/)
  const title = (lines[0] ?? "").slice(0, 80)
  if (intake) {
    return {
      name: "propose_intake",
      argumentsValue: {
        context: lines[1] ?? "",
        expectedOutcome: lines.slice(2).join("\n"),
        teamId: firstTeamId(request),
        title,
      },
    }
  }
  if (issue) {
    return {
      name: "propose_issue",
      argumentsValue: {
        description: source,
        teamId: firstTeamId(request),
        title,
      },
    }
  }
  return {
    name: "propose_artifact",
    argumentsValue: {
      bodyMarkdown: `# ${title}\n\n${prompt}`,
      kind: "spec",
      title,
    },
  }
}

function chatChunk(
  delta: Record<string, unknown>,
  finishReason: string | null,
  model: string,
): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 0,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

function chatCompletionStream(request: FakeRequest, prompt: string): string {
  const model = typeof request.model === "string" ? request.model : FAKE_MODEL
  if (
    Array.isArray(request.tools) &&
    request.tools.length > 0 &&
    !hasToolResult(request)
  ) {
    const { argumentsValue, name: toolName } = draftProposal(request, prompt)
    return `${chatChunk(
      {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_fake",
            type: "function",
            function: {
              arguments: JSON.stringify(argumentsValue),
              name: toolName,
            },
          },
        ],
      },
      "tool_calls",
      model,
    )}data: [DONE]\n\n`
  }

  return `${chatChunk({ role: "assistant", content: FINAL_TEXT }, "stop", model)}data: [DONE]\n\n`
}

function responseEvent(type: string, value: Record<string, unknown>): string {
  const data = JSON.stringify({ type, ...value })
  return `event: ${type}\ndata: ${data}\n\n`
}

function responseBase(model: string, output: unknown[]) {
  return {
    id: "resp_fake",
    object: "response",
    created_at: 0,
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    model,
    output,
    parallel_tool_calls: true,
    temperature: 1,
    tool_choice: "auto",
    tools: [],
    usage: {
      input_tokens: 1,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 1,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 2,
    },
  }
}

function responsesStream(request: FakeRequest, prompt: string): string {
  const model = typeof request.model === "string" ? request.model : FAKE_MODEL
  const toolCall =
    Array.isArray(request.tools) &&
    request.tools.length > 0 &&
    !hasToolResult(request)
  if (toolCall) {
    const { argumentsValue, name: toolName } = draftProposal(request, prompt)
    const argumentsText = JSON.stringify(argumentsValue)
    const item = {
      id: "fc_fake",
      type: "function_call",
      status: "completed",
      call_id: "call_fake",
      name: toolName,
      arguments: argumentsText,
    }
    return [
      responseEvent("response.created", {
        response: { id: "resp_fake", model, status: "in_progress" },
      }),
      responseEvent("response.output_item.added", {
        output_index: 0,
        item: { ...item, status: "in_progress", arguments: "" },
      }),
      responseEvent("response.function_call_arguments.delta", {
        item_id: item.id,
        output_index: 0,
        delta: argumentsText,
      }),
      responseEvent("response.function_call_arguments.done", {
        item_id: item.id,
        output_index: 0,
        arguments: argumentsText,
      }),
      responseEvent("response.completed", {
        response: responseBase(model, [item]),
      }),
    ].join("")
  }

  const message = {
    id: "msg_fake",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", annotations: [], text: FINAL_TEXT }],
  }
  return [
    responseEvent("response.created", {
      response: { id: "resp_fake", model, status: "in_progress" },
    }),
    responseEvent("response.output_text.delta", {
      output_index: 0,
      content_index: 0,
      item_id: message.id,
      delta: FINAL_TEXT,
    }),
    responseEvent("response.completed", {
      response: responseBase(model, [message]),
    }),
  ].join("")
}

export const fakeAiFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input)
  const body =
    init?.body ??
    (input instanceof Request ? await input.clone().text() : undefined)
  if (url.endsWith("/embeddings")) {
    const request = requestFrom(body)
    const inputs = Array.isArray(request.input) ? request.input : []
    const model = typeof request.model === "string" ? request.model : FAKE_MODEL
    const dimensions =
      typeof request.dimensions === "number" &&
      Number.isInteger(request.dimensions) &&
      request.dimensions > 0
        ? request.dimensions
        : FAKE_EMBEDDINGS_DIMENSIONS
    const data = inputs.map((value, index) => ({
      embedding: fakeEmbedding(String(value ?? ""), dimensions),
      index,
      object: "embedding",
    }))
    return Response.json({
      data,
      model,
      object: "list",
      usage: {
        prompt_tokens: 0,
        total_tokens: 0,
      },
    })
  }
  if (url.endsWith("/audio/transcriptions")) {
    // The upload is never parsed or kept: the fake answers a deterministic
    // transcript for any audio body.
    return Response.json({ model: FAKE_MODEL, text: FAKE_TRANSCRIPT })
  }
  const request = requestFrom(body)
  const prompt = userPrompt(request)
  const stream = url.endsWith("/responses")
    ? responsesStream(request, prompt)
    : chatCompletionStream(request, prompt)

  return new Response(stream, {
    headers: { "content-type": "text/event-stream" },
  })
}
