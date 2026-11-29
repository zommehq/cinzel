import { describe, expect, test } from "vitest"
import { INTAKE_TITLE_MAX } from "@/lib/intake-fields"
import {
  intakeApplyRequest,
  intakeLinkTeamId,
  intakeTeamAvailability,
  parseDraftPayload,
  sessionTeamId,
} from "./draft-review-intake"

const platform = { id: "team-platform" }
const design = { id: "team-design" }
const sessionTeams = [platform, design]

const intakeFields = {
  context: "Contexto",
  expectedOutcome: "Resultado",
  teamId: platform.id,
  title: "  Pedido  ",
}

describe("intake draft review", () => {
  test("reads the four intake fields from the proposed payload", () => {
    expect(
      parseDraftPayload(
        JSON.stringify({
          context: "Contexto",
          expectedOutcome: "Resultado",
          teamId: platform.id,
          title: "Pedido",
          ignored: true,
        }),
      ),
    ).toEqual({
      bodyMarkdown: undefined,
      context: "Contexto",
      description: undefined,
      expectedOutcome: "Resultado",
      teamId: platform.id,
      title: "Pedido",
    })
  })

  test("treats a team outside the session workspace as missing", () => {
    expect(sessionTeamId("other-workspace", sessionTeams)).toBeUndefined()
    expect(intakeTeamAvailability("other-workspace", sessionTeams)).toBe(
      "missing",
    )
    expect(intakeTeamAvailability(undefined, sessionTeams)).toBe("unspecified")
    expect(intakeTeamAvailability(platform.id, sessionTeams)).toBe("available")
  })

  test("apply without edits sends the proposed payload only", () => {
    expect(
      intakeApplyRequest("draft-1", false, intakeFields, sessionTeams),
    ).toEqual({ draftId: "draft-1" })
  })

  test("edit and apply sends exactly the four intake fields for a session team", () => {
    const request = intakeApplyRequest(
      "draft-1",
      true,
      intakeFields,
      sessionTeams,
    )
    expect(request?.edits && Object.keys(request.edits)).toEqual([
      "teamId",
      "title",
      "context",
      "expectedOutcome",
    ])
    expect(request).toEqual({
      draftId: "draft-1",
      edits: {
        teamId: platform.id,
        title: "Pedido",
        context: "Contexto",
        expectedOutcome: "Resultado",
      },
    })
  })

  test("refuses an edit until the selected team belongs to the session", () => {
    expect(
      intakeApplyRequest(
        "draft-1",
        true,
        { ...intakeFields, teamId: "other-workspace" },
        sessionTeams,
      ),
    ).toBeUndefined()
    expect(
      intakeApplyRequest(
        "draft-1",
        true,
        { ...intakeFields, title: "   " },
        sessionTeams,
      ),
    ).toBeUndefined()
    expect(
      intakeApplyRequest(
        "draft-1",
        true,
        { ...intakeFields, title: "x".repeat(INTAKE_TITLE_MAX + 1) },
        sessionTeams,
      ),
    ).toBeUndefined()
  })

  test("links with the applied team only when it is a session team", () => {
    expect(
      intakeLinkTeamId({
        appliedPayload: JSON.stringify({
          teamId: platform.id,
          title: "Pedido",
        }),
        teams: sessionTeams,
      }),
    ).toBe(platform.id)
    expect(
      intakeLinkTeamId({
        appliedPayload: JSON.stringify({ teamId: "other-workspace" }),
        teams: sessionTeams,
      }),
    ).toBeUndefined()
    expect(
      intakeLinkTeamId({
        appliedPayload: null,
        teams: sessionTeams,
      }),
    ).toBeUndefined()
  })
})
