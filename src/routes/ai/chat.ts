import { createFileRoute } from "@tanstack/react-router"
import { handleAiChatRequest } from "@/server/ai/chat-http"

export const Route = createFileRoute("/ai/chat")({
  server: {
    handlers: {
      POST: ({ request }) => handleAiChatRequest(request),
    },
  },
})
