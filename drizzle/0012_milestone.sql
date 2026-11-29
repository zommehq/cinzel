-- Milestone is a phase of one project (BR-PAR-013), never shared across
-- projects. completedAt is the only stored completion fact (BR-PAR-016).
-- "Current" is not stored: it is the first row by position still open.
-- issue.milestoneId is set null when its milestone goes away. Deleting the
-- project cascades to its milestones and that clears the issue link too.
-- Commands also clear the link when the issue changes project (BR-PAR-015).
-- SQLite has no ADD COLUMN IF NOT EXISTS. The test runner tolerates
-- duplicate column name on ALTER TABLE ADD, and every other statement below
-- is re-runnable on its own. No semicolons in comments.
CREATE UNIQUE INDEX IF NOT EXISTS `project_id_workspace_unique` ON `project` (`id`, `workspaceId`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `milestone` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `projectId` text NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `targetDate` text,
  `position` integer NOT NULL,
  `completedAt` integer,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  CONSTRAINT `milestone_project_workspace_fk` FOREIGN KEY (`projectId`, `workspaceId`) REFERENCES `project`(`id`, `workspaceId`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `milestone_workspace_id_idx` ON `milestone` (`workspaceId`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `milestone_project_position_unique` ON `milestone` (`projectId`, `position`);
--> statement-breakpoint
ALTER TABLE `issue` ADD `milestoneId` text REFERENCES `milestone`(`id`) ON UPDATE no action ON DELETE set null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `issue_milestone_id_idx` ON `issue` (`milestoneId`);
