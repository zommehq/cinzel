CREATE TABLE IF NOT EXISTS `intake_promotion` (
  `createdAt` integer NOT NULL,
  `intakeId` text PRIMARY KEY NOT NULL REFERENCES `intake`(`id`) ON DELETE CASCADE,
  `targetId` text NOT NULL,
  `targetType` text NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `intake_promotion_target_unique` ON `intake_promotion` (`targetType`, `targetId`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `intake_promotion_workspace_idx` ON `intake_promotion` (`workspaceId`);
