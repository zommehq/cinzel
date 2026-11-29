CREATE TABLE `apikey` (
  `id` text PRIMARY KEY NOT NULL,
  `configId` text DEFAULT 'default' NOT NULL,
  `name` text,
  `start` text,
  `prefix` text,
  `key` text NOT NULL,
  `referenceId` text NOT NULL,
  `refillInterval` integer,
  `refillAmount` integer,
  `lastRefillAt` integer,
  `enabled` integer DEFAULT true,
  `rateLimitEnabled` integer DEFAULT true,
  `rateLimitTimeWindow` integer,
  `rateLimitMax` integer,
  `requestCount` integer DEFAULT 0,
  `remaining` integer,
  `lastRequest` integer,
  `expiresAt` integer,
  `createdAt` integer NOT NULL,
  `updatedAt` integer NOT NULL,
  `permissions` text,
  `metadata` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_apikey_key` ON `apikey` (`key`);
--> statement-breakpoint
CREATE INDEX `idx_apikey_reference` ON `apikey` (`referenceId`,`configId`);
--> statement-breakpoint
CREATE INDEX `idx_apikey_expires` ON `apikey` (`expiresAt`);
--> statement-breakpoint
ALTER TABLE `activity_event` ADD `actorKind` text DEFAULT 'human' NOT NULL;
--> statement-breakpoint
ALTER TABLE `activity_event` ADD `actorCredentialId` text;
--> statement-breakpoint
CREATE INDEX `activity_event_actor_credential_id_idx` ON `activity_event` (`actorCredentialId`);
