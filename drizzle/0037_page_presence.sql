CREATE TABLE `page_presence` (
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `userId` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `scopeType` text NOT NULL CHECK (`scopeType` IN ('issue','project','board')),
  `scopeId` text NOT NULL,
  `lastSeenAt` integer NOT NULL,
  PRIMARY KEY (`workspaceId`, `scopeType`, `scopeId`, `userId`)
);
--> statement-breakpoint
CREATE INDEX `page_presence_user_idx` ON `page_presence` (`userId`);
--> statement-breakpoint
CREATE INDEX `activity_event_workspace_idx` ON `activity_event` (`workspaceId`);
