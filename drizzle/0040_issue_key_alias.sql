CREATE TABLE `issue_key_alias` (
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `key` text NOT NULL,
  `issueId` text NOT NULL REFERENCES `issue`(`id`) ON DELETE CASCADE,
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issue_key_alias_workspace_key_unique` ON `issue_key_alias` (`workspaceId`, `key`);
--> statement-breakpoint
CREATE INDEX `issue_key_alias_issue_idx` ON `issue_key_alias` (`issueId`);
