-- Initiative: a workspace strategic objective that groups projects by hand.
-- Status is planned, active or completed. Priority and canceled are absent:
-- the decision matrix and the Linear initiative docs do not adopt them.
-- health and lastUpdateAt copy the latest initiative_update, same as project.
CREATE TABLE `initiative` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `status` text DEFAULT 'planned' NOT NULL,
  `ownerUserId` text,
  `targetDate` text,
  `health` text DEFAULT 'none' NOT NULL,
  `lastUpdateAt` integer,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`ownerUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `initiative_workspace_id_idx` ON `initiative` (`workspaceId`);
--> statement-breakpoint
CREATE INDEX `initiative_owner_user_id_idx` ON `initiative` (`ownerUserId`);
--> statement-breakpoint
-- One project belongs to at most one initiative (unique projectId). The
-- composite primary key is the pair the brief names.
CREATE TABLE `initiative_project` (
  `initiativeId` text NOT NULL,
  `projectId` text NOT NULL,
  PRIMARY KEY (`initiativeId`, `projectId`),
  FOREIGN KEY (`initiativeId`) REFERENCES `initiative`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`projectId`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `initiative_project_project_id_unique` ON `initiative_project` (`projectId`);
--> statement-breakpoint
CREATE TABLE `initiative_update` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `initiativeId` text NOT NULL,
  `authorUserId` text,
  `health` text NOT NULL,
  `body` text NOT NULL,
  `createdAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`initiativeId`) REFERENCES `initiative`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`authorUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `initiative_update_initiative_created_idx` ON `initiative_update` (`initiativeId`,`createdAt`);
--> statement-breakpoint
CREATE INDEX `initiative_update_workspace_id_idx` ON `initiative_update` (`workspaceId`);
