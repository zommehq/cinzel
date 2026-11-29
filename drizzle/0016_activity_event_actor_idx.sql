-- listMyActivity filters activity_event by workspaceId and actorUserId and
-- orders by createdAt. This index covers that seek and the sort. createdAt
-- is the third column because the type predicate is an OR, same reason
-- 0013 left type out of the trailing position. No semicolons in comments.
CREATE INDEX IF NOT EXISTS `activity_event_workspace_actor_created_idx` ON `activity_event` (`workspaceId`, `actorUserId`, `createdAt`);
