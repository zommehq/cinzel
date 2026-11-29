-- Progress series filter activity_event by workspaceId and type (equality in
-- the subquery, workspaceId on the outer join). createdAt is not a third
-- column: the join ORs several types, so SQLite still sorts by createdAt
-- and rowid (TEMP B-TREE) whether or not createdAt is in the index. An
-- index ordered (workspaceId, createdAt, type) also drops the type equality
-- on the subquery. No semicolons in comments.
CREATE INDEX IF NOT EXISTS `activity_event_workspace_type_idx` ON `activity_event` (`workspaceId`, `type`);
