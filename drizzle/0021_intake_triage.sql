ALTER TABLE `intake` ADD COLUMN `declineReason` text;
--> statement-breakpoint
ALTER TABLE `intake` ADD COLUMN `duplicateOfIntakeId` text REFERENCES `intake`(`id`) ON DELETE NO ACTION;
--> statement-breakpoint
ALTER TABLE `intake` ADD COLUMN `snoozedUntil` integer;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `intake_clarification` (
  `createdAt` integer NOT NULL,
  `createdByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `id` text PRIMARY KEY NOT NULL,
  `intakeId` text NOT NULL REFERENCES `intake`(`id`) ON DELETE CASCADE,
  `question` text NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `intake_clarification_history_idx` ON `intake_clarification` (`workspaceId`, `intakeId`, `createdAt`, `id`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `intake_clarification_response` (
  `clarificationId` text NOT NULL REFERENCES `intake_clarification`(`id`) ON DELETE CASCADE,
  `createdAt` integer NOT NULL,
  `createdByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `id` text PRIMARY KEY NOT NULL,
  `response` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `intake_clarification_response_question_unique` ON `intake_clarification_response` (`clarificationId`);
