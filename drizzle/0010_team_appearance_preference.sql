-- SQLite has no `ADD COLUMN IF NOT EXISTS`, so a re-run of these two
-- statements fails with `duplicate column name`. `wrangler d1 migrations apply`
-- runs the whole file as one atomic batch and records it, so it never re-runs
-- or resumes it. The test runner (`src/server/test/workers-migrations.ts`)
-- tolerates exactly that error on `ADD COLUMN`, and every statement below is
-- written to be re-runnable on its own. (No semicolons in comments: the
-- runners split the file on them.)
ALTER TABLE `team` ADD `color` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `team` ADD `icon` text DEFAULT 'users' NOT NULL;
--> statement-breakpoint
-- Backfill: FNV-1a over the id, the same hash as `avatarColor` in
-- `src/lib/avatar.ts` (XOR as `(h | c) - (h & c)`, 32-bit wrap with
-- `& 4294967295`). The empty string is the backfill marker: it is not a
-- palette color, so only rows the `ALTER` just created are touched and a
-- resumed run never overwrites a chosen color, `gray` included. Commands
-- always write a real color, and readers treat '' as "not backfilled yet".
WITH RECURSIVE `fnv` (`id`, `pos`, `hash`) AS (
  SELECT `id`, 1, 2166136261 FROM `team`
  UNION ALL
  SELECT
    `id`,
    `pos` + 1,
    (((`hash` | unicode(substr(`id`, `pos`, 1))) - (`hash` & unicode(substr(`id`, `pos`, 1)))) * 16777619) & 4294967295
  FROM `fnv`
  WHERE `pos` <= length(`id`)
)
UPDATE `team` SET `color` = (
  SELECT CASE `hash` % 12
    WHEN 0 THEN 'red'
    WHEN 1 THEN 'orange'
    WHEN 2 THEN 'amber'
    WHEN 3 THEN 'green'
    WHEN 4 THEN 'teal'
    WHEN 5 THEN 'cyan'
    WHEN 6 THEN 'blue'
    WHEN 7 THEN 'indigo'
    WHEN 8 THEN 'violet'
    WHEN 9 THEN 'plum'
    WHEN 10 THEN 'pink'
    ELSE 'gray'
  END
  FROM `fnv`
  WHERE `fnv`.`id` = `team`.`id` AND `fnv`.`pos` = length(`team`.`id`) + 1
)
WHERE length(`id`) > 0 AND `color` = '';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `user_preference` (
  `userId` text NOT NULL,
  `workspaceId` text NOT NULL,
  `key` text NOT NULL,
  `value` text NOT NULL,
  `updatedAt` integer NOT NULL,
  PRIMARY KEY(`userId`, `workspaceId`, `key`),
  FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`workspaceId`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `user_preference_workspace_id_idx` ON `user_preference` (`workspaceId`);
