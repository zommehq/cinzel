/**
 * Closed catalog of API key scopes, `<resource>:<action>`.
 *
 * The api-key plugin stores permissions as `Record<resource, action[]>`; the
 * conversion between the two shapes lives here and nowhere else. The list is
 * versioned on the server: a scope that leaves the catalog stops authorizing
 * old keys instead of granting something the code no longer interprets.
 */
export const API_SCOPES = [
  "workspace:read",
  "issues:read",
  "issues:write",
  "projects:write",
  "initiatives:write",
  "artifacts:read",
  "artifacts:write",
  "views:write",
  "teams:write",
  "members:read",
  "members:write",
  "agents:write",
  "intakes:read",
  "intakes:write",
  "agent:read",
  "agent:write",
  "skills:read",
  "skills:write",
  "inbox:write",
  "preferences:write",
  "api_keys:read",
  "api_keys:write",
  "workspaces:write",
  "webhooks:read",
  "webhooks:write",
] as const

export type ApiScope = (typeof API_SCOPES)[number]

export function isApiScope(value: string): value is ApiScope {
  return (API_SCOPES as readonly string[]).includes(value)
}

function splitScope(scope: ApiScope): [resource: string, action: string] {
  const separator = scope.lastIndexOf(":")
  return [scope.slice(0, separator), scope.slice(separator + 1)]
}

/** `["issues:read", "issues:write"]` → `{ issues: ["read", "write"] }`. */
export function toStoredPermissions(
  scopes: readonly ApiScope[],
): Record<string, string[]> {
  const stored: Record<string, string[]> = {}
  for (const scope of scopes) {
    const [resource, action] = splitScope(scope)
    const actions = stored[resource] ?? []
    if (!actions.includes(action)) actions.push(action)
    stored[resource] = actions
  }
  return stored
}

/** Inverse of `toStoredPermissions`; unknown scopes are dropped, not inherited. */
export function fromStoredPermissions(
  stored: Record<string, unknown> | null | undefined,
): ApiScope[] {
  if (!stored || typeof stored !== "object") return []
  const scopes: ApiScope[] = []
  for (const [resource, actions] of Object.entries(stored)) {
    if (!Array.isArray(actions)) continue
    for (const action of actions) {
      const candidate = `${resource}:${String(action)}`
      if (isApiScope(candidate) && !scopes.includes(candidate)) {
        scopes.push(candidate)
      }
    }
  }
  return scopes
}
