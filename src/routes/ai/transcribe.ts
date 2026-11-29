import { createFileRoute } from "@tanstack/react-router"
import { handleAiTranscribeRequest } from "@/server/ai/transcribe-http"

export const Route = createFileRoute("/ai/transcribe")({
  server: {
    handlers: {
      POST: ({ request }) => handleAiTranscribeRequest(request),
    },
  },
})
