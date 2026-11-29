CREATE TABLE `workspace_invite` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `email` text NOT NULL,
  `role` text NOT NULL,
  `invitedByUserId` text,
  `createdAt` integer NOT NULL,
  `expiresAt` integer NOT NULL,
  `acceptedAt` integer,
  `acceptedByUserId` text,
  `revokedAt` integer,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`invitedByUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
  FOREIGN KEY (`acceptedByUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_invite_pending_unique` ON `workspace_invite` (`workspaceId`,`email`) WHERE `acceptedAt` IS NULL AND `revokedAt` IS NULL;
--> statement-breakpoint
CREATE INDEX `workspace_invite_email_idx` ON `workspace_invite` (`email`);
