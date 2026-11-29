import { describe, expect, it } from "vitest"
import type { AgentContext } from "@/lib/agent-fields"
import type { Translate } from "@/lib/i18n/dictionary"
import {
  type AssistantChatRequest,
  type AssistantContextChoice,
  type AssistantPanelState,
  assistantContextChipLabel,
  assistantPageContext,
  assistantPanelReducer,
  assistantRetryInput,
  assistantTriggerExpanded,
  INITIAL_ASSISTANT_PANEL_STATE,
  parseAssistantContext,
  shouldOfferPageContext,
} from "./assistant-panel-state"

const ISSUE_ID = "3d88888c-4a48-406a-847a-7f36e5e3939d"
const DOCUMENT_ID = "07d2158d-11f6-485c-a5c0-9776c75b0742"
const PROJECT_ID = "d4ac5a27-2efe-4de6-897e-92d9495c0524"

describe("assistantPageContext", () => {
  it("maps the three detail routes to their context values", () => {
    expect(assistantPageContext(`/issues/${ISSUE_ID}`)).toBe(
      `issue:${ISSUE_ID}`,
    )
    expect(assistantPageContext(`/documents/${DOCUMENT_ID}`)).toBe(
      `artifact:${DOCUMENT_ID}`,
    )
    expect(assistantPageContext(`/projects/${PROJECT_ID}`)).toBe(
      `project:${PROJECT_ID}`,
    )
  })

  it("normalizes an upper-case id to the stored lower-case form", () => {
    expect(assistantPageContext(`/issues/${ISSUE_ID.toUpperCase()}`)).toBe(
      `issue:${ISSUE_ID}`,
    )
  })

  it("returns null for list routes, other routes and malformed ids", () => {
    for (const pathname of [
      "/issues",
      "/issues/",
      "/documents",
      "/projects",
      "/my-issues",
      "/activity",
      "/issues/wrong-segment-count",
      `/issues/${ISSUE_ID}/comments`,
      `/issues/${ISSUE_ID}?view=board`,
      "/issues/3d88888c4a48406a847a7f36e5e3939d",
      "/issues/not-a-uuid",
      `//issues/${ISSUE_ID}`,
      `/ISSUES/${ISSUE_ID}`,
      `/issues/${ISSUE_ID.slice(0, -1)}`,
    ]) {
      expect(assistantPageContext(pathname), pathname).toBeNull()
    }
  })
})

