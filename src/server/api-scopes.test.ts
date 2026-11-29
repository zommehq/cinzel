import { describe, expect, test } from "vitest"
import {
  API_SCOPES,
  type ApiScope,
  fromStoredPermissions,
  isApiScope,
  toStoredPermissions,
} from "./api-scopes"

describe("api scopes", () => {
  test("groups scopes by resource in the plugin permission shape", () => {
    expect(toStoredPermissions(["issues:read", "issues:write"])).toEqual({
      issues: ["read", "write"],
    })
    expect(toStoredPermissions(["workspace:read", "workspace:read"])).toEqual({
      workspace: ["read"],
    })
  })

  test("agent management scope is explicit and never retroactively granted", () => {
    expect(isApiScope("agents:write")).toBe(true)
    expect(toStoredPermissions(["agents:write"])).toEqual({ agents: ["write"] })
    expect(fromStoredPermissions({ agents: ["write"] })).toEqual([
      "agents:write",
    ])
    expect(
      fromStoredPermissions({ members: ["write"], agent: ["write"] }),
    ).not.toContain("agents:write")
  })

  test("round-trips the whole catalog", () => {
    expect(fromStoredPermissions(toStoredPermissions(API_SCOPES))).toEqual([
      ...API_SCOPES,
    ])
  })

  test("drops unknown resources and actions instead of inheriting them", () => {
    expect(
      fromStoredPermissions({
        issues: ["read", "delete"],
        workspace: "read",
        billing: ["write"],
      }),
    ).toEqual(["issues:read"])
    expect(fromStoredPermissions(null)).toEqual([])
    expect(fromStoredPermissions(undefined)).toEqual([])
  })

  test("recognizes only cataloged scopes", () => {
    expect(isApiScope("issues:write")).toBe(true)
    expect(isApiScope("projects:write")).toBe(true)
    expect(isApiScope("initiatives:write")).toBe(true)
    expect(isApiScope("artifacts:read")).toBe(true)
    expect(isApiScope("artifacts:write")).toBe(true)
    expect(isApiScope("issues:delete")).toBe(false)
    expect(isApiScope("workspace:admin")).toBe(false)
  })

  test("stores and restores artifact scopes under their resource", () => {
    expect(toStoredPermissions(["artifacts:read", "artifacts:write"])).toEqual({
      artifacts: ["read", "write"],
    })
    expect(fromStoredPermissions({ artifacts: ["read", "write"] })).toEqual([
      "artifacts:read",
      "artifacts:write",
    ])
  })

  test("stores and restores the views scope under its resource", () => {
    expect(toStoredPermissions(["views:write"])).toEqual({ views: ["write"] })
    expect(fromStoredPermissions({ views: ["write"] })).toEqual(["views:write"])
    expect(isApiScope("views:write")).toBe(true)
    expect(isApiScope("views:read")).toBe(false)
  })

  test("catalogs the S0 scopes and round-trips them under their resource", () => {
    // Reserved for the mcp-full-parity slices: they register tools under
    // these scopes without touching the shared catalog again.
    const reserved: ApiScope[] = [
      "teams:write",
      "members:read",
      "members:write",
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
    ]
    for (const scope of reserved) expect(isApiScope(scope)).toBe(true)
    expect(fromStoredPermissions(toStoredPermissions(reserved))).toEqual(
      reserved,
    )
    expect(toStoredPermissions(["api_keys:read", "api_keys:write"])).toEqual({
      api_keys: ["read", "write"],
    })
    expect(toStoredPermissions(["members:read", "members:write"])).toEqual({
      members: ["read", "write"],
    })
    // Siblings the S0 slices do not open stay refused.
    expect(isApiScope("teams:read")).toBe(false)
    expect(isApiScope("agent:delete")).toBe(false)
    expect(isApiScope("workspaces:read")).toBe(false)
  })
})
