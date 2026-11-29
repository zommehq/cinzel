-- Project and initiative priority use the issue enum
-- (none, urgent, high, medium, low). Project startDate is an optional
-- civil YYYY-MM-DD and must fall on or before targetDate when both are
-- set. SQLite has no ADD COLUMN IF NOT EXISTS. The test runner tolerates
-- duplicate column name on ALTER TABLE ADD. No semicolons in comments.
ALTER TABLE `project` ADD `priority` text NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE `project` ADD `startDate` text;
--> statement-breakpoint
ALTER TABLE `initiative` ADD `priority` text NOT NULL DEFAULT 'none';
