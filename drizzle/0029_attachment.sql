-- Native binary attachments (operator-authorized 2026-10-06): one resumable
-- metadata row per upload plus immutable chunk rows. `uploading` rows reserve
-- workspace quota (the sum of byteSize over all uploading + ready rows, the
-- command layer's conditional insert enforcing it at write time) until the
-- creator completes the upload (the stored chunks hash to the declared
-- SHA256) or cancels it. Ready rows keep their quota in this slice: no
-- permanent-delete or garbage-collection path exists yet. `filename` is a
-- display name, never a path or a URL; `mediaType` is a bare type/subtype
-- that enables nothing (future downloads are attachment/nosniff/private).
CREATE TABLE IF NOT EXISTS `attachment` (
	`id` text PRIMARY KEY NOT NULL,
	`workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	`createdByUserId` text NOT NULL REFERENCES `user`(`id`),
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	`targetType` text NOT NULL,
	`targetId` text NOT NULL,
	`filename` text NOT NULL,
	`mediaType` text NOT NULL,
	`byteSize` integer NOT NULL,
	`sha256` text NOT NULL,
	`status` text NOT NULL DEFAULT 'uploading',
	`idempotencyKey` text,
	CHECK (`byteSize` BETWEEN 1 AND 67108864),
	CHECK (length(`filename`) BETWEEN 1 AND 255),
	CHECK (length(`mediaType`) BETWEEN 1 AND 127),
	CHECK (length(`sha256`) = 64 AND NOT `sha256` GLOB '*[^0-9a-f]*'),
	CHECK (`status` IN ('uploading', 'ready')),
	CHECK (`targetType` IN ('issue', 'project', 'artifact', 'initiative')),
	CHECK (`idempotencyKey` IS NULL OR length(`idempotencyKey`) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `attachment_workspace_idempotency_key_uq` ON `attachment` (`workspaceId`, `idempotencyKey`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `attachment_workspace_target_idx` ON `attachment` (`workspaceId`, `targetType`, `targetId`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `attachment_workspace_status_idx` ON `attachment` (`workspaceId`, `status`);
--> statement-breakpoint
-- One immutable block of an attachment. The primary key is the retry
-- contract: a position is written once; re-sending the identical bytes is a
-- no-op, different bytes are a conflict. `index` is the 0-based block
-- position, never a sequence.
CREATE TABLE IF NOT EXISTS `attachment_chunk` (
	`attachmentId` text NOT NULL REFERENCES `attachment`(`id`) ON DELETE CASCADE,
	`index` integer NOT NULL,
	`data` blob NOT NULL,
	`byteSize` integer NOT NULL,
	PRIMARY KEY(`attachmentId`, `index`),
	CHECK (`index` >= 0),
	CHECK (`byteSize` > 0 AND `byteSize` = length(`data`)),
	CHECK (`byteSize` <= 196608)
);
