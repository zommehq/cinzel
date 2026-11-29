CREATE TABLE `project` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `status` text DEFAULT 'planned' NOT NULL,
  `health` text DEFAULT 'none' NOT NULL,
  `leadUserId` text,
  `primaryTeamId` text,
  `targetDate` text,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`leadUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
  FOREIGN KEY (`primaryTeamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `project_workspace_id_idx` ON `project` (`workspaceId`);
--> statement-breakpoint
CREATE INDEX `project_lead_user_id_idx` ON `project` (`leadUserId`);
--> statement-breakpoint
CREATE INDEX `project_primary_team_id_idx` ON `project` (`primaryTeamId`);
--> statement-breakpoint
ALTER TABLE `issue` ADD `projectId` text REFERENCES `project`(`id`) ON UPDATE no action ON DELETE set null;
--> statement-breakpoint
CREATE INDEX `issue_project_id_idx` ON `issue` (`projectId`);
