CREATE TABLE `api_key_audit_event` (
  `id` text PRIMARY KEY NOT NULL,
  `ownerUserId` text NOT NULL,
  `workspaceId` text NOT NULL,
  `keyId` text NOT NULL,
  `action` text NOT NULL CHECK (`action` IN ('created', 'revoked')),
  `createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `api_key_audit_event_owner_workspace_created_idx` ON `api_key_audit_event` (`ownerUserId`, `workspaceId`, `createdAt`);
--> statement-breakpoint
CREATE TRIGGER `api_key_audit_event_no_reinsert` BEFORE INSERT ON `api_key_audit_event`
WHEN EXISTS (SELECT 1 FROM `api_key_audit_event` WHERE `id` = NEW.`id`)
BEGIN
  SELECT RAISE(ABORT, 'api_key_audit_event is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `api_key_audit_event_no_update` BEFORE UPDATE ON `api_key_audit_event`
BEGIN
  SELECT RAISE(ABORT, 'api_key_audit_event is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `api_key_audit_event_no_delete` BEFORE DELETE ON `api_key_audit_event`
BEGIN
  SELECT RAISE(ABORT, 'api_key_audit_event is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `apikey_agent_audit_created` AFTER INSERT ON `apikey`
WHEN NEW.`configId` = 'agent'
BEGIN
  SELECT CASE
    WHEN NEW.`metadata` IS NULL OR NOT json_valid(NEW.`metadata`)
      THEN RAISE(ABORT, 'agent api key metadata must be valid JSON')
    WHEN json_type(NEW.`metadata`) <> 'object'
      THEN RAISE(ABORT, 'agent api key metadata must be an object')
    WHEN json_type(NEW.`metadata`, '$.workspaceId') IS NOT 'text'
      OR length(trim(json_extract(NEW.`metadata`, '$.workspaceId'))) = 0
      THEN RAISE(ABORT, 'agent api key workspace is required')
    WHEN NOT EXISTS (
      SELECT 1 FROM `workspace_membership`
      WHERE `workspaceId` = json_extract(NEW.`metadata`, '$.workspaceId')
        AND `userId` = NEW.`referenceId`
    ) THEN RAISE(ABORT, 'agent api key owner must belong to workspace')
  END;
  INSERT INTO `api_key_audit_event` (`id`, `ownerUserId`, `workspaceId`, `keyId`, `action`, `createdAt`)
  VALUES (
    lower(hex(randomblob(16))),
    NEW.`referenceId`,
    json_extract(NEW.`metadata`, '$.workspaceId'),
    NEW.`id`,
    'created',
    NEW.`createdAt`
  );
END;
--> statement-breakpoint
CREATE TRIGGER `apikey_agent_audit_revoked` AFTER UPDATE ON `apikey`
WHEN OLD.`configId` = 'agent' AND OLD.`enabled` = 1 AND NEW.`enabled` = 0
BEGIN
  SELECT CASE
    WHEN OLD.`metadata` IS NULL OR NOT json_valid(OLD.`metadata`)
      THEN RAISE(ABORT, 'agent api key metadata must be valid JSON')
    WHEN json_type(OLD.`metadata`) <> 'object'
      THEN RAISE(ABORT, 'agent api key metadata must be an object')
    WHEN json_type(OLD.`metadata`, '$.workspaceId') IS NOT 'text'
      OR length(trim(json_extract(OLD.`metadata`, '$.workspaceId'))) = 0
      THEN RAISE(ABORT, 'agent api key workspace is required')
  END;
  INSERT INTO `api_key_audit_event` (`id`, `ownerUserId`, `workspaceId`, `keyId`, `action`, `createdAt`)
  VALUES (
    lower(hex(randomblob(16))),
    OLD.`referenceId`,
    json_extract(OLD.`metadata`, '$.workspaceId'),
    OLD.`id`,
    'revoked',
    NEW.`updatedAt`
  );
END;
