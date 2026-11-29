import { describe, expect, it } from "vitest"
import type { SidebarTreeWorkspace } from "./sidebar-tree"
import { userMenuLabels } from "./user-menu-labels"

describe("userMenuLabels (DJA-288)", () => {
  const WORKSPACES: SidebarTreeWorkspace[] = [
    {
      id: "07d2158d-11f6-485c-a5c0-9776c75b0742",
      name: "Acme",
      role: "owner",
    },
    {
      id: "d4ac5a27-2efe-4de6-897e-92d9495c0524",
      name: "ada",
      role: "member",
    },
  ]
  const [acme, dja] = WORKSPACES

  it("labels the trigger with the active workspace, not the user", () => {
    const labels = userMenuLabels(acme)
    expect(labels.label).toBe("Acme")
    expect(labels.avatarName).toBe("Acme")
    expect(labels.avatarSeed).toBe(acme.id)
  })

  it("the label follows the active workspace when it changes", () => {
    const before = userMenuLabels(acme)
    const after = userMenuLabels(dja)
    expect(before.label).toBe("Acme")
    expect(after.label).toBe("ada")
    expect(after.avatarName).toBe("ada")
    expect(after.avatarSeed).toBe(dja.id)
  })
})
