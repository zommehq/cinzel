import { createServerFn } from "@tanstack/react-start"
import { getEnv } from "@/server/env"

export const loadCollabEnabled = createServerFn({ method: "GET" }).handler(
  () => getEnv().COLLAB_ENABLED === "true",
)
