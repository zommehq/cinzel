-- Workspace webhooks (DJA-383). A `webhook` is an admin-registered HTTPS
-- endpoint of one workspace, optionally narrowed to one project and to a
-- subset of the five public issue events (`eventTypes`, a comma list; NULL
-- means all five). The signing secret is stored encrypted only
-- (`secretCiphertext`, AES-GCM under a key derived from the auth secret);
-- the plaintext is returned once, by the create call. A project-scoped
-- webhook dies with its project (ON DELETE CASCADE) instead of silently
-- widening to the whole workspace.
CREATE TABLE IF NOT EXISTS `webhook` (
	`id` text PRIMARY KEY NOT NULL,
	`workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	`url` text NOT NULL,
	`secretCiphertext` text NOT NULL,
	`projectId` text REFERENCES `project`(`id`) ON DELETE CASCADE,
	`eventTypes` text,
	`disabledAt` integer,
	`createdByUserId` text NOT NULL REFERENCES `user`(`id`),
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	CHECK (length(`url`) BETWEEN 1 AND 2048),
	CHECK (`eventTypes` IS NULL OR length(`eventTypes`) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhook_workspace_idx` ON `webhook` (`workspaceId`);
--> statement-breakpoint
-- One row per (webhook, activity event): the outbox the delivery worker
-- drains. It is written by the same batch as the event, so a committed
-- change always has its deliveries queued, and the unique pair keeps a
-- replayed fan-out from queueing twice. `id` is the stable delivery id the
-- receiver sees on every retry. `lastError` is a short constant code, never
-- a response body, URL or secret.
CREATE TABLE IF NOT EXISTS `webhook_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`webhookId` text NOT NULL REFERENCES `webhook`(`id`) ON DELETE CASCADE,
	`workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	`eventId` text NOT NULL REFERENCES `activity_event`(`id`) ON DELETE CASCADE,
	`eventType` text NOT NULL,
	`status` text NOT NULL DEFAULT 'pending',
	`attempts` integer NOT NULL DEFAULT 0,
	`nextAttemptAt` integer NOT NULL,
	`leaseUntil` integer,
	`lastAttemptAt` integer,
	`lastStatusCode` integer,
	`lastError` text,
	`createdAt` integer NOT NULL,
	`deliveredAt` integer,
	CHECK (`status` IN ('pending', 'succeeded', 'failed')),
	CHECK (`eventType` IN ('issue.assigned', 'issue.unassigned', 'issue.labels_changed', 'issue.status_changed', 'issue.commented')),
	CHECK (`attempts` >= 0),
	CHECK (`lastError` IS NULL OR length(`lastError`) BETWEEN 1 AND 64)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `webhook_delivery_webhook_event_uq` ON `webhook_delivery` (`webhookId`, `eventId`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhook_delivery_webhook_created_idx` ON `webhook_delivery` (`webhookId`, `createdAt`);
--> statement-breakpoint
-- The worker's seek: pending rows whose next attempt is due. Created last:
-- it is the end-of-journal sentinel `db:migrate:libsql --baseline` checks.
CREATE INDEX IF NOT EXISTS `webhook_delivery_due_idx` ON `webhook_delivery` (`status`, `nextAttemptAt`);
