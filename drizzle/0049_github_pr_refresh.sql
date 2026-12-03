-- CIN-139 PR refresh scheduling: the durable per-installation lease and
-- cooldown. One row per GitHub App installation holds the tick's lease (an
-- opaque 32-hex token plus its expiry: a holder that crashes recovers by
-- expiry alone, and only the token's owner may conclude or release) and the
-- rate-limit cooldown (an instant shared by every link of the installation,
-- across processes; admission compares it before any fetch). The pairing
-- check keeps a half-written lease impossible: a token without an expiry, or
-- an expiry without a token, would either resurrect a dead holder or let an
-- anonymous row block admission. On the link side one counter is enough for
-- the projection: `failStreak` counts consecutive failed reads of this
-- occurrence (a success or a replacement resets it) and three of them make
-- the cached snapshot read as unavailable.
CREATE TABLE `github_pr_installation` (
  `cooldownUntil` integer,
  `installationId` text PRIMARY KEY NOT NULL,
  `leaseExpiresAt` integer,
  `leaseToken` text,
  CONSTRAINT `github_pr_installation_limits_check` CHECK (`installationId` not glob '*[^0-9]*' and length(`installationId`) between 1 and 20 and substr(`installationId`, 1, 1) <> '0' and (`leaseToken` is null or (length(`leaseToken`) = 32 and `leaseToken` not glob '*[^0-9a-f]*')) and ((`leaseToken` is null and `leaseExpiresAt` is null) or (`leaseToken` is not null and `leaseExpiresAt` is not null)))
);
--> statement-breakpoint
ALTER TABLE `issue_github_pr` ADD `failStreak` integer NOT NULL DEFAULT 0;
