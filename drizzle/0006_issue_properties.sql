CREATE TABLE `label` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `name` text NOT NULL,
  `color` text DEFAULT 'gray' NOT NULL,
  `description` text DEFAULT '' NOT NULL,
  `archivedAt` integer,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `label_workspace_name_unique` ON `label` (`workspaceId`,lower(`name`));
--> statement-breakpoint
CREATE TABLE `issue_label` (
  `issueId` text NOT NULL,
  `labelId` text NOT NULL,
  `createdAt` integer NOT NULL,
  PRIMARY KEY(`issueId`, `labelId`),
  FOREIGN KEY (`issueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`labelId`) REFERENCES `label`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `issue_label_label_id_idx` ON `issue_label` (`labelId`);
--> statement-breakpoint
CREATE TABLE `issue_relation` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `issueId` text NOT NULL,
  `relatedIssueId` text NOT NULL,
  `type` text NOT NULL,
  `createdAt` integer NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`issueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`relatedIssueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issue_relation_unique` ON `issue_relation` (`issueId`,`relatedIssueId`,`type`);
--> statement-breakpoint
CREATE INDEX `issue_relation_related_issue_id_idx` ON `issue_relation` (`relatedIssueId`);
--> statement-breakpoint
ALTER TABLE `issue` ADD `parentId` text REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE set null;
--> statement-breakpoint
ALTER TABLE `issue` ADD `dueDate` text;
--> statement-breakpoint
ALTER TABLE `issue` ADD `estimate` integer;
--> statement-breakpoint
ALTER TABLE `issue` ADD `createdByUserId` text REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null;
--> statement-breakpoint
CREATE INDEX `issue_parent_id_idx` ON `issue` (`parentId`);
