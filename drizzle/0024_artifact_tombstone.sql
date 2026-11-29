ALTER TABLE `artifact` ADD COLUMN `deletedAt` integer;
--> statement-breakpoint
ALTER TABLE `artifact` ADD COLUMN `deletedByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `artifact_workspace_deleted_updated_idx` ON `artifact` (`workspaceId`, `deletedAt`, `updatedAt`);
