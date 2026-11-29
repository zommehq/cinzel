import { describe, expect, test } from "vitest"
import { dictionaryFor } from "./i18n/dictionary"
import {
  activityKey,
  isIssueDueDate,
  isIssueEstimate,
  isIssueStatus,
  isLabelColor,
  isRelationType,
  issueKinds,
  issuePriorities,
  issueStatuses,
  kindKey,
  labelColorKey,
  labelColors,
  nextIssueStatus,
  priorityKey,
  relationKey,
  relationTypes,
  statusKey,
} from "./issue-fields"

describe("issue fields", () => {
  test("rejects unknown status strings", () => {
    // Mutation captured: accepting "blocked" as a status would let invalid writes through.
    expect(isIssueStatus("todo")).toBe(true)
    expect(isIssueStatus("blocked")).toBe(false)
  })

  test("cycles status forward from the list and board", () => {
    // Mutation captured: posting the current column status would leave the card stuck.
    expect(nextIssueStatus("todo")).toBe("in_progress")
    expect(nextIssueStatus("in_progress")).toBe("done")
    expect(nextIssueStatus("done")).toBe("todo")
    expect(nextIssueStatus("canceled")).toBe("todo")
  })

  test("every field value maps to a key present in both catalogs", () => {
    // Mutation captured: a value without a catalog entry would render the raw key on screen.
    for (const locale of ["pt-BR", "en"] as const) {
      const dictionary = dictionaryFor(locale)
      for (const status of issueStatuses) {
        expect(dictionary[statusKey(status)]).toBeTruthy()
      }
      for (const priority of issuePriorities) {
        expect(dictionary[priorityKey(priority)]).toBeTruthy()
      }
      for (const kind of issueKinds) {
        expect(dictionary[kindKey(kind)]).toBeTruthy()
      }
      for (const color of labelColors) {
        expect(dictionary[labelColorKey(color)]).toBeTruthy()
      }
      for (const type of relationTypes) {
        expect(dictionary[relationKey(type, "outgoing")]).toBeTruthy()
        expect(dictionary[relationKey(type, "incoming")]).toBeTruthy()
      }
    }
  })

  test("due date and estimate validators bound the domain", () => {
    // Mutation captured: accepting 2026-02-31 would store a date SQLite sorts but nobody can render.
    expect(isIssueDueDate("2026-10-01")).toBe(true)
    expect(isIssueDueDate("2026-02-31")).toBe(false)
    expect(isIssueDueDate("01/10/2026")).toBe(false)
    expect(isIssueEstimate(0)).toBe(true)
    expect(isIssueEstimate(100)).toBe(true)
    expect(isIssueEstimate(101)).toBe(false)
    expect(isIssueEstimate(-1)).toBe(false)
    expect(isIssueEstimate(2.5)).toBe(false)
    expect(isLabelColor("pink")).toBe(true)
    expect(isLabelColor("teal")).toBe(false)
    expect(isRelationType("blocks")).toBe(true)
    expect(isRelationType("depends")).toBe(false)
  })

  test("relation keys read from both ends", () => {
    // Mutation captured: swapping in/out would label the blocker as "blocked by".
    expect(relationKey("blocks", "outgoing")).toBe("issue.blocks")
    expect(relationKey("blocks", "incoming")).toBe("issue.blockedBy")
    expect(relationKey("duplicate", "outgoing")).toBe("issue.duplicateOf")
    expect(relationKey("duplicate", "incoming")).toBe("issue.duplicatedBy")
    expect(relationKey("related", "incoming")).toBe("issue.relatedTo")
  })

  test("activity types map to keys and unknown types degrade", () => {
    // Mutation captured: returning the raw event type would print "issue.status_changed" in the feed.
    expect(activityKey("issue.status_changed")).toBe("activity.statusChanged")
    expect(activityKey("issue.title_changed")).toBe("activity.titleChanged")
    expect(activityKey("agent_draft.applied")).toBe(
      "activity.agentDraftApplied",
    )
    expect(activityKey("agent_draft.rejected")).toBe(
      "activity.agentDraftRejected",
    )
    expect(activityKey("issue.project_changed")).toBe("activity.projectChanged")
    expect(activityKey("issue.description_changed")).toBe(
      "activity.descriptionChanged",
    )
    expect(activityKey("member.recovered")).toBe("activity.memberRecovered")
    expect(dictionaryFor("pt-BR")["activity.memberRecovered"]).toBe(
      "recuperou o papel de proprietário",
    )
    expect(dictionaryFor("en")["activity.memberRecovered"]).toBe(
      "recovered the owner role",
    )
    // Mutation captured: without the map entries the attachment feed rows
    // fall back to `activity.unknown` instead of the translated name.
    expect(activityKey("attachment.completed")).toBe(
      "activity.attachmentCompleted",
    )
    expect(activityKey("attachment.cancelled")).toBe(
      "activity.attachmentCancelled",
    )
    expect(dictionaryFor("pt-BR")["activity.attachmentCompleted"]).toBe(
      "anexou um arquivo",
    )
    expect(dictionaryFor("en")["activity.attachmentCompleted"]).toBe(
      "attached a file",
    )
    for (const type of [
      "issue.labels_changed",
      "issue.due_date_changed",
      "issue.estimate_changed",
      "issue.parent_changed",
      "issue.relation_added",
      "issue.relation_removed",
      "project.priority_changed",
      "project.start_date_changed",
      "initiative.priority_changed",
      "intake.created",
      "intake.clarification_requested",
      "intake.clarification_answered",
      "intake.snoozed",
      "intake.resumed",
      "intake.declined",
      "intake.duplicate",
      "intake.promoted",
    ]) {
      expect(activityKey(type)).not.toBe("activity.unknown")
      expect(dictionaryFor("en")[activityKey(type)]).toBeTruthy()
    }
    expect(dictionaryFor("pt-BR")["activity.intakePromoted"]).toBe(
      "promoveu o intake",
    )
    expect(dictionaryFor("en")["activity.intakePromoted"]).toBe(
      "promoted the intake",
    )
    expect(activityKey("intake.exploded")).toBe("activity.unknown")
    expect(activityKey("issue.exploded")).toBe("activity.unknown")
    const dictionary = dictionaryFor("pt-BR")
    expect(dictionary[activityKey("issue.exploded")]).toBeTruthy()
  })

  test("milestone activity types map to the exact localized labels", () => {
    // Mutation captured: dropping or swapping a milestone event mapping or catalog label breaks an exact assertion.
    const labels = [
      [
        "milestone.created",
        "activity.milestoneCreated",
        "criou o milestone",
        "created the milestone",
      ],
      [
        "milestone.updated",
        "activity.milestoneUpdated",
        "alterou os dados do milestone",
        "updated the milestone",
      ],
      [
        "milestone.reordered",
        "activity.milestoneReordered",
        "reordenou os milestones",
        "reordered the milestones",
      ],
      [
        "milestone.completed",
        "activity.milestoneCompleted",
        "concluiu o milestone",
        "completed the milestone",
      ],
      [
        "milestone.deleted",
        "activity.milestoneDeleted",
        "excluiu o milestone",
        "deleted the milestone",
      ],
    ] as const
    const portuguese = dictionaryFor("pt-BR")
    const english = dictionaryFor("en")
    for (const [type, key, ptBR, en] of labels) {
      expect(activityKey(type)).toBe(key)
      expect(portuguese[key]).toBe(ptBR)
      expect(english[key]).toBe(en)
    }
  })

  test("shared view activity types map to exact localized labels", () => {
    // Mutation captured: dropping a view mapping or changing a catalog label breaks an exact assertion.
    const labels = [
      [
        "view.created",
        "activity.viewCreated",
        "criou a view compartilhada",
        "created the shared view",
      ],
      [
        "view.updated",
        "activity.viewUpdated",
        "alterou a view compartilhada",
        "updated the shared view",
      ],
      [
        "view.deleted",
        "activity.viewDeleted",
        "excluiu a view compartilhada",
        "deleted the shared view",
      ],
    ] as const
    const portuguese = dictionaryFor("pt-BR")
    const english = dictionaryFor("en")
    for (const [type, key, ptBR, en] of labels) {
      expect(activityKey(type)).toBe(key)
      expect(portuguese[key]).toBe(ptBR)
      expect(english[key]).toBe(en)
    }
    expect(portuguese["activityFeed.target.view"]).toBe("Views")
    expect(english["activityFeed.target.view"]).toBe("Views")
  })

  test("shared skill target uses the generic label in both catalogs", () => {
    const portuguese = dictionaryFor("pt-BR")
    const english = dictionaryFor("en")
    expect(portuguese["activityFeed.target.skill"]).toBe("Skill")
    expect(english["activityFeed.target.skill"]).toBe("Skill")
  })

  test("shared skill activity maps to the approved localized labels", () => {
    // Mutation captured: each shared skill event must keep its approved key and exact copy in both locales.
    const labels = [
      [
        "skill.created",
        "activity.skillCreated",
        "criou a skill compartilhada",
        "created the shared skill",
      ],
      [
        "skill.version_created",
        "activity.skillVersionCreated",
        "criou uma versão da skill compartilhada",
        "created a version of the shared skill",
      ],
      [
        "skill.status_changed",
        "activity.skillStatusChanged",
        "alterou o status da skill compartilhada",
        "changed the shared skill status",
      ],
      [
        "skill.updated",
        "activity.skillUpdated",
        "alterou a skill compartilhada",
        "updated the shared skill",
      ],
    ] as const
    const portuguese = dictionaryFor("pt-BR")
    const english = dictionaryFor("en")
    for (const [type, key, ptBR, en] of labels) {
      expect(activityKey(type)).toBe(key)
      expect(portuguese[key]).toBe(ptBR)
      expect(english[key]).toBe(en)
    }
  })
})
