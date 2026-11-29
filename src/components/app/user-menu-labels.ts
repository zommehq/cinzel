import type { SidebarTreeWorkspace } from "@/components/app/sidebar-tree"

/**
 * DJA-288 — the labels of the sidebar's workspace switcher (the `UserMenu`
 * in `sidebar-tree.tsx`). The trigger — avatar and name, plus the tooltip/
 * aria-label while the sidebar is collapsed — shows the ACTIVE WORKSPACE:
 * before the fix it showed the logged-in user, which operators read as the
 * workspace. The signed-in user is shown only by the user menu in the
 * sidebar footer; the switcher menu lists the workspaces and nothing else.
 */
export function userMenuLabels(
  workspace: Pick<SidebarTreeWorkspace, "id" | "name">,
): {
  /** The trigger text and the collapsed tooltip/aria-label. */
  label: string
  /** `AvatarFallback` `name`: the workspace's initials and color. */
  avatarName: string
  /** `AvatarFallback` `seed`: the workspace's stable identity. */
  avatarSeed: string
} {
  return {
    label: workspace.name,
    avatarName: workspace.name,
    avatarSeed: workspace.id,
  }
}
