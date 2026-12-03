-- CIN-76 Telegram private-chat link per human membership. One row per
-- (userId, workspaceId); the membership is the cascade anchor, so removing
-- the member takes the link and its pending code with it and a later invite
-- inherits nothing. The chat id is stored only as an AEAD ciphertext, and
-- the start code only as a digest with its expiry. No existing table changes.
CREATE TABLE `telegram_connection` (
  `chatIdCipher` text,
  `createdAt` integer NOT NULL,
  `id` text PRIMARY KEY NOT NULL,
  `membershipId` text NOT NULL REFERENCES `workspace_membership`(`id`) ON DELETE CASCADE,
  `startCodeDigest` text,
  `startCodeExpiresAt` integer,
  `updatedAt` integer NOT NULL,
  `userId` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_connection_user_workspace_uq` ON `telegram_connection` (`userId`, `workspaceId`);
--> statement-breakpoint
CREATE UNIQUE INDEX `telegram_connection_start_code_digest_uq` ON `telegram_connection` (`startCodeDigest`);
--> statement-breakpoint
CREATE INDEX `telegram_connection_workspace_id_idx` ON `telegram_connection` (`workspaceId`);
