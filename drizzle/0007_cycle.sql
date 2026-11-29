ALTER TABLE `team` ADD `cycleSequence` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `team_id_workspace_unique` ON `team` (`id`,`workspaceId`);
--> statement-breakpoint
CREATE TABLE `cycle` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `teamId` text NOT NULL,
  `number` integer NOT NULL,
  `name` text,
  `startDate` text NOT NULL,
  `endDate` text NOT NULL,
  `completedAt` integer,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  CONSTRAINT `cycle_team_workspace_fk` FOREIGN KEY (`teamId`,`workspaceId`) REFERENCES `team`(`id`,`workspaceId`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cycle_team_number_unique` ON `cycle` (`teamId`,`number`);
--> statement-breakpoint
CREATE INDEX `cycle_workspace_id_idx` ON `cycle` (`workspaceId`);
--> statement-breakpoint
CREATE INDEX `cycle_team_dates_idx` ON `cycle` (`teamId`,`startDate`,`endDate`);
--> statement-breakpoint
ALTER TABLE `issue` ADD `cycleId` text REFERENCES `cycle`(`id`) ON UPDATE no action ON DELETE set null;
--> statement-breakpoint
CREATE INDEX `issue_cycle_id_idx` ON `issue` (`cycleId`);
