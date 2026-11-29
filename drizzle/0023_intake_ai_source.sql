ALTER TABLE `intake`
ADD COLUMN `sourceAgentDraftId` text REFERENCES `agent_draft`(`id`) ON DELETE NO ACTION
CHECK ((`origin` = 'human' AND `sourceAgentDraftId` IS NULL) OR (`origin` = 'ai_agent' AND `sourceAgentDraftId` IS NOT NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `intake_source_agent_draft_unique` ON `intake` (`sourceAgentDraftId`);
