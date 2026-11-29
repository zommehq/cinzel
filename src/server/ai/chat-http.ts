import { chatParamsFromRequestBody } from "@tanstack/ai"
import { AGENT_CONTEXT_TYPES, type AgentContextType } from "@/lib/agent-fields"
import { fallbackLocale } from "@/lib/i18n/locales"
import { isTrustedOrigin, resolveTrustedOrigins } from "@/lib/trusted-origins"
import { parseAgentContexts } from "@/server/ai/contexts"
import { runAgentChat } from "@/server/ai/run-chat"
import { apiErrorResponse } from "@/server/api-response"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { AppDatabase } from "@/server/commands/types"
import type { AppEnv } from "@/server/env"
import {
  AppError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from "@/server/errors"

const MAX_PROMPT_LENGTH = 8_000
const MAX_REQUEST_BODY_BYTES = 64 * 1024
const RUNS_PER_HOUR = 20

interface RouteMessage {
  content?: unknown
  parts?: unknown
  role?: unknown
}

export interface AiChatHttpDependencies {
  db?: AppDatabase
  env?: AppEnv
  now?: () => Date
  resolveActor?: (request: Request) => Promise<WorkspaceActor | null>
  runChat?: typeof runAgentChat
}

function invalidPrompt() {
  return new ValidationError("errors.ai.promptInvalid")
}

async function readBoundedJson(request: Request): Promise<unknown> {
  if (!request.body) throw invalidPrompt()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_REQUEST_BODY_BYTES) {
        try {
          await reader.cancel()
        } catch {
          // The request is rejected even when the client has already closed.
        }
        throw new AppError("errors.ai.promptInvalid", "VALIDATION", 413)
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof AppError && error.status === 413) throw error
    throw invalidPrompt()
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return JSON.parse(text)
  } catch {
    throw invalidPrompt()
  }
}

function promptText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part) => {
      if (!part || typeof part !== "object") return []
      const text = (part as { text?: unknown; content?: unknown }).text
      const body = (part as { content?: unknown }).content
      if (typeof text === "string") return [text]
      if (typeof body === "string") return [body]
      return []
    })
    .join("")
}

function latestUserPrompt(messages: unknown[]): string {
  for (const value of [...messages].reverse()) {
    if (!value || typeof value !== "object") continue
    const message = value as RouteMessage
    if (message.role !== "user") continue
    const fromContent = promptText(message.content)
    if (fromContent) return fromContent
    if (Array.isArray(message.parts)) return promptText(message.parts)
    return ""
  }
  return ""
}

function forwardedContext(value: unknown): {
  contextId: string | null
  contextType: AgentContextType
} {
  if (value === undefined || value === null) {
    return { contextId: null, contextType: "none" }
  }
  if (typeof value !== "object") throw invalidPrompt()
  const context = value as { id?: unknown; type?: unknown }
  if (
    typeof context.type !== "string" ||
    !AGENT_CONTEXT_TYPES.includes(context.type as AgentContextType)
  ) {
    throw invalidPrompt()
  }
  if (
    context.id !== undefined &&
    context.id !== null &&
    typeof context.id !== "string"
  ) {
    throw invalidPrompt()
  }
  if (typeof context.id === "string" && context.id.length > 128) {
    throw invalidPrompt()
  }
  const contextType = context.type as AgentContextType
  return {
    contextId: (context.id as string | null | undefined) ?? null,
    contextType,
  }
}

async function currentActor(
  request: Request,
  dependencies: AiChatHttpDependencies,
) {
  if (dependencies.resolveActor) {
    const actor = await dependencies.resolveActor(request)
    if (!actor) throw new UnauthorizedError()
    return actor
  }
  const { requireWorkspaceMember } = await import("@/server/session")
  return (await requireWorkspaceMember(request.headers)).actor
}

export async function handleAiChatRequest(
  request: Request,
  dependencies: AiChatHttpDependencies = {},
): Promise<Response> {
  try {
    const env = dependencies.env ?? (await import("@/server/env")).getEnv()
    const origin = request.headers.get("origin")
    if (origin && !isTrustedOrigin(origin, resolveTrustedOrigins(env))) {
      throw new ForbiddenError()
    }
    const actor = await currentActor(request, dependencies)
    const db =
      dependencies.db ?? (await import("@/server/db-provider")).getDb(env)

    const body = await readBoundedJson(request)
    let params: Awaited<ReturnType<typeof chatParamsFromRequestBody>>
    try {
      params = await chatParamsFromRequestBody(body)
    } catch {
      throw invalidPrompt()
    }

    const prompt = latestUserPrompt(params.messages)
    if (!prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
      throw invalidPrompt()
    }
    const contexts = Object.hasOwn(params.forwardedProps, "contexts")
      ? parseAgentContexts(params.forwardedProps.contexts)
      : undefined
    const context =
      contexts === undefined
        ? forwardedContext(params.forwardedProps.context)
        : {
            contextId: contexts[0]?.id ?? null,
            contextType: contexts[0]?.type ?? "none",
          }
    const localeValue = params.forwardedProps.locale
    const locale =
      typeof localeValue === "string" && localeValue.length <= 40
        ? localeValue
        : fallbackLocale
    const now = dependencies.now?.() ?? new Date()

    const startRun = dependencies.runChat ?? runAgentChat
    const result = await startRun(
      {
        actor,
        db,
        env,
        input: {
          ...context,
          contexts,
          locale,
          now,
          prompt,
          signal: request.signal,
        },
      },
      { maxRunsPerHour: RUNS_PER_HOUR, now: dependencies.now },
    )
    return result.response
  } catch (error) {
    if (error instanceof Response) return error
    return apiErrorResponse(error)
  }
}
