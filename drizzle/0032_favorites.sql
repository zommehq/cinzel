-- Footer favorites (the ClickUp-style bar). A `favorite` is one page
-- (`targetId` is a key of the app sections) or one record (a view, project,
-- document or issue id) pinned by a user inside one workspace, in `position`
-- order. `targetId` has no foreign key: a record that goes away or is hidden
-- is dropped when the list is read, never deleted here. The unique index
-- makes a repeated add (or a concurrent twin) a no-op.
CREATE TABLE IF NOT EXISTS `favorite` (
	`id` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL REFERENCES `user`(`id`) ON DELETE CASCADE,
	`workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
	`kind` text NOT NULL,
	`targetId` text NOT NULL,
	`position` integer NOT NULL,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `favorite_user_workspace_target_unique` ON `favorite` (`userId`, `workspaceId`, `kind`, `targetId`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `favorite_user_workspace_position_idx` ON `favorite` (`userId`, `workspaceId`, `position`);
--> statement-breakpoint
-- Data step 1: the assistant is a favorite by default, at the front of
-- every existing membership's bar. New memberships get it from the command
-- that creates them.
INSERT OR IGNORE INTO `favorite` (`id`, `userId`, `workspaceId`, `kind`, `targetId`, `position`, `createdAt`)
SELECT lower(hex(randomblob(16))), `userId`, `workspaceId`, 'page', 'assistant', 0, `createdAt`
FROM `workspace_membership`;
--> statement-breakpoint
-- Data step 2: the saved-view favorites move over as kind `view`, in their
-- old order right after the assistant. `view_favorite` is kept untouched
-- for the rollback version; nothing reads or writes it from now on.
INSERT OR IGNORE INTO `favorite` (`id`, `userId`, `workspaceId`, `kind`, `targetId`, `position`, `createdAt`)
SELECT
	lower(hex(randomblob(16))),
	vf.`userId`,
	v.`workspaceId`,
	'view',
	vf.`viewId`,
	1 + (
		SELECT count(*)
		FROM `view_favorite` AS vf2
		JOIN `view` AS v2 ON v2.`id` = vf2.`viewId`
		WHERE vf2.`userId` = vf.`userId`
			AND v2.`workspaceId` = v.`workspaceId`
			AND (vf2.`createdAt` < vf.`createdAt` OR (vf2.`createdAt` = vf.`createdAt` AND vf2.`viewId` < vf.`viewId`))
	),
	vf.`createdAt`
FROM `view_favorite` AS vf
JOIN `view` AS v ON v.`id` = vf.`viewId`;
