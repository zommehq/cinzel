/**
 * Public toolsets and their exclusive tool membership (DJA-464). The single
 * source for the names the MCP server accepts: the HTTP layer filters by it
 * and the settings MCP guide renders from it, so the client never duplicates
 * the list. Pure data and pure functions only — safe to import from the
 * client.
 */
interface McpToolset {
  description: string
  name: string
  tools: readonly string[]
}

export const MCP_TOOLSETS: readonly McpToolset[] = [
  {
    description: "Workspace discovery and issue search.",
    name: "core",
    tools: ["get_workspace", "search_issues"],
  },
  {
    description: "Issues, comments, subscriptions and relations.",
    name: "issues",
    tools: [
      "add_comment",
      "add_issue_relation",
      "archive_issue",
      "assign_issue",
      "create_issue",
      "delete_comment",
      "delete_issue",
      "get_comment",
      "get_issue",
      "list_issue_relations",
      "list_issues",
      "move_issues_to_team",
      "remove_issue_relation",
      "restore_issue",
      "set_issue_cycle",
      "set_issue_milestone",
      "set_issue_parent",
      "set_issue_project",
      "unarchive_issue",
      "unwatch_issue",
      "update_comment",
      "update_issue_content",
      "update_issue_due_date",
      "update_issue_estimate",
      "update_issue_priority",
      "update_issue_status",
      "watch_issue",
    ],
  },
  {
    description: "Projects, milestones, updates and progress.",
    name: "projects",
    tools: [
      "archive_project",
      "complete_milestone",
      "create_milestone",
      "create_project",
      "delete_milestone",
      "get_project",
      "list_milestones",
      "list_project_activity",
      "list_project_updates",
      "list_projects",
      "post_project_update",
      "project_progress_series",
      "project_progress_series_batch",
      "reopen_milestone",
      "reorder_milestones",
      "restore_project",
      "trash_project",
      "unarchive_project",
      "update_milestone",
      "update_project",
    ],
  },
  {
    description: "Initiatives and their project links.",
    name: "initiatives",
    tools: [
      "create_initiative",
      "get_initiative",
      "link_initiative_project",
      "list_initiative_updates",
      "list_initiatives",
      "post_initiative_update",
      "unlink_initiative_project",
      "update_initiative",
    ],
  },
  {
    description: "Cycles and their burnup.",
    name: "cycles",
    tools: [
      "complete_cycle",
      "create_cycle",
      "cycle_burnup",
      "delete_cycle",
      "get_cycle",
      "list_cycles",
    ],
  },
  {
    description: "Intake triage and promotion.",
    name: "intakes",
    tools: [
      "create_intake",
      "decline_intake",
      "get_intake",
      "list_intakes",
      "mark_intake_duplicate",
      "promote_intake",
      "request_intake_clarification",
      "respond_intake_clarification",
      "resume_intake",
      "snooze_intake",
    ],
  },
  {
    description: "Documents, versions and links.",
    name: "documents",
    tools: [
      "create_artifact",
      "get_artifact",
      "get_artifact_version",
      "link_artifact",
      "list_artifacts",
      "restore_artifact",
      "trash_artifact",
      "unlink_artifact",
      "update_artifact",
    ],
  },
  {
    description: "Attachment uploads and downloads.",
    name: "attachments",
    tools: [
      "begin_attachment",
      "cancel_attachment_upload",
      "complete_attachment",
      "get_attachment",
      "list_attachments",
      "put_attachment_chunk",
      "read_attachment_chunk",
    ],
  },
  {
    description: "Labels and issue label assignments.",
    name: "labels",
    tools: [
      "archive_label",
      "create_label",
      "list_labels",
      "set_issue_labels",
      "update_label",
    ],
  },
  {
    description: "Saved issue views.",
    name: "views",
    tools: [
      "create_view",
      "delete_view",
      "favorite_view",
      "get_view",
      "list_views",
      "unfavorite_view",
      "update_view",
    ],
  },
  {
    description: "Personal favorites and ordering.",
    name: "favorites",
    tools: [
      "add_favorite",
      "list_favorites",
      "remove_favorite",
      "reorder_favorites",
    ],
  },
  {
    description: "Skills and their versions.",
    name: "skills",
    tools: [
      "create_skill",
      "create_skill_version",
      "get_skill",
      "list_skills",
      "set_skill_status",
      "update_skill_meta",
    ],
  },
  {
    description: "Webhooks and delivery history.",
    name: "webhooks",
    tools: [
      "create_webhook",
      "delete_webhook",
      "disable_webhook",
      "enable_webhook",
      "list_webhook_deliveries",
      "list_webhooks",
    ],
  },
  {
    description: "API keys and their audit history.",
    name: "api-keys",
    tools: [
      "create_api_key",
      "list_api_key_audit",
      "list_api_keys",
      "revoke_api_key",
    ],
  },
  {
    description: "AI status, runs and drafts.",
    name: "ai",
    tools: [
      "apply_agent_draft",
      "get_agent_run",
      "get_ai_status",
      "list_agent_runs",
      "list_pending_agent_runs",
      "reject_agent_draft",
      "reject_agent_run",
      "set_agent_run_feedback",
    ],
  },
  {
    description: "Agent members and their API keys.",
    name: "agents",
    tools: [
      "create_agent",
      "create_agent_api_key",
      "list_agent_api_keys",
      "list_agents",
      "revoke_agent_api_key",
      "update_agent",
    ],
  },
  {
    description: "Inbox, notifications and personal preferences.",
    name: "personal",
    tools: [
      "count_unread_notifications",
      "delete_notifications",
      "get_notification",
      "get_notification_preferences",
      "get_preferences",
      "list_inbox",
      "list_my_activity",
      "list_notifications",
      "mark_all_notifications_read",
      "mark_notifications_read",
      "mark_notifications_unread",
      "set_notification_preference",
      "set_preference",
    ],
  },
  {
    description: "Workspace, team and member management.",
    name: "workspace",
    tools: [
      "create_team",
      "create_workspace",
      "invite_member",
      "list_activity_link_options",
      "list_invites",
      "list_workspace_activity",
      "remove_member",
      "revoke_invite",
      "update_member_role",
      "update_team",
      "update_team_appearance",
      "update_workspace",
    ],
  },
]

export const MCP_TOOLSET_NAMES = MCP_TOOLSETS.map((item) => item.name)

type ToolsetSelection = { error: true } | { toolsets: string[] | undefined }

/** An absent selector preserves the legacy catalog; a present one is strict. */
export function parseToolsets(params: URLSearchParams): ToolsetSelection {
  const values = params.getAll("toolsets")
  if (values.length === 0) return { toolsets: undefined }
  if (values.length !== 1) return { error: true }
  const names = values[0].split(",").map((name) => name.trim())
  if (names.some((name) => !MCP_TOOLSET_NAMES.includes(name))) {
    return { error: true }
  }
  return { toolsets: [...new Set(names)] }
}

/** Core is included by selection, but never bypasses the actor's scopes. */
export function toolIdsForToolsets(
  names: readonly string[],
): ReadonlySet<string> {
  return new Set(
    MCP_TOOLSETS.filter(
      (item) => item.name === "core" || names.includes(item.name),
    ).flatMap((item) => [...item.tools]),
  )
}
