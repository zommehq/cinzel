import { describe, expect, test } from "vitest"
import {
  type NotificationItem,
  notificationActorLabel,
} from "@/components/app/notification-row"
import { createTranslate } from "@/lib/i18n/dictionary"
import { activityActorLabel, systemNoticeTypes } from "./activity-actor-label"

const pt = createTranslate(() => "pt-BR")
const en = createTranslate(() => "en")

describe("activityActorLabel", () => {
  test("names Cinzel for the system notice types, with or without an actor", () => {
    for (const type of ["agent_draft.proposed", "project.update_overdue"]) {
      expect(systemNoticeTypes.has(type), type).toBe(true)
      // Even a row that somehow carries a name stays attributed to the
      // routine: the notice is not that person's act.
      for (const t of [pt, en]) {
        expect(activityActorLabel(type, "Ana", t), type).toBe("Cinzel")
        expect(activityActorLabel(type, null, t), type).toBe("Cinzel")
        expect(activityActorLabel(type, undefined, t), type).toBe("Cinzel")
      }
    }
  })

  test("keeps the real actor name on the older event types", () => {
    for (const type of [
      "issue.commented",
      "issue.status_changed",
      "project.update_posted",
    ]) {
      for (const t of [pt, en]) {
        expect(activityActorLabel(type, "Ana", t), type).toBe("Ana")
      }
    }
  })

  test("keeps the someone fallback on older types without an actor", () => {
    for (const type of ["issue.commented", "project.update_posted"]) {
      expect(activityActorLabel(type, null, pt), type).toBe("Alguém")
      expect(activityActorLabel(type, "", pt), type).toBe("Alguém")
      expect(activityActorLabel(type, undefined, pt), type).toBe("Alguém")
      expect(activityActorLabel(type, null, en), type).toBe("Someone")
    }
  })

  test("the notification row starts with the same rule", () => {
    const item = (type: string, name: string | null): NotificationItem =>
      ({
        actor: name ? { id: "u-ana", name } : null,
        event: { id: "e1", type },
      }) as NotificationItem
    for (const [type, name] of [
      ["project.update_overdue", null],
      ["agent_draft.proposed", "Cinzel QA"],
      ["issue.commented", "Ana"],
      ["issue.commented", null],
    ] as const) {
      for (const t of [pt, en]) {
        expect(notificationActorLabel(item(type, name), t), type).toBe(
          activityActorLabel(type, name, t),
        )
      }
    }
  })
})
