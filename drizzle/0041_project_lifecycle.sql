ALTER TABLE `project` ADD `archivedAt` integer;
--> statement-breakpoint
ALTER TABLE `project` ADD `deletedAt` integer;
--> statement-breakpoint
ALTER TABLE `project` ADD `deletedByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX `project_workspace_deleted_idx` ON `project` (`workspaceId`, `deletedAt`);
