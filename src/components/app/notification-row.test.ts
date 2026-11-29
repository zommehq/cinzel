import { describe, expect, test } from "vitest"
import { createTranslate } from "@/lib/i18n/dictionary"
import { activityKey } from "@/lib/issue-fields"
import { notificationActivityTypes } from "@/lib/notification-fields"
import { type NotificationItem, notificationSummary } from "./notification-row"

function item(type: string, payload = "{}"): NotificationItem {
  return {
    actor: { id: "u-ana", name: "Ana" },
    createdAt: new Date("2026-10-20T12:00:00Z"),
    event: {
      createdAt: new Date("2026-10-20T12:00:00Z"),
      id: "e1",
      payload,
      type,
    },
    id: "n1",
    issue: { id: "i1", key: "PLA-1", title: "Card" },
    project: null,
    readAt: null,
  } as NotificationItem
}

describe("notificationSummary", () => {
  const pt = createTranslate(() => "pt-BR")
  const en = createTranslate(() => "en")

  test("no issue_updates type falls back to the neutral activity label", () => {
    for (const type of notificationActivityTypes.issue_updates) {
      for (const t of [pt, en]) {
        const summary = notificationSummary(item(type), t, "u-bruno")
        expect(summary, type).not.toBe(t(activityKey(type)))
        expect(summary, type).not.toBe(t("activity.unknown"))
      }
    }
  })

  test("names the issue key in the sentences of the new types", () => {
    const cases: Array<[string, string, string]> = [
      ["issue.archived", "arquivou PLA-1", "archived PLA-1"],
      ["issue.unarchived", "desarquivou PLA-1", "unarchived PLA-1"],
      [
        "issue.restored",
        "restaurou PLA-1 da lixeira",
        "restored PLA-1 from the trash",
      ],
      [
        "issue.estimate_changed",
        "alterou a estimativa de PLA-1",
        "changed the estimate of PLA-1",
      ],
      [
        "issue.milestone_changed",
        "alterou o milestone de PLA-1",
        "changed the milestone of PLA-1",
      ],
      [
        "issue.description_changed",
        "alterou a descrição de PLA-1",
        "changed the description of PLA-1",
      ],
      [
        "issue.relation_removed",
        "removeu uma relação de PLA-1",
        "removed a relation from PLA-1",
      ],
    ]
    for (const [type, ptText, enText] of cases) {
      expect(notificationSummary(item(type), pt, "u-bruno")).toBe(ptText)
      expect(notificationSummary(item(type), en, "u-bruno")).toBe(enText)
    }
  })

  test("a trash names the key while the issue is visible, and none once hidden", () => {
    expect(notificationSummary(item("issue.deleted"), pt, "u-bruno")).toBe(
      "moveu PLA-1 para a lixeira",
    )
    expect(notificationSummary(item("issue.deleted"), en, "u-bruno")).toBe(
      "moved PLA-1 to the trash",
    )
    const trashed = { ...item("issue.deleted"), issue: null }
    expect(notificationSummary(trashed, pt, "u-bruno")).toBe(
      "moveu uma issue para a lixeira",
    )
    expect(notificationSummary(trashed, en, "u-bruno")).toBe(
      "moved an issue to the trash",
    )
  })
})
