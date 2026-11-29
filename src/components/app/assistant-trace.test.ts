import type { UIMessage } from "@tanstack/ai-client"
import { describe, expect, test } from "vitest"
import { stepsFromMessages, stepsFromRunEvents } from "./assistant-trace"

const message = (parts: unknown[]): UIMessage =>
  ({ id: "m", parts, role: "assistant" }) as unknown as UIMessage

describe("stepsFromMessages", () => {
  test("joins each tool call with its result", () => {
    const steps = stepsFromMessages(
      [
        message([
          {
            arguments: '{"q":"x"}',
            id: "c1",
            name: "search_issues",
            state: "input-complete",
            type: "tool-call",
          },
          {
            content: '{"items":[]}',
            state: "complete",
            toolCallId: "c1",
            type: "tool-result",
          },
          {
            arguments: '{"id":"p"}',
            id: "c2",
            name: "get_project",
            state: "input-complete",
            type: "tool-call",
          },
        ]),
      ],
      true,
    )
    expect(steps.map((step) => [step.name, step.status])).toEqual([
      ["search_issues", "done"],
      ["get_project", "running"],
    ])
    expect(steps[0]?.result).toBe('{"items":[]}')
  })

  test("a finished run leaves no running step; a failed result is an error", () => {
    const steps = stepsFromMessages(
      [
        message([
          {
            arguments: "{}",
            id: "c1",
            name: "get_issue",
            state: "input-complete",
            type: "tool-call",
          },
          {
            content: "",
            error: "errors.issue.notFound",
            state: "error",
            toolCallId: "c1",
            type: "tool-result",
          },
          {
            arguments: "{}",
            id: "c2",
            name: "list_projects",
            state: "input-complete",
            type: "tool-call",
          },
        ]),
      ],
      false,
    )
    expect(steps.map((step) => step.status)).toEqual(["error", "done"])
    expect(steps[0]?.error).toBe("errors.issue.notFound")
  })
})

describe("stepsFromRunEvents", () => {
  const event = (over: Record<string, unknown>) =>
    ({ createdAt: 0, id: String(Math.random()), ...over }) as never

  test("pairs calls with the next result or error of the same tool", () => {
    const steps = stepsFromRunEvents([
      event({ name: "search_issues", payload: "{}", type: "tool_call" }),
      event({ name: "search_issues", payload: "[]", type: "tool_result" }),
      event({ name: "get_issue", payload: "{}", type: "tool_call" }),
      event({
        name: "get_issue",
        payload: '{"key":"errors.issue.notFound"}',
        type: "error",
      }),
      event({ name: "", payload: '{"text":"oi"}', type: "text" }),
    ])
    expect(steps.map((step) => [step.name, step.status, step.error])).toEqual([
      ["search_issues", "done", null],
      ["get_issue", "error", "errors.issue.notFound"],
    ])
  })
})
