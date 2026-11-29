ALTER TABLE `issue` ADD COLUMN `archivedAt` integer;
--> statement-breakpoint
ALTER TABLE `issue` ADD COLUMN `deletedAt` integer;
--> statement-breakpoint
ALTER TABLE `issue` ADD COLUMN `deletedByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `issue_workspace_deleted_archived_idx` ON `issue` (`workspaceId`, `deletedAt`, `archivedAt`);
--> statement-breakpoint
ALTER TABLE `comment` ADD COLUMN `updatedAt` integer;
--> statement-breakpoint
ALTER TABLE `comment` ADD COLUMN `deletedAt` integer;
