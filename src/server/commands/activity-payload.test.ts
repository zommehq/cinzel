import { describe, expect, test } from "vitest"
import {
  activityDraftRunId,
  activityPayloadIdKeys,
  projectActivityPayload,
  projectActivityPayloadForStorage,
} from "./activity-payload"

describe("activity payload projection", () => {
  test("projects the recovered member role and preserves a missing previous role", () => {
    const recovered = {
      previousRole: null,
      role: "owner",
    }

    expect(
      projectActivityPayloadForStorage("member.recovered", recovered),
    ).toEqual(recovered)
    expect(
      projectActivityPayload("member.recovered", JSON.stringify(recovered)),
    ).toEqual(recovered)
    expect(
      projectActivityPayloadForStorage("member.recovered", {
        previousRole: "owner",
        role: "admin",
        secret: "should-not-persist",
      }),
    ).toEqual({ previousRole: "owner" })
    expect(
      projectActivityPayload(
        "member.recovered",
        JSON.stringify({
          previousRole: "not-a-role",
          role: "admin",
        }),
      ),
    ).toEqual({})
  })

  test("projects only the team key of a moved team", () => {
    expect(
      projectActivityPayload(
        "team.workspace_moved",
        JSON.stringify({
          fromWorkspaceId: "a1b2c3d4-0000-4000-8000-000000000001",
          teamId: "a1b2c3d4-0000-4000-8000-000000000002",
          teamKey: "PLA",
          toWorkspaceId: "a1b2c3d4-0000-4000-8000-000000000003",
        }),
      ),
    ).toEqual({ teamKey: "PLA" })
    // Fails closed: a key outside the team-key shape, a non-string key or
    // a missing key never reaches the public projection, and the internal
    // workspace ids stay out of it.
    expect(
      projectActivityPayload(
        "team.workspace_moved",
        JSON.stringify({ teamKey: "toolongkey" }),
      ),
    ).toEqual({})
    expect(
      projectActivityPayload("team.workspace_moved", '{"teamKey":7}'),
    ).toEqual({})
    expect(projectActivityPayload("team.workspace_moved", "{}")).toEqual({})
  })

  test("only projects exact, typed fields for recognized event types", () => {
    // Mutation captured: returning parsed input or matching keys case-insensitively exposes legacy fields.
    const projected = projectActivityPayload(
      "issue.status_changed",
      JSON.stringify({
        From: "secret-case-variant",
        from: "todo",
        nested: { marker: "secret-nested" },
        to: "in_progress",
        url: "https://example.invalid/path?token=secret-query",
      }),
    )

    expect(projected).toEqual({ from: "todo", to: "in_progress" })
    expect(JSON.stringify(projected)).not.toMatch(
      /secret-case-variant|secret-nested|secret-query/,
    )
  })

  test("fails closed on invalid, array, unknown, and draft payloads", () => {
    // Mutation captured: accepting malformed JSON, arrays, unknown event types, or draft details returns unreviewed data.
    expect(projectActivityPayload("issue.status_changed", "not-json")).toEqual(
      {},
    )
    expect(projectActivityPayload("issue.status_changed", '["todo"]')).toEqual(
      {},
    )
    expect(
      projectActivityPayload("future.unknown", '{"value":"secret-unknown"}'),
    ).toEqual({})
    expect(
      projectActivityPayload(
        "agent_draft.applied",
        '{"draftId":"secret-draft","runId":"550e8400-e29b-41d4-a716-446655440000"}',
      ),
    ).toEqual({})
    expect(
      activityDraftRunId(
        "agent_draft.applied",
        '{"draftId":"secret-draft","runId":"550e8400-e29b-41d4-a716-446655440000"}',
      ),
    ).toBe("550e8400-e29b-41d4-a716-446655440000")
    expect(activityDraftRunId("issue.status_changed", "{} ")).toBeNull()
  })

  test("projects the destination from a promoted intake domain event", () => {
    const targetId = "550e8400-e29b-41d4-a716-446655440000"
    const teamId = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"
    // promoteIntake records this exact targetId/targetType payload shape.
    expect(
      projectActivityPayload(
        "intake.promoted",
        JSON.stringify({ targetId, targetType: "issue" }),
      ),
    ).toEqual({ targetId, targetType: "issue" })

    // Mutation captured: routing intake.promoted through the generic intake branch drops its destination.
    expect(
      projectActivityPayload(
        "intake.promoted",
        JSON.stringify({
          from: "open",
          nested: { secret: "nested-secret-marker" },
          status: "promoted",
          targetId,
          targetType: "issue",
          teamId,
          to: "promoted",
          url: "https://example.invalid/?token=url-secret-marker",
        }),
      ),
    ).toEqual({
      from: "open",
      status: "promoted",
      targetId,
      targetType: "issue",
      teamId,
      to: "promoted",
    })

    const hostilePayload = projectActivityPayload(
      "intake.promoted",
      JSON.stringify({
        nested: { secret: "nested-secret-marker" },
        targetId: "https://example.invalid/?token=id-secret-marker",
        targetType: "hostile-target-type",
        teamId: "not-a-uuid",
        url: "https://example.invalid/?token=url-secret-marker",
      }),
    )
    expect(hostilePayload).toEqual({})
    expect(JSON.stringify(hostilePayload)).not.toMatch(
      /secret-marker|example\.invalid|hostile-target-type/,
    )

    expect(
      projectActivityPayload(
        "intake.created",
        JSON.stringify({
          status: "open",
          targetId,
          targetType: "issue",
          teamId,
        }),
      ),
    ).toEqual({ status: "open", teamId })
  })

  test("stores initiative field names only in canonical order", () => {
    // Mutation captured: accepting arbitrary field text or returning request order persists attacker-controlled metadata.
    expect(
      projectActivityPayloadForStorage("initiative.created", {
        name: "hostile-initiative-marker",
      }),
    ).toEqual({})
    expect(
      projectActivityPayloadForStorage("initiative.updated", {
        fields: "ownerUserId,name,status",
        narrative: "hostile-initiative-marker",
      }),
    ).toEqual({ fields: "name,status,ownerUserId" })
    for (const fields of [
      "name,name",
      "Name",
      "name,hostile-initiative-marker",
      "",
    ]) {
      expect(
        projectActivityPayloadForStorage("initiative.updated", { fields }),
      ).toEqual({})
    }
  })

  test("stores project updated fields from the fixed project field list", () => {
    // Mutation captured: accepting unrecognized project field names records arbitrary text.
    expect(
      projectActivityPayloadForStorage("project.updated", {
        fields: "primaryTeamId,name,targetDate",
        value: "hostile-project-marker",
      }),
    ).toEqual({ fields: "name,targetDate,primaryTeamId" })
    expect(
      projectActivityPayloadForStorage("project.updated", {
        fields: "Name,hostile-project-marker",
      }),
    ).toEqual({})
  })

  test("stores only canonical team update field names", () => {
    // Mutation captured: free text or duplicate/case-variant team fields enter the stored payload.
    expect(
      projectActivityPayloadForStorage("team.updated", {
        fields: "description,name",
        name: "hostile-team-marker",
      }),
    ).toEqual({ fields: "name,description" })
    for (const fields of ["name,name", "Name", "name,hostile-team-marker"]) {
      expect(
        projectActivityPayloadForStorage("team.updated", { fields }),
      ).toEqual({})
    }
    expect(
      projectActivityPayloadForStorage("workspace.created", {
        email: "hostile-team-marker@example.invalid",
        name: "hostile-team-marker",
      }),
    ).toEqual({})
    expect(
      projectActivityPayloadForStorage("team.created", {
        name: "hostile-team-marker",
      }),
    ).toEqual({})
  })

  test("stores and projects only milestone IDs and canonical update fields", () => {
    const milestoneId = "550e8400-e29b-41d4-a716-446655440000"
    for (const type of [
      "milestone.created",
      "milestone.completed",
      "milestone.deleted",
    ]) {
      expect(
        projectActivityPayloadForStorage(type, {
          milestoneId,
          name: "hostile-milestone-name",
        }),
      ).toEqual({ milestoneId })
      expect(
        projectActivityPayloadForStorage(type, {
          milestoneId: "hostile-milestone-id",
          description: "hostile-milestone-description",
        }),
      ).toEqual({})
      expect(
        projectActivityPayload(type, JSON.stringify({ milestoneId })),
      ).toEqual({ milestoneId })
      expect(
        projectActivityPayload(
          type,
          JSON.stringify({
            milestoneId: "hostile-milestone-id",
            name: "hostile-milestone-name",
          }),
        ),
      ).toEqual({})
    }

    expect(
      projectActivityPayloadForStorage("milestone.updated", {
        description: "hostile-milestone-description",
        fields: "targetDate,name,description",
        name: "hostile-milestone-name",
      }),
    ).toEqual({ fields: "name,description,targetDate" })
    expect(
      projectActivityPayload(
        "milestone.updated",
        JSON.stringify({
          fields: "targetDate,name,description",
          name: "hostile-milestone-name",
        }),
      ),
    ).toEqual({ fields: "name,description,targetDate" })
    for (const fields of [
      "name,name",
      "Name",
      "name,hostile-milestone-field",
      "",
    ]) {
      expect(
        projectActivityPayloadForStorage("milestone.updated", { fields }),
      ).toEqual({})
      expect(
        projectActivityPayload("milestone.updated", JSON.stringify({ fields })),
      ).toEqual({})
    }
    expect(
      projectActivityPayloadForStorage("milestone.reordered", {
        milestoneIds: `${milestoneId},${milestoneId}`,
      }),
    ).toEqual({})
    expect(
      projectActivityPayload(
        "milestone.reordered",
        '{"milestoneIds":"secret"}',
      ),
    ).toEqual({})
    expect(
      projectActivityPayload("milestone.unknown", '{"milestoneId":"secret"}'),
    ).toEqual({})
  })

  test("stores and projects milestone reopened IDs", () => {
    const milestoneId = "550e8400-e29b-41d4-a716-446655440000"
    expect(
      projectActivityPayloadForStorage("milestone.reopened", {
        milestoneId,
        name: "private milestone name",
      }),
    ).toEqual({ milestoneId })
    expect(
      projectActivityPayloadForStorage("milestone.reopened", {
        milestoneId: "invalid-id",
      }),
    ).toEqual({})
    expect(
      projectActivityPayload(
        "milestone.reopened",
        JSON.stringify({ milestoneId, name: "private milestone name" }),
      ),
    ).toEqual({ milestoneId })
    expect(
      projectActivityPayload(
        "milestone.reopened",
        '{"milestoneId":"invalid-id","name":"private milestone name"}',
      ),
    ).toEqual({})
  })

  test("stores and projects only shared view visibility and canonical field names", () => {
    const viewEvents = [
      ["view.created", { visibility: "team" }, { visibility: "team" }],
      [
        "view.deleted",
        { visibility: "workspace" },
        { visibility: "workspace" },
      ],
    ] as const
    for (const [type, input, expected] of viewEvents) {
      expect(
        projectActivityPayloadForStorage(type, {
          ...input,
          description: "private description marker",
          name: "private name marker",
          query: { search: "private query marker" },
          secret: "unexpected marker",
        }),
      ).toEqual(expected)
      expect(
        projectActivityPayload(
          type,
          JSON.stringify({
            ...input,
            description: "private description marker",
            name: "private name marker",
            query: { search: "private query marker" },
            secret: "unexpected marker",
          }),
        ),
      ).toEqual(expected)
    }

    const updated = {
      description: "private description marker",
      fields: "visibility,query,description,name,teamId",
      name: "private name marker",
      query: { search: "private query marker" },
      secret: "unexpected marker",
      visibility: "workspace",
    }
    const expected = {
      fields: "name,description,query,teamId,visibility",
      visibility: "workspace",
    }
    expect(projectActivityPayloadForStorage("view.updated", updated)).toEqual(
      expected,
    )
    expect(
      projectActivityPayload("view.updated", JSON.stringify(updated)),
    ).toEqual(expected)
    expect(
      JSON.stringify(
        projectActivityPayload("view.updated", JSON.stringify(updated)),
      ),
    ).not.toMatch(/private|unexpected marker/)

    for (const malformed of [
      { fields: ["name"] },
      { fields: { name: true } },
      { fields: "name,hostile-field" },
      { fields: "name,name" },
      { fields: "hostile-field", visibility: "hostile-visibility" },
      { fields: ["name"], visibility: ["team"] },
      { name: "private name marker", query: { secret: true } },
    ]) {
      expect(
        projectActivityPayloadForStorage("view.updated", malformed),
      ).toEqual({})
      expect(
        projectActivityPayload("view.updated", JSON.stringify(malformed)),
      ).toEqual({})
    }
    expect(
      projectActivityPayloadForStorage("view.updated", {
        fields: "name",
        visibility: "hostile-visibility",
      }),
    ).toEqual({ fields: "name" })
    expect(
      projectActivityPayload(
        "view.updated",
        '{"fields":"name","visibility":"hostile-visibility"}',
      ),
    ).toEqual({ fields: "name" })
    expect(
      projectActivityPayloadForStorage("view.created", {
        visibility: "personal",
      }),
    ).toEqual({ visibility: "personal" })
    expect(
      projectActivityPayloadForStorage("view.deleted", {
        visibility: "private",
      }),
    ).toEqual({})
  })

  test("stores only bounded numeric artifact versions", () => {
    // Mutation captured: accepting string or unbounded version values persists caller-controlled data.
    expect(
      projectActivityPayloadForStorage("artifact.updated", {
        changed: "hostile-version-marker",
        version: 42,
      }),
    ).toEqual({ version: 42 })
    expect(
      projectActivityPayloadForStorage("artifact.updated", { version: 0 }),
    ).toEqual({})
    expect(
      projectActivityPayloadForStorage("artifact.updated", {
        version: 1_000_001,
      }),
    ).toEqual({})
  })

  test("stores and projects only shared skill event metadata", () => {
    // Mutation captured: allowing personal scope, free text, or malformed skill metadata leaks private content.
    const events = [
      ["skill.created", { scope: "workspace" }, { scope: "workspace" }],
      ["skill.version_created", { version: 1_000_001 }, { version: 1_000_001 }],
      [
        "skill.status_changed",
        { from: "active", to: "inactive" },
        { from: "active", to: "inactive" },
      ],
      [
        "skill.updated",
        { fields: "description,name" },
        { fields: "name,description" },
      ],
    ] as const
    const privateMarkers =
      /private skill|markdown marker|token-secret|example\.invalid|hostile-value/

    for (const [type, payload, expected] of events) {
      const hostile = {
        ...payload,
        bodyMarkdown: "private skill markdown marker",
        description: "private skill description",
        name: "private skill name",
        token: "token-secret",
        url: "https://example.invalid/?token=token-secret",
        value: "hostile-value",
      }
      const stored = projectActivityPayloadForStorage(type, hostile)
      const projected = projectActivityPayload(type, JSON.stringify(hostile))
      expect(stored).toEqual(expected)
      expect(projected).toEqual(expected)
      expect(JSON.stringify(projected)).not.toMatch(privateMarkers)
    }

    for (const scope of [
      "personal",
      "private",
      "hostile-value",
      { scope: "team" },
    ]) {
      expect(
        projectActivityPayloadForStorage("skill.created", { scope }),
      ).toEqual({})
      expect(
        projectActivityPayload(
          "skill.created",
          JSON.stringify({ scope, name: "private skill name" }),
        ),
      ).toEqual({})
    }
    for (const version of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        projectActivityPayloadForStorage("skill.version_created", { version }),
      ).toEqual({})
      expect(
        projectActivityPayload(
          "skill.version_created",
          JSON.stringify({ version, bodyMarkdown: "private skill markdown" }),
        ),
      ).toEqual({})
    }
    for (const status of [
      "pending",
      "ACTIVE",
      "hostile-value",
      { value: "active" },
    ]) {
      expect(
        projectActivityPayloadForStorage("skill.status_changed", {
          from: status,
          to: "active",
        }),
      ).toEqual({ to: "active" })
      expect(
        projectActivityPayload(
          "skill.status_changed",
          JSON.stringify({ from: "active", to: status }),
        ),
      ).toEqual({ from: "active" })
    }
    for (const fields of [
      "name,name",
      "Name",
      "name,hostile-value",
      "description,bodyMarkdown",
      ["name"],
      { name: true },
    ]) {
      expect(
        projectActivityPayloadForStorage("skill.updated", { fields }),
      ).toEqual({})
      expect(
        projectActivityPayload("skill.updated", JSON.stringify({ fields })),
      ).toEqual({})
    }
  })

  test("comment lifecycle events store and project no body", () => {
    // The audit trail must not keep the comment text: both the storage
    // allowlist and the public projection answer {} for comment.updated and
    // comment.deleted, whatever the caller tries to put in the payload.
    for (const type of ["comment.updated", "comment.deleted"]) {
      expect(
        projectActivityPayloadForStorage(type, {
          body: "texto secreto",
          commentId: "550e8400-e29b-41d4-a716-446655440000",
        }),
      ).toEqual({})
      expect(
        projectActivityPayload(type, JSON.stringify({ body: "texto secreto" })),
      ).toEqual({})
    }
  })

  test("issue.commented stores the pinned comment id but no body, publicly", () => {
    // CIN-76: the storage projection pins the generated comment id so the
    // Telegram read re-reads that exact comment. The body never enters the
    // trail, and the public projection keeps answering {} — the id is
    // storage evidence, not feed text, so the public contract is unchanged.
    expect(
      projectActivityPayloadForStorage("issue.commented", {
        body: "texto secreto",
        commentId: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toEqual({ commentId: "550e8400-e29b-41d4-a716-446655440000" })
    for (const commentId of [
      "",
      "nota-uuid",
      "https://evil.example",
      "550e8400-e29b-41d4-c716-446655440000",
      1,
      { v: "550e8400-e29b-41d4-a716-446655440000" },
    ]) {
      expect(
        projectActivityPayloadForStorage("issue.commented", { commentId }),
      ).toEqual({})
    }
    expect(
      projectActivityPayload(
        "issue.commented",
        JSON.stringify({
          body: "texto secreto",
          commentId: "550e8400-e29b-41d4-a716-446655440000",
        }),
      ),
    ).toEqual({})
    expect(activityPayloadIdKeys("issue.commented")).toEqual(["commentId"])
  })
})
