import { isTrustedOrigin, resolveTrustedOrigins } from "@/lib/trusted-origins"
import { apiErrorResponse } from "@/server/api-response"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { AppDatabase } from "@/server/commands/types"
import type { AppEnv } from "@/server/env"
import { AppError, ForbiddenError, UnauthorizedError } from "@/server/errors"
import { MAX_TRANSCRIPTION_BYTES, transcribeAudio } from "./transcribe"

const TRANSCRIPTION_TOO_LARGE = () =>
  new AppError("errors.ai.audioTooLarge", "TOO_LARGE", 413)
const TRANSCRIPTION_TYPE = () =>
  new AppError("errors.ai.audioTypeUnsupported", "VALIDATION", 400)

export interface AiTranscribeHttpDependencies {
  db?: AppDatabase
  env?: AppEnv
  /** Test hook for the gateway fetch. */
  fetchImpl?: typeof fetch
  resolveActor?: (request: Request) => Promise<WorkspaceActor | null>
}

/**
 * Reads the raw upload with the size cap applied while streaming: a body
 * over `MAX_TRANSCRIPTION_BYTES` is cancelled and refused with the i18n key
 * before any of it is held in memory.
 */
async function readBoundedAudio(request: Request): Promise<Uint8Array> {
  if (!request.body) throw TRANSCRIPTION_TYPE()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_TRANSCRIPTION_BYTES) {
        try {
          await reader.cancel()
        } catch {
          // The request is refused even when the client has already closed.
        }
        throw TRANSCRIPTION_TOO_LARGE()
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw TRANSCRIPTION_TYPE()
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

async function currentActor(
  request: Request,
  dependencies: AiTranscribeHttpDependencies,
): Promise<WorkspaceActor> {
  if (dependencies.resolveActor) {
    const actor = await dependencies.resolveActor(request)
    if (!actor) throw new UnauthorizedError()
    return actor
  }
  const { requireWorkspaceMember } = await import("@/server/session")
  return (await requireWorkspaceMember(request.headers)).actor
}

/**
 * `POST /ai/transcribe` — the dictation upload next to `/ai/chat`: the same
 * authenticated-workspace-member gate and origin check, a bounded raw body
 * (the chat route reads JSON, this one reads the audio bytes), and the
 * transcription budget of `transcribeAudio`. The answer is `{ text }`;
 * refusals carry the i18n key in the standard `{ code, key }` body.
 */
export async function handleAiTranscribeRequest(
  request: Request,
  dependencies: AiTranscribeHttpDependencies = {},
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

    const contentType = request.headers.get("content-type")
    const audio = await readBoundedAudio(request)
    const result = await transcribeAudio({
      actor,
      audio,
      contentType,
      db,
      env,
      fetchImpl: dependencies.fetchImpl,
      signal: request.signal,
    })
    return Response.json({ text: result.text })
  } catch (error) {
    if (error instanceof Response) return error
    return apiErrorResponse(error)
  }
}
