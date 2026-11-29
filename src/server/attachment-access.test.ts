import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { ForbiddenError } from "@/server/errors"
import type { TransportActor } from "./attachment-access"
import {
  assertAttachmentBaseScope,
  assertAttachmentScope,
  attachmentBaseScope,
  attachmentTargetScope,
  canUploadFor,
} from "./attachment-access"

function human(role: "owner" | "admin" | "member"): TransportActor {
  return {
    email: "human@cinzel.local",
    kind: "human",
    role,
    userId: "u_1",
    workspaceId: "w_1",
  }
}

function api(
  scopes: ApiScope[],
  role: "owner" | "admin" | "member" = "member",
) {
  return {
    credentialId: "key_1",
    email: "agent@cinzel.local",
    kind: "ai_agent" as const,
    role,
    scopes,
    userId: "u_2",
    workspaceId: "w_1",
  }
}

describe("attachment scope map", () => {
  test("maps each target to the scopes of its real commands", () => {
    expect(attachmentBaseScope("read")).toBe("artifacts:read")
    expect(attachmentBaseScope("write")).toBe("artifacts:write")
    expect(attachmentTargetScope("issue", "read")).toBe("issues:read")
    expect(attachmentTargetScope("issue", "write")).toBe("issues:write")
    expect(attachmentTargetScope("project", "read")).toBe("workspace:read")
    expect(attachmentTargetScope("project", "write")).toBe("projects:write")
    expect(attachmentTargetScope("initiative", "read")).toBe("workspace:read")
    expect(attachmentTargetScope("initiative", "write")).toBe(
      "initiatives:write",
    )
    expect(attachmentTargetScope("artifact", "read")).toBe("artifacts:read")
    expect(attachmentTargetScope("artifact", "write")).toBe("artifacts:write")
  })

  test("write scopes never imply read scopes", () => {
    expect(() =>
      assertAttachmentScope(api(["issues:write"]), "issue", "read"),
    ).toThrowError(ForbiddenError)
    expect(() =>
      assertAttachmentScope(api(["projects:write"]), "project", "read"),
    ).toThrowError(ForbiddenError)
    expect(() =>
      assertAttachmentScope(api(["artifacts:write"]), "artifact", "read"),
    ).toThrowError(ForbiddenError)
    // A write that also carries its reads passes.
    expect(() =>
      assertAttachmentScope(
        api(["artifacts:write", "artifacts:read"]),
        "artifact",
        "read",
      ),
    ).not.toThrow()
  })
})

