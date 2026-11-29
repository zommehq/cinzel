import { AGENT_CONTEXT_TYPES, type AgentContext } from "@/lib/agent-fields"
import { ValidationError } from "@/server/errors"

/** Validate the whole list; never silently discard malformed entries. */
export function parseAgentContexts(value: unknown): AgentContext[] {
  if (!Array.isArray(value) || value.length > 5) {
    throw new ValidationError("errors.agentRun.contextsInvalid")
  }
  const contexts: AgentContext[] = []
  for (const item of value) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      !("type" in item) ||
      !("id" in item) ||
      typeof item.id !== "string" ||
      !item.id.trim() ||
      item.id.length > 128 ||
      !AGENT_CONTEXT_TYPES.some((type) => type !== "none" && type === item.type)
    ) {
      throw new ValidationError("errors.agentRun.contextsInvalid")
    }
    // Narrow against the catalog without accepting arbitrary string types.
    const type = AGENT_CONTEXT_TYPES.find(
      (type) => type !== "none" && type === item.type,
    )
    if (
      !type ||
      type === "none" ||
      contexts.some(
        (context) => context.type === type && context.id === item.id,
      )
    ) {
      throw new ValidationError("errors.agentRun.contextsInvalid")
    }
    contexts.push({ id: item.id, type })
  }
  return contexts
}
