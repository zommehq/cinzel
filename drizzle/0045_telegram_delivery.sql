-- CIN-76 Telegram delivery queue: the persistent outbox of private-chat
-- notices. One row per (link, activity event), queued by the same batch as
-- the event (the fan-outs in `commands/notification`) and drained later by
-- the delivery worker. The row is never the message: the recipient is read
-- back through `telegram_connection` on `(connectionId, authVersion)`, so
-- the row is pinned to the authorization that allowed it — re-confirming
-- the link (even to another chat), disconnecting or losing the membership
-- makes it ineligible, and the connection is the cascade anchor. No chat
-- id, token, payload or message text sits here; the ciphertext lives only
-- on the link. `authVersion` is re-issued on every effective confirmation
-- (`commands/telegram-connection`); links 0044 already confirmed get their
-- first version here, one random blob each: the value is opaque and has no
-- meaning outside the comparison.
ALTER TABLE `telegram_connection` ADD `authVersion` text CHECK (`authVersion` is null or length(`authVersion`) between 1 and 64);
--> statement-breakpoint
UPDATE `telegram_connection` SET `authVersion` = lower(hex(randomblob(16))) WHERE `chatIdCipher` is not null and `authVersion` is null;
--> statement-breakpoint
CREATE TABLE `telegram_delivery` (
  `attempts` integer NOT NULL DEFAULT 0,
  `authVersion` text NOT NULL,
  `connectionId` text NOT NULL REFERENCES `telegram_connection`(`id`) ON DELETE CASCADE,
  `createdAt` integer NOT NULL,
  `deliveredAt` integer,
  `eventId` text NOT NULL REFERENCES `activity_event`(`id`) ON DELETE CASCADE,
  `id` text PRIMARY KEY NOT NULL,
  `lastAttemptAt` integer,
  `lastError` text,
  `leaseUntil` integer,
  `nextAttemptAt` integer NOT NULL,
  `status` text NOT NULL DEFAULT 'pending',
  `userId` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  CONSTRAINT `telegram_delivery_limits_check` CHECK (`status` in ('pending', 'succeeded', 'failed') and `attempts` >= 0 and (`lastError` is null or length(`lastError`) between 1 and 64) and length(`authVersion`) between 1 and 64)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_delivery_connection_event_uq` ON `telegram_delivery` (`connectionId`, `eventId`);
--> statement-breakpoint
CREATE INDEX `telegram_delivery_due_idx` ON `telegram_delivery` (`status`, `nextAttemptAt`);
--> statement-breakpoint
CREATE INDEX `telegram_delivery_pending_head_idx` ON `telegram_delivery` (`connectionId`, `nextAttemptAt`, `id`) WHERE `status` = 'pending';