describe("assertAttachmentScope", () => {
  test("a human actor (no scope list) passes through every target and action", () => {
    for (const role of ["owner", "admin", "member"] as const) {
      for (const target of [
        "issue",
        "project",
        "initiative",
        "artifact",
      ] as const) {
        expect(() =>
          assertAttachmentScope(human(role), target, "read"),
        ).not.toThrow()
        expect(() =>
          assertAttachmentScope(human(role), target, "write"),
        ).not.toThrow()
      }
    }
  })

  test("an API key needs the base scope and the target scope, nothing else", () => {
    const forbidden: Array<
      [
        ApiScope[],
        "issue" | "project" | "initiative" | "artifact",
        "read" | "write",
      ]
    > = [
      // Base only, without the target scope.
      [["artifacts:write"], "issue", "write"],
      [["artifacts:read"], "issue", "read"],
      [["artifacts:write"], "project", "write"],
      [["artifacts:write"], "initiative", "write"],
      // Target only, without the base scope.
      [["issues:write"], "issue", "write"],
      [["issues:read"], "issue", "read"],
      [["workspace:read"], "project", "read"],
      [["projects:write"], "project", "write"],
      [["initiatives:write"], "initiative", "write"],
      // The wrong target's write scope.
      [["artifacts:write", "projects:write"], "initiative", "write"],
      [["artifacts:write", "initiatives:write"], "project", "write"],
      // An unrelated scope.
      [["issues:read"], "project", "read"],
    ]
    for (const [scopes, target, action] of forbidden) {
      expect(
        () => assertAttachmentScope(api(scopes), target, action),
        `${scopes.join("+")} on ${target} ${action}`,
      ).toThrowError(ForbiddenError)
    }

    const allowed: Array<
      [
        ApiScope[],
        "issue" | "project" | "initiative" | "artifact",
        "read" | "write",
      ]
    > = [
      [["artifacts:write", "issues:write"], "issue", "write"],
      [["artifacts:read", "issues:read"], "issue", "read"],
      [["artifacts:read", "workspace:read"], "project", "read"],
      [["artifacts:write", "projects:write"], "project", "write"],
      [["artifacts:write", "initiatives:write"], "initiative", "write"],
      [["artifacts:read", "workspace:read"], "initiative", "read"],
      // Artifact target: the base and target scope coincide, one covers both.
      [["artifacts:write"], "artifact", "write"],
      [["artifacts:read"], "artifact", "read"],
      // Extra scopes never hurt.
      [["artifacts:write", "issues:write", "inbox:write"], "issue", "write"],
    ]
    for (const [scopes, target, action] of allowed) {
      expect(
        () => assertAttachmentScope(api(scopes), target, action),
        `${scopes.join("+")} on ${target} ${action}`,
      ).not.toThrow()
    }
  })

  test("refusal is a plain ForbiddenError with no target detail", () => {
    try {
      assertAttachmentScope(api(["artifacts:write"]), "issue", "write")
      expect.unreachable("must refuse")
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenError)
      expect((error as ForbiddenError).key).toBe("errors.common.forbidden")
      expect((error as ForbiddenError).code).toBe("FORBIDDEN")
      expect((error as ForbiddenError).message).not.toContain("issue")
    }
  })

  test("an API actor with an unrecognized target type is refused, not passed through", () => {
    for (const scopes of [
      ["artifacts:write", "issues:write"],
      ["artifacts:read", "issues:read"],
      ["workspace:read"],
    ] as ApiScope[][]) {
      expect(
        () => assertAttachmentScope(api(scopes), "milestone" as never, "write"),
        `${scopes.join("+")} on a foreign type`,
      ).toThrowError(ForbiddenError)
    }
    expect(canUploadFor(api(["artifacts:write"]), "milestone" as never)).toBe(
      false,
    )
  })
})

describe("assertAttachmentBaseScope", () => {
  test("refuses an API key without the base scope before any target is known", () => {
    expect(() => assertAttachmentBaseScope(api([]), "read")).toThrowError(
      ForbiddenError,
    )
    expect(() =>
      assertAttachmentBaseScope(api(["issues:read"]), "read"),
    ).toThrowError(ForbiddenError)
    expect(() =>
      assertAttachmentBaseScope(api(["artifacts:read"]), "read"),
    ).not.toThrow()
    expect(() =>
      assertAttachmentBaseScope(api(["artifacts:write"]), "write"),
    ).not.toThrow()
    expect(() =>
      assertAttachmentBaseScope(api(["artifacts:write"]), "read"),
    ).toThrowError(ForbiddenError)
  })

  test("a human actor passes the base check", () => {
    expect(() =>
      assertAttachmentBaseScope(human("member"), "write"),
    ).not.toThrow()
  })
})

describe("canUploadFor", () => {
  test("humans follow the workspace write role, API keys need both write scopes", () => {
    expect(canUploadFor(human("owner"), "issue")).toBe(true)
    expect(canUploadFor(human("member"), "issue")).toBe(true)

    expect(
      canUploadFor(api(["artifacts:write", "issues:write"]), "issue"),
    ).toBe(true)
    expect(canUploadFor(api(["artifacts:write"]), "issue")).toBe(false)
    expect(canUploadFor(api(["issues:write"]), "issue")).toBe(false)
    expect(
      canUploadFor(api(["artifacts:write", "projects:write"]), "project"),
    ).toBe(true)
    expect(
      canUploadFor(api(["artifacts:write", "projects:write"]), "initiative"),
    ).toBe(false)
    expect(
      canUploadFor(api(["artifacts:write", "initiatives:write"]), "initiative"),
    ).toBe(true)
    expect(canUploadFor(api(["artifacts:write"]), "artifact")).toBe(true)
    expect(
      canUploadFor(api(["issues:write", "initiatives:write"]), "artifact"),
    ).toBe(false)
  })
})
