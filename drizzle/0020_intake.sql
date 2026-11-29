CREATE TABLE IF NOT EXISTS `intake` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `teamId` text NOT NULL,
  `title` text NOT NULL,
  `createdByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `context` text NOT NULL DEFAULT '',
  `expectedOutcome` text NOT NULL DEFAULT '',
  `origin` text NOT NULL,
  `status` text NOT NULL DEFAULT 'open',
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  CONSTRAINT `intake_team_workspace_fk` FOREIGN KEY (`teamId`, `workspaceId`) REFERENCES `team`(`id`, `workspaceId`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `intake_workspace_team_created_idx` ON `intake` (`workspaceId`, `teamId`, `createdAt`, `id`);
