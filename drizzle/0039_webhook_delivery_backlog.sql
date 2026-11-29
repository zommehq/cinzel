ALTER TABLE `webhook` ADD COLUMN `disabledReason` text;
--> statement-breakpoint
CREATE INDEX `webhook_delivery_pending_head_idx` ON `webhook_delivery` (`webhookId`, `nextAttemptAt`, `id`) WHERE status = 'pending';
--> statement-breakpoint
CREATE INDEX `webhook_delivery_pending_lease_idx` ON `webhook_delivery` (`webhookId`, `leaseUntil`) WHERE status = 'pending';
