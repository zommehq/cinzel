CREATE TABLE IF NOT EXISTS `agent_run_context` (
  `contextId` text NOT NULL,
  `contextType` text NOT NULL,
  `position` integer NOT NULL CHECK (`position` BETWEEN 0 AND 4),
  `runId` text NOT NULL REFERENCES `agent_run`(`id`) ON DELETE CASCADE,
  PRIMARY KEY (`runId`, `position`)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_run_context_type_id_idx` ON `agent_run_context` (`contextType`, `contextId`);
