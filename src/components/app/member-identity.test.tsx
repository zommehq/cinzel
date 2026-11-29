import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, test, vi } from "vitest"
import { I18nProvider } from "@/lib/i18n/context"
import { memberPickerChoice } from "./member-identity"
import { AssigneePicker } from "./pickers/assignee-picker"
import { OptionPicker } from "./pickers/option-picker"
import { ProjectActivityFeed } from "./project-activity-feed"
import { ProjectUpdateCard } from "./project-update-card"

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ invalidate: vi.fn() }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}))
vi.mock("@/server/fns", () => ({ assignIssueFn: vi.fn() }))

/** Read the consumer's actual trigger content, including aria-hidden text. */
function triggerText(markup: string, testId: string) {
  const button = markup.match(
    new RegExp(
      `<button[^>]*data-testid="${testId}"[^>]*>([\\s\\S]*?)</button>`,
    ),
  )
  expect(button, `Missing trigger ${testId}`).not.toBeNull()
  return (button?.[1] ?? "").replace(/<[^>]*>/g, "")
}

function render(member: { id: string; name: string; kind: string }) {
  const choice = memberPickerChoice(member)
  return renderToStaticMarkup(
    <I18nProvider locale="pt-BR">
      <AssigneePicker
        issueId="fixture-issue"
        members={[member]}
        value={member.id}
      />
      <OptionPicker
        aria-label="Líder"
        data-testid="project-lead"
        onSelect={() => undefined}
        options={choice ? [choice] : []}
        placeholder="Sem líder"
        selected={choice}
        value={member.id}
      />
    </I18nProvider>,
  )
}

describe("member picker trigger content", () => {
  test.each(["Dona", "Ana"])(
    "human %s has only its name in both triggers",
    (name) => {
      const markup = render({ id: "human", kind: "human", name })
      expect(triggerText(markup, "picker-assignee")).toBe(name)
      expect(triggerText(markup, "project-lead")).toBe(name)
    },
  )

  test("the agent's robot has no initial text and its badge remains", () => {
    const markup = render({ id: "agent", kind: "agent", name: "Revisor" })
    expect(triggerText(markup, "picker-assignee")).toBe("AgenteRevisor")
    expect(triggerText(markup, "project-lead")).toBe("AgenteRevisor")
    expect(markup.match(/data-slot="agent-badge"/g)).toHaveLength(2)
  })
})

test.each(["human", "agent"])(
  "read surfaces preserve the named image role for %s authors",
  (kind) => {
    const name = kind === "human" ? "Piloto" : "Revisor"
    const markup = renderToStaticMarkup(
      <I18nProvider locale="pt-BR">
        <ProjectActivityFeed
          items={[
            {
              actor: { id: "author", name, userKind: kind },
              createdAt: "2026-10-20T10:00:00Z",
              id: "event",
              issue: null,
              runId: null,
              type: "project.updated",
            },
          ]}
        />
        <ProjectUpdateCard
          update={{
            author: { id: "author", name, kind },
            body: "Update",
            createdAt: "2026-10-20T10:00:00Z",
            health: "on_track",
            id: "update",
          }}
        />
      </I18nProvider>,
    )
    const namedAvatars =
      markup.match(
        new RegExp(`<span[^>]*aria-label="${name}"[^>]*role="img"[^>]*>`, "g"),
      ) ?? []
    expect(namedAvatars).toHaveLength(2)
  },
)