describe("assistantPanelReducer", () => {
  it("opens from the initial state with the page's context", () => {
    const next = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    expect(next).toEqual({
      context: `issue:${ISSUE_ID}`,
      contexts: [{ id: ISSUE_ID, type: "issue" }],
      openedOnce: true,
      open: true,
      runId: null,
      threadsOpen: false,
    })
  })

  it("re-opening with the displayed run's context keeps the conversation", () => {
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    const running = assistantPanelReducer(opened, {
      contexts: [{ id: ISSUE_ID, type: "issue" }],
      runId: "run-1",
      type: "select-run",
    })
    const reopened = assistantPanelReducer(running, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    expect(reopened.runId).toBe("run-1")
    expect(reopened.open).toBe(true)
    expect(reopened.threadsOpen).toBe(false)
  })

  it("re-opening with a different context resets the conversation", () => {
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    const running = assistantPanelReducer(opened, {
      contexts: [{ id: ISSUE_ID, type: "issue" }],
      runId: "run-1",
      type: "select-run",
    })
    const reopened = assistantPanelReducer(running, {
      context: `project:${PROJECT_ID}`,
      type: "open",
    })
    expect(reopened).toMatchObject({
      context: `project:${PROJECT_ID}`,
      open: true,
      contexts: [{ id: PROJECT_ID, type: "project" }],
      runId: null,
    })
  })

  it("keeps the conversation on close", () => {
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    const running = assistantPanelReducer(opened, {
      contexts: [{ id: ISSUE_ID, type: "issue" }],
      runId: "run-1",
      type: "select-run",
    })
    const closed = assistantPanelReducer(running, { type: "close" })
    expect(closed).toMatchObject({
      context: `issue:${ISSUE_ID}`,
      open: false,
      runId: "run-1",
      threadsOpen: false,
    })
  })

  it("is a no-op closing an already-closed panel", () => {
    expect(
      assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
        type: "close",
      }),
    ).toBe(INITIAL_ASSISTANT_PANEL_STATE)
  })

  it("switches context without touching the open state", () => {
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    const switched = assistantPanelReducer(opened, {
      context: `project:${PROJECT_ID}`,
      type: "switch-context",
    })
    expect(switched.open).toBe(true)
    expect(switched.context).toBe(`project:${PROJECT_ID}`)
    const closedSwitched = assistantPanelReducer(
      INITIAL_ASSISTANT_PANEL_STATE,
      {
        context: `issue:${ISSUE_ID}`,
        type: "switch-context",
      },
    )
    expect(closedSwitched.open).toBe(false)
    expect(closedSwitched.context).toBe(`issue:${ISSUE_ID}`)
  })

  it("selecting a run retains its origin, restores all contexts and closes the list", () => {
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: "none",
      type: "open",
    })
    const listing = assistantPanelReducer(opened, { type: "threads-open" })
    expect(listing.threadsOpen).toBe(true)
    const selected = assistantPanelReducer(listing, {
      contexts: [{ id: PROJECT_ID, type: "project" }],
      runId: "run-2",
      type: "select-run",
    })
    expect(selected).toMatchObject({
      context: "none",
      contexts: [{ id: PROJECT_ID, type: "project" }],
      runId: "run-2",
      threadsOpen: false,
    })
  })

  it("threads-open only works while the panel is open; closing resets it", () => {
    expect(
      assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
        type: "threads-open",
      }),
    ).toBe(INITIAL_ASSISTANT_PANEL_STATE)
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: "none",
      type: "open",
    })
    const listing = assistantPanelReducer(opened, { type: "threads-open" })
    expect(assistantPanelReducer(listing, { type: "threads-open" })).toBe(
      listing,
    )
    expect(
      assistantPanelReducer(listing, { type: "threads-close" }),
    ).toStrictEqual(opened)
    expect(assistantPanelReducer(opened, { type: "threads-close" })).toBe(
      opened,
    )
  })

  it("new-conversation clears the displayed run and the list", () => {
    const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: `issue:${ISSUE_ID}`,
      type: "open",
    })
    const running = assistantPanelReducer(opened, {
      contexts: [{ id: ISSUE_ID, type: "issue" }],
      runId: "run-1",
      type: "select-run",
    })
    const fresh = assistantPanelReducer(running, {
      type: "new-conversation",
    })
    expect(fresh).toMatchObject({
      context: `issue:${ISSUE_ID}`,
      openedOnce: true,
      open: true,
      contexts: [{ id: ISSUE_ID, type: "issue" }],
      runId: null,
      threadsOpen: false,
    })
  })
  it("restores empty, single and ordered multiple selections for the same origin, resetting even an overlapping other origin", () => {
    const selections: AgentContext[][] = [
      [],
      [{ id: DOCUMENT_ID, type: "issue" }],
      [
        { id: DOCUMENT_ID, type: "issue" },
        { id: PROJECT_ID, type: "project" },
      ],
    ]
    for (const contexts of selections) {
      const origin = `issue:${ISSUE_ID}`
      const opened = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
        context: origin,
        type: "open",
      })
      const sent = assistantPanelReducer(opened, {
        contexts,
        runId: "sent-run",
        type: "select-run",
      })
      const closed = assistantPanelReducer(sent, { type: "close" })
      const reopened = assistantPanelReducer(closed, {
        context: origin,
        type: "open",
      })
      expect(reopened.contexts).toEqual(contexts)
      expect(reopened.runId).toBe("sent-run")
      expect(assistantTriggerExpanded(reopened, origin)).toBe(true)
      const different = assistantPanelReducer(closed, {
        context: `issue:${DOCUMENT_ID}`,
        type: "open",
      })
      expect(different.contexts).toEqual([{ id: DOCUMENT_ID, type: "issue" }])
      expect(different.runId).toBeNull()
    }
  })
})

