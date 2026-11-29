import { describe, expect, test } from "vitest"
import {
  defaultNotificationPreferences,
  notificationActivityTypes,
  notificationEventForActivityType,
  notificationEvents,
  notificationPreferenceDefault,
  notificationPreferenceKey,
} from "./notification-fields"

describe("notification preference catalog", () => {
  test("maps each inbox event to the activity type the fan-out delivers", () => {
    expect(notificationActivityTypes).toEqual({
      assigned: ["issue.assigned"],
      commented: ["issue.commented"],
      initiative_update: ["initiative.update_posted"],
      issue_updates: [
        "issue.priority_changed",
        "issue.labels_changed",
        "issue.due_date_changed",
        "issue.estimate_changed",
        "issue.cycle_changed",
        "issue.project_changed",
        "issue.milestone_changed",
        "issue.parent_changed",
        "issue.title_changed",
        "issue.description_changed",
        "issue.relation_added",
        "issue.relation_removed",
        "issue.team_changed",
        "issue.archived",
        "issue.unarchived",
        "issue.deleted",
        "issue.restored",
      ],
      mentioned: ["issue.mentioned"],
      project_update: ["project.update_posted"],
      status_changed: ["issue.status_changed"],
    })
    expect(notificationEvents).toEqual([
      "assigned",
      "commented",
      "status_changed",
      "project_update",
      "initiative_update",
      "mentioned",
      "issue_updates",
    ])
    for (const event of notificationEvents) {
      for (const activityType of notificationActivityTypes[event]) {
        expect(notificationEventForActivityType(activityType)).toBe(event)
      }
      expect(notificationPreferenceKey(event)).toBe(`notification.${event}`)
    }
    expect(notificationEventForActivityType("issue.due_date_changed")).toBe(
      "issue_updates",
    )
    expect(notificationEventForActivityType("issue.created")).toBeNull()
    expect(defaultNotificationPreferences()).toEqual({
      assigned: true,
      commented: true,
      initiative_update: true,
      issue_updates: true,
      mentioned: true,
      project_update: true,
      status_changed: true,
    })
    expect(notificationPreferenceDefault).toBe("on")
  })
})
