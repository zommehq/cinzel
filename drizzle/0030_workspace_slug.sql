-- Workspaces get a URL slug (DJA-290 part 3). The public path is
-- `/<slug>/issues/<id>`, so a link identifies the workspace on its own
-- and two tabs can sit in different workspaces at once. The column stays
-- NULL until the backfill below fills every row, and the unique index is
-- only created after, so a resume that lands between statements never
-- indexes NULLs twice.
ALTER TABLE `workspace` ADD `slug` text;
--> statement-breakpoint
-- Backfill. lower(trim(name)) with runs of spaces turned into `-`. A row
-- only keeps that value when it matches the slug shape
-- ([a-z0-9][a-z0-9-]{1,47}, expressed here with GLOB because SQLite has
-- no REGEXP), is not a reserved top-level path segment, and no other row
-- derives the same one. Everything else falls through to the next
-- statement. GLOB is case-sensitive, which is exact here because the
-- value is already lowercased, and any leftover non-ASCII character (an
-- accent the plain SQL transform cannot strip) fails the character-set
-- check.
UPDATE `workspace`
SET `slug` = lower(replace(trim(`name`), ' ', '-'))
WHERE
  length(lower(replace(trim(`name`), ' ', '-'))) BETWEEN 2 AND 48
  AND lower(replace(trim(`name`), ' ', '-')) GLOB '[a-z0-9]*'
  AND lower(replace(trim(`name`), ' ', '-')) NOT GLOB '*[^a-z0-9-]*'
  AND lower(replace(trim(`name`), ' ', '-')) NOT IN (
    'activity',
    'assistant',
    'board',
    'cycles',
    'dashboard',
    'documents',
    'inbox',
    'initiatives',
    'intakes',
    'issues',
    'my-issues',
    'onboarding',
    'projects',
    'roadmap',
    'settings',
    'views',
    'forgot-password',
    'reset-password',
    'sign-in',
    'sign-up',
    'verify-email',
    'ai',
    'attachments',
    'auth',
    'mcp',
    'health',
    '[_]health',
    '_health',
    'api',
    'assets',
    'index'
  )
  AND (
    SELECT count(*) FROM `workspace` AS other
    WHERE lower(replace(trim(other.`name`), ' ', '-')) = lower(replace(trim(`workspace`.`name`), ' ', '-'))
  ) = 1;
--> statement-breakpoint
-- Every remaining row (bad shape, reserved name, duplicate name, or the
-- first pass of a duplicate pair) gets a slug from the id: the shortest
-- form still free in the table, `ws-<first 8 of the id>`, then
-- `ws-<first 12 of the id>`, then the whole id without hyphens, then the
-- whole id with them. A name can only take one of those by matching it
-- exactly, so the last tier is free unless a name equals two of them, and the
-- unique index below is the backstop. The subquery reads the table as this update
-- proceeds, so two rows that would derive the same value take different
-- tiers instead of colliding on the unique index below.
UPDATE `workspace`
SET `slug` = CASE
  WHEN (
    SELECT count(*) FROM `workspace` AS other
    WHERE other.`slug` = 'ws-' || substr(`workspace`.`id`, 1, 8)
  ) = 0 THEN 'ws-' || substr(`workspace`.`id`, 1, 8)
  WHEN (
    SELECT count(*) FROM `workspace` AS other
    WHERE other.`slug` = 'ws-' || substr(`workspace`.`id`, 1, 12)
  ) = 0 THEN 'ws-' || substr(`workspace`.`id`, 1, 12)
  WHEN (
    SELECT count(*) FROM `workspace` AS other
    WHERE other.`slug` = 'ws-' || replace(`workspace`.`id`, '-', '')
  ) = 0 THEN 'ws-' || replace(`workspace`.`id`, '-', '')
  ELSE 'ws-' || lower(`workspace`.`id`)
END
WHERE `slug` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `workspace_slug_unique` ON `workspace` (`slug`);