describe("shouldOfferPageContext", () => {
  const open = (context = `issue:${ISSUE_ID}`): AssistantPanelState => ({
    context,
    openedOnce: true,
    open: true,
    contexts: [],
    runId: null,
    threadsOpen: false,
  })

  it("offers while visible and the page context differs", () => {
    expect(shouldOfferPageContext(open(), `project:${PROJECT_ID}`)).toBe(true)
  })

  it("does not offer for the same context, a context-less page, or when hidden", () => {
    expect(shouldOfferPageContext(open(), `issue:${ISSUE_ID}`)).toBe(false)
    expect(shouldOfferPageContext(open(), null)).toBe(false)
    expect(
      shouldOfferPageContext(
        { ...open(), open: false },
        `project:${PROJECT_ID}`,
      ),
    ).toBe(false)
  })
})

describe("assistantContextChipLabel", () => {
  const t: Translate = (key) => key
  const choices: AssistantContextChoice[] = [
    {
      id: ISSUE_ID,
      label: "DRA-1 · Corrigir login",
      type: "issue",
      value: `issue:${ISSUE_ID}`,
    },
  ]

  it("shows the type plus the choice label when the choice is loaded", () => {
    expect(assistantContextChipLabel(`issue:${ISSUE_ID}`, choices, t)).toBe(
      "assistant.context.issue · DRA-1 · Corrigir login",
    )
  })

  it("falls back to the bare type before choices load, and to none for missing values", () => {
    expect(assistantContextChipLabel(`issue:${ISSUE_ID}`, [], t)).toBe(
      "assistant.context.issue",
    )
    expect(assistantContextChipLabel("none", choices, t)).toBe(
      "assistant.context.none",
    )
    for (const context of ["issue:", "issue", ":issue", "x:y", ""]) {
      expect(assistantContextChipLabel(context, choices, t), context).toBe(
        "assistant.context.none",
      )
    }
  })
})

describe("parseAssistantContext", () => {
  it("parses the well-formed values", () => {
    expect(parseAssistantContext(`issue:${ISSUE_ID}`)).toEqual({
      id: ISSUE_ID,
      type: "issue",
    })
    expect(parseAssistantContext(`project:${PROJECT_ID}`)).toEqual({
      id: PROJECT_ID,
      type: "project",
    })
    expect(parseAssistantContext(`initiative:${ISSUE_ID}`)).toEqual({
      id: ISSUE_ID,
      type: "initiative",
    })
  })

  it("refuses malformed values and none", () => {
    for (const value of ["", "none", "issue:", "issue", ":issue", "x:y"]) {
      expect(parseAssistantContext(value), value).toBeNull()
    }
  })
})

describe("assistantRetryInput", () => {
  // The retry must target the context the FAILED run carried, not the
  // surface's current context (which may have moved on via the page-context
  // offer or the picker) nor the composer text (which may have been edited).
  const sentContext: AssistantChatRequest["context"] = {
    id: ISSUE_ID,
    type: "issue",
  }
  const sentPrompt = "Resumo da issue A"
  const movedContext: AssistantChatRequest["context"] = {
    id: PROJECT_ID,
    type: "project",
  }

  it("resends the submitted context and prompt, ignoring the moved-on surface", () => {
    const input = assistantRetryInput(
      { context: sentContext, prompt: sentPrompt },
      movedContext,
      "texto editado depois da falha",
    )
    expect(input?.context).toEqual(sentContext)
    expect(input?.prompt).toBe(sentPrompt)
    expect(input?.context.id).toBe(ISSUE_ID)
    expect(input?.prompt).not.toBe("texto editado depois da falha")
  })

  it("returns null before the first send so the retry is hidden", () => {
    expect(assistantRetryInput(null, movedContext, "qualquer texto")).toBeNull()
  })
})

describe("assistantTriggerExpanded", () => {
  const issue = `issue:${ISSUE_ID}`
  const project = `project:${PROJECT_ID}`

  it("is expanded only while the panel is open in the trigger's context", () => {
    const open = assistantPanelReducer(INITIAL_ASSISTANT_PANEL_STATE, {
      context: issue,
      type: "open",
    })
    expect(assistantTriggerExpanded(open, issue)).toBe(true)
    // Open in another context: the trigger re-targets instead of closing.
    expect(assistantTriggerExpanded(open, project)).toBe(false)
    // Closed, the context kept: the trigger opens again.
    const closed = assistantPanelReducer(open, { type: "close" })
    expect(closed.context).toBe(issue)
    expect(assistantTriggerExpanded(closed, issue)).toBe(false)
  })
})
