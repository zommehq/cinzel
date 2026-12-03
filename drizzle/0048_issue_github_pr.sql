-- CIN-139 GitHub pull-request link: at most one active link per issue, the
-- row's opaque `id` its identity. A replacement (another PR, or the same PR
-- seen through another installation/repository grant) deletes the row and
-- inserts a fresh one in the same batch, so a new identity always carries a
-- clean cache and a scheduler still holding the old row cannot revive it.
-- The canonical URL is rebuilt by `src/lib/github-pr.ts`, never the pasted
-- input. `installationId` and `repositoryId` pin the link to the grant that
-- was checked when it was written; a read re-checks them and hides the link
-- when the grant is gone or `availability` was persisted as 'revoked'. The
-- remaining columns are the scheduler's cache, empty until its first read:
-- PR state, head SHA, aggregated check state, last successful read and the
-- instant the next read becomes due (a fresh link is due at once). Lease and
-- cooldown of the installation belong to the scheduling slice.
CREATE TABLE `issue_github_pr` (
  `availability` text NOT NULL DEFAULT 'available',
  `checkState` text,
  `createdAt` integer NOT NULL,
  `headSha` text,
  `id` text PRIMARY KEY NOT NULL,
  `installationId` text NOT NULL,
  `issueId` text NOT NULL REFERENCES `issue`(`id`) ON DELETE CASCADE,
  `lastReadAt` integer,
  `nextReadAt` integer,
  `prNumber` integer NOT NULL,
  `prState` text,
  `prUrl` text NOT NULL,
  `repositoryId` text NOT NULL,
  `workspaceId` text NOT NULL REFERENCES `workspace`(`id`) ON DELETE CASCADE,
  CONSTRAINT `issue_github_pr_limits_check` CHECK (`installationId` not glob '*[^0-9]*' and length(`installationId`) between 1 and 20 and substr(`installationId`, 1, 1) <> '0' and length(`repositoryId`) between 1 and 64 and `prNumber` >= 1 and length(`prUrl`) between 20 and 256 and `prUrl` glob 'https://github.com/*' and (`prState` is null or `prState` in ('open', 'closed', 'merged')) and (`checkState` is null or `checkState` in ('none', 'pending', 'failed', 'succeeded', 'neutral', 'unknown')) and `availability` in ('available', 'revoked') and (`headSha` is null or (length(`headSha`) = 40 and `headSha` not glob '*[^0-9a-f]*')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issue_github_pr_issue_uq` ON `issue_github_pr` (`issueId`);
--> statement-breakpoint
CREATE INDEX `issue_github_pr_workspace_id_idx` ON `issue_github_pr` (`workspaceId`);
--> statement-breakpoint
CREATE INDEX `issue_github_pr_due_idx` ON `issue_github_pr` (`availability`, `nextReadAt`);
