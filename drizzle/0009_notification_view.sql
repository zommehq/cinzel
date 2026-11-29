CREATE TABLE `notification` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `userId` text NOT NULL,
  `activityEventId` text NOT NULL,
  `issueId` text,
  `readAt` integer,
  `createdAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`activityEventId`) REFERENCES `activity_event`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`issueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notification_event_user_unique` ON `notification` (`activityEventId`,`userId`);
--> statement-breakpoint
CREATE INDEX `notification_inbox_idx` ON `notification` (`workspaceId`,`userId`,`readAt`,`createdAt`);
--> statement-breakpoint
CREATE INDEX `notification_issue_id_idx` ON `notification` (`issueId`);
--> statement-breakpoint
CREATE TABLE `view` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `visibility` text NOT NULL,
  `teamId` text,
  `ownerUserId` text,
  `query` text DEFAULT '{}' NOT NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`ownerUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `view_workspace_visibility_idx` ON `view` (`workspaceId`,`visibility`);
--> statement-breakpoint
CREATE INDEX `view_owner_user_id_idx` ON `view` (`ownerUserId`);
--> statement-breakpoint
CREATE INDEX `view_team_id_idx` ON `view` (`teamId`);
--> statement-breakpoint
CREATE TABLE `view_favorite` (
  `userId` text NOT NULL,
  `viewId` text NOT NULL,
  `createdAt` integer NOT NULL,
  PRIMARY KEY(`userId`, `viewId`),
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`viewId`) REFERENCES `view`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `view_favorite_view_id_idx` ON `view_favorite` (`viewId`);
