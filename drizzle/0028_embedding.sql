-- Semantic index over issues and artifacts: one row per (workspace, target,
-- model). `vector` is the model output as Float32 little-endian bytes.
-- similarity is computed in TypeScript (portable across D1, libSQL and the
-- better-sqlite3 unit fixtures — no libSQL vector functions).
CREATE TABLE IF NOT EXISTS `embedding` (
	`id` text PRIMARY KEY NOT NULL,
	`workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	`targetType` text NOT NULL,
	`targetId` text NOT NULL,
	`model` text NOT NULL,
	`dimensions` integer NOT NULL,
	`contentHash` text NOT NULL,
	`vector` blob NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `embedding_workspace_target_model_uq` ON `embedding` (`workspaceId`, `targetType`, `targetId`, `model`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `embedding_workspace_target_idx` ON `embedding` (`workspaceId`, `targetType`);
