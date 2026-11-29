CREATE TABLE IF NOT EXISTS `agent_run` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `actorUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `actorCredentialId` text,
  `contextType` text NOT NULL,
  `contextId` text,
  `provider` text NOT NULL,
  `model` text NOT NULL,
  `status` text NOT NULL,
  `reviewStatus` text NOT NULL,
  `prompt` text NOT NULL,
  `resultText` text,
  `errorKey` text,
  `inputTokens` integer,
  `outputTokens` integer,
  `feedback` text,
  `feedbackNote` text,
  `feedbackByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `startedAt` integer NOT NULL,
  `finishedAt` integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_run_workspace_started_idx` ON `agent_run` (`workspaceId`, `startedAt`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_run_workspace_context_idx` ON `agent_run` (`workspaceId`, `contextType`, `contextId`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_run_event` (
  `id` text PRIMARY KEY NOT NULL,
  `runId` text NOT NULL REFERENCES `agent_run`(`id`) ON DELETE CASCADE,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `seq` integer NOT NULL,
  `type` text NOT NULL,
  `name` text,
  `payload` text NOT NULL DEFAULT '{}',
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `agent_run_event_run_seq_idx` ON `agent_run_event` (`runId`, `seq`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_run_event_workspace_idx` ON `agent_run_event` (`workspaceId`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_draft` (
  `id` text PRIMARY KEY NOT NULL,
  `runId` text NOT NULL REFERENCES `agent_run`(`id`) ON DELETE CASCADE,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `kind` text NOT NULL,
  `targetType` text,
  `targetId` text,
  `baseVersion` integer,
  `payload` text NOT NULL DEFAULT '{}',
  `appliedPayload` text,
  `edited` integer NOT NULL DEFAULT 0,
  `status` text NOT NULL,
  `decidedByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `decidedAt` integer,
  `rejectReason` text,
  `appliedRecordType` text,
  `appliedRecordId` text,
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_draft_run_idx` ON `agent_draft` (`runId`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_draft_workspace_status_idx` ON `agent_draft` (`workspaceId`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `skill` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `scope` text NOT NULL,
  `teamId` text REFERENCES `team`(`id`) ON DELETE CASCADE,
  `ownerUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `name` text NOT NULL,
  `description` text NOT NULL,
  `status` text NOT NULL,
  `currentVersion` integer NOT NULL,
  `createdByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `skill_workspace_scope_team_owner_name_idx` ON `skill` (`workspaceId`, `scope`, coalesce(`teamId`, ''), coalesce(`ownerUserId`, ''), lower(`name`));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `skill_version` (
  `id` text PRIMARY KEY NOT NULL,
  `skillId` text NOT NULL REFERENCES `skill`(`id`) ON DELETE CASCADE,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `version` integer NOT NULL,
  `bodyMarkdown` text NOT NULL,
  `changeNote` text,
  `authorUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `skill_version_skill_version_idx` ON `skill_version` (`skillId`, `version`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `skill_version_workspace_idx` ON `skill_version` (`workspaceId`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `agent_run_skill` (
  `runId` text NOT NULL REFERENCES `agent_run`(`id`) ON DELETE CASCADE,
  `skillVersionId` text NOT NULL REFERENCES `skill_version`(`id`) ON DELETE RESTRICT,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `position` integer NOT NULL,
  PRIMARY KEY (`runId`, `skillVersionId`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_run_skill_run_idx` ON `agent_run_skill` (`runId`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_run_skill_workspace_idx` ON `agent_run_skill` (`workspaceId`);
