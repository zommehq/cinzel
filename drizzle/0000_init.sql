CREATE TABLE `user` (
  `id` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `email` text NOT NULL,
  `emailVerified` integer DEFAULT false NOT NULL,
  `image` text,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  `role` text DEFAULT 'user' NOT NULL,
  `banned` integer DEFAULT false NOT NULL,
  `banReason` text,
  `banExpires` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);
--> statement-breakpoint
CREATE TABLE `session` (
  `id` text PRIMARY KEY NOT NULL,
  `expiresAt` integer NOT NULL,
  `token` text NOT NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  `ipAddress` text,
  `userAgent` text,
  `userId` text NOT NULL,
  `impersonatedBy` text,
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);
--> statement-breakpoint
CREATE TABLE `account` (
  `id` text PRIMARY KEY NOT NULL,
  `accountId` text NOT NULL,
  `providerId` text NOT NULL,
  `userId` text NOT NULL,
  `accessToken` text,
  `refreshToken` text,
  `idToken` text,
  `accessTokenExpiresAt` integer,
  `refreshTokenExpiresAt` integer,
  `scope` text,
  `password` text,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `verification` (
  `id` text PRIMARY KEY NOT NULL,
  `identifier` text NOT NULL,
  `value` text NOT NULL,
  `expiresAt` integer NOT NULL,
  `createdAt` integer,
  `updatedAt` integer
);
--> statement-breakpoint
CREATE TABLE `workspace` (
  `id` text PRIMARY KEY NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspace_membership` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `userId` text NOT NULL,
  `email` text NOT NULL,
  `role` text NOT NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_membership_workspace_user_unique` ON `workspace_membership` (`workspaceId`, `userId`);
--> statement-breakpoint
CREATE INDEX `workspace_membership_user_id_idx` ON `workspace_membership` (`userId`);
--> statement-breakpoint
CREATE TABLE `team` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `key` text NOT NULL,
  `name` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `issueSequence` integer DEFAULT 0 NOT NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `team_workspace_key_unique` ON `team` (`workspaceId`, `key`);
--> statement-breakpoint
CREATE TABLE `issue` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `teamId` text NOT NULL,
  `key` text NOT NULL,
  `number` integer NOT NULL,
  `title` text NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `kind` text DEFAULT 'task' NOT NULL,
  `status` text DEFAULT 'todo' NOT NULL,
  `priority` text DEFAULT 'none' NOT NULL,
  `assigneeUserId` text,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`teamId`) REFERENCES `team`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`assigneeUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issue_workspace_key_unique` ON `issue` (`workspaceId`, `key`);
--> statement-breakpoint
CREATE INDEX `issue_workspace_status_idx` ON `issue` (`workspaceId`, `status`);
--> statement-breakpoint
CREATE INDEX `issue_team_id_idx` ON `issue` (`teamId`);
--> statement-breakpoint
CREATE TABLE `comment` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `issueId` text NOT NULL,
  `authorUserId` text NOT NULL,
  `body` text NOT NULL,
  `createdAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`issueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`authorUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `comment_issue_id_idx` ON `comment` (`issueId`);
--> statement-breakpoint
CREATE TABLE `activity_event` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `issueId` text NOT NULL,
  `actorUserId` text,
  `type` text NOT NULL,
  `payload` text DEFAULT '{}' NOT NULL,
  `createdAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`issueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`actorUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `activity_event_issue_id_idx` ON `activity_event` (`issueId`);
