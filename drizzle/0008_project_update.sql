ALTER TABLE `project` ADD `lastUpdateAt` integer;
--> statement-breakpoint
CREATE TABLE `project_update` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `projectId` text NOT NULL,
  `authorUserId` text,
  `health` text NOT NULL,
  `body` text NOT NULL,
  `createdAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`projectId`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`authorUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `project_update_project_created_idx` ON `project_update` (`projectId`,`createdAt`);
--> statement-breakpoint
CREATE INDEX `project_update_workspace_id_idx` ON `project_update` (`workspaceId`);
--> statement-breakpoint
UPDATE `project` SET `health` = 'none' WHERE `lastUpdateAt` IS NULL;
