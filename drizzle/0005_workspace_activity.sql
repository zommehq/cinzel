CREATE TABLE `__new_activity_event` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL,
  `issueId` text,
  `actorUserId` text,
  `type` text NOT NULL,
  `payload` text DEFAULT '{}' NOT NULL,
  `createdAt` integer NOT NULL,
  `actorKind` text DEFAULT 'human' NOT NULL,
  `actorCredentialId` text,
  `targetType` text NOT NULL,
  `targetId` text NOT NULL,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`issueId`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`actorUserId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_activity_event` (`id`, `workspaceId`, `issueId`, `actorUserId`, `type`, `payload`, `createdAt`, `actorKind`, `actorCredentialId`, `targetType`, `targetId`)
SELECT `id`, `workspaceId`, `issueId`, `actorUserId`, `type`, `payload`, `createdAt`, `actorKind`, `actorCredentialId`, 'issue', `issueId`
FROM `activity_event`;
--> statement-breakpoint
DROP TABLE `activity_event`;
--> statement-breakpoint
ALTER TABLE `__new_activity_event` RENAME TO `activity_event`;
--> statement-breakpoint
CREATE INDEX `activity_event_issue_id_idx` ON `activity_event` (`issueId`);
--> statement-breakpoint
CREATE INDEX `activity_event_actor_credential_id_idx` ON `activity_event` (`actorCredentialId`);
--> statement-breakpoint
CREATE INDEX `activity_event_target_idx` ON `activity_event` (`targetType`,`targetId`);
