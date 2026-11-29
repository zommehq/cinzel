CREATE TABLE IF NOT EXISTS `artifact` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `kind` text NOT NULL,
  `title` text NOT NULL,
  `status` text NOT NULL DEFAULT 'draft',
  `ownerUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `fieldsJson` text NOT NULL DEFAULT '{}',
  `bodyMarkdown` text NOT NULL DEFAULT '',
  `sourceTemplate` text,
  `templateVersion` text,
  `currentVersion` integer NOT NULL DEFAULT 1,
  `createdByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `artifact_workspace_updated_idx` ON `artifact` (`workspaceId`, `updatedAt`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `artifact_workspace_kind_updated_idx` ON `artifact` (`workspaceId`, `kind`, `updatedAt`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `artifact_version` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `artifactId` text NOT NULL REFERENCES `artifact`(`id`) ON DELETE CASCADE,
  `version` integer NOT NULL,
  `title` text NOT NULL,
  `bodyMarkdown` text NOT NULL,
  `fieldsJson` text NOT NULL,
  `actorUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `actorKind` text NOT NULL DEFAULT 'human',
  `actorCredentialId` text,
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `artifact_version_artifact_version_uq` ON `artifact_version` (`artifactId`, `version`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `artifact_link` (
  `id` text PRIMARY KEY NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  `artifactId` text NOT NULL REFERENCES `artifact`(`id`) ON DELETE CASCADE,
  `targetType` text NOT NULL,
  `targetId` text,
  `url` text,
  `label` text,
  `targetKey` text NOT NULL,
  `createdByUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL,
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `artifact_link_target_uq` ON `artifact_link` (`artifactId`, `targetType`, `targetKey`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `artifact_link_workspace_target_idx` ON `artifact_link` (`workspaceId`, `targetType`, `targetId`);
