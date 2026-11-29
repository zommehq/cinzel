-- Issue watch (DJA-442, operator-approved 2026-10-20). One row is a
-- member's explicit choice about one issue: `watching` adds them to the
-- issue's audience, `ignoring` takes them out of it even when they are its
-- assignee, creator or a commenter. No row keeps the implicit audience.
-- Personal state like the favorites: no activity event records it. The
-- primary key makes a repeated choice (or a concurrent twin) an update of
-- the same row. Additive only: the rollback version never reads this table.
CREATE TABLE IF NOT EXISTS `issue_subscription` (
	`issueId` text NOT NULL REFERENCES `issue`(`id`) ON DELETE CASCADE,
	`userId` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
	`workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	`state` text NOT NULL,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	PRIMARY KEY (`issueId`, `userId`),
	CHECK (`state` IN ('watching', 'ignoring'))
);
--> statement-breakpoint
-- The `subscribed` filter and "Inscritos" look up one user's choices inside
-- one workspace; the prefix also serves the user cascade.
CREATE INDEX IF NOT EXISTS `issue_subscription_user_workspace_state_idx` ON `issue_subscription` (`userId`, `workspaceId`, `state`);
