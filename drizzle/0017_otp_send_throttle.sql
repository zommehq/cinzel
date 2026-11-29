-- Sessionless OTP throttle (one row per normalized e-mail, known or
-- unknown) and the Better Auth database rate-limit bucket. SQLite has no
-- ADD COLUMN IF NOT EXISTS but these are new tables, so plain CREATEs are
-- enough. No semicolons in comments.
CREATE TABLE IF NOT EXISTS `otp_send_throttle` (
  `email` text PRIMARY KEY,
  `lastSentAt` integer NOT NULL,
  `day` text NOT NULL,
  `dayCount` integer NOT NULL DEFAULT 1
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `rate_limit` (
  `id` text PRIMARY KEY,
  `key` text NOT NULL,
  `count` integer NOT NULL,
  `lastRequest` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `rate_limit_key_unique` ON `rate_limit` (`key`);
