CREATE TABLE `collab_document` (
  `targetType` text NOT NULL,
  `targetId` text NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `state` blob NOT NULL,
  `generation` text NOT NULL,
  `baseMarkdownHash` text NOT NULL,
  `pending` text DEFAULT '{"contributors":[],"mentions":[]}' NOT NULL,
  `pendingVersion` integer DEFAULT 0 NOT NULL,
  `updatedAt` integer NOT NULL,
  PRIMARY KEY (`targetType`, `targetId`)
);
--> statement-breakpoint
CREATE INDEX `collab_document_workspace_idx` ON `collab_document` (`workspaceId`);
