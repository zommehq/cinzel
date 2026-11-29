CREATE TRIGGER `activity_event_no_delete` BEFORE DELETE ON `activity_event`
BEGIN
  SELECT RAISE(ABORT, 'activity_event is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `activity_event_no_reinsert` BEFORE INSERT ON `activity_event`
WHEN EXISTS (SELECT 1 FROM `activity_event` WHERE `id` = new.`id`)
BEGIN
  SELECT RAISE(ABORT, 'activity_event is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `activity_event_no_update` BEFORE UPDATE ON `activity_event`
WHEN new.`id` IS NOT old.`id`
  OR new.`workspaceId` IS NOT old.`workspaceId`
  OR new.`type` IS NOT old.`type`
  OR new.`payload` IS NOT old.`payload`
  OR new.`createdAt` IS NOT old.`createdAt`
  OR new.`actorKind` IS NOT old.`actorKind`
  OR new.`actorCredentialId` IS NOT old.`actorCredentialId`
  OR new.`targetType` IS NOT old.`targetType`
  OR new.`targetId` IS NOT old.`targetId`
  OR (new.`actorUserId` IS NOT old.`actorUserId` AND new.`actorUserId` IS NOT NULL)
  OR new.`issueId` IS NOT old.`issueId`
BEGIN
  SELECT RAISE(ABORT, 'activity_event is append-only');
END;
