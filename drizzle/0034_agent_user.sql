ALTER TABLE `user` ADD `kind` text NOT NULL DEFAULT 'human' CHECK (`kind` IN ('human', 'agent'));
--> statement-breakpoint
ALTER TABLE `user` ADD `agentOwnerUserId` text REFERENCES `user`(`id`) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE `user` ADD `agentWorkspaceId` text REFERENCES `workspace`(`id`) ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX `user_agent_workspace_idx` ON `user` (`agentWorkspaceId`, `kind`);
