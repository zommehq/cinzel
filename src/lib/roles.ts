export const workspaceRoles = ["owner", "admin", "member"] as const
export type WorkspaceRole = (typeof workspaceRoles)[number]

export function canAdministerWorkspace(role: WorkspaceRole): boolean {
  return role === "owner" || role === "admin"
}

export function canWriteWorkspace(role: WorkspaceRole): boolean {
  return role === "owner" || role === "admin" || role === "member"
}

export function isWorkspaceRole(value: string): value is WorkspaceRole {
  return (workspaceRoles as readonly string[]).includes(value)
}
