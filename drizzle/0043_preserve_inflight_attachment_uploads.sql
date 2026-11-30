-- CIN-128 one-time backfill for uploads in flight at the rollout (CIN-128).
-- Legacy `attachment_chunk` rows carry no timestamp, so progress that just
-- happened is invisible to `updatedAt`. An affected `uploading` row gets a
-- fresh full grace at migration time instead of expiring on an age it may
-- not have. Blob references date their own writes, so those rows move to the
-- time of their newest reference, not to the migration's. Only `uploading`
-- rows change and `updatedAt` never moves back.
UPDATE `attachment` SET `updatedAt` = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE `attachment`.`status` = 'uploading'
  AND `attachment`.`updatedAt` < CAST(strftime('%s', 'now') AS INTEGER) * 1000
  AND EXISTS (
    SELECT 1 FROM `attachment_chunk`
    WHERE `attachment_chunk`.`attachmentId` = `attachment`.`id`
  );
--> statement-breakpoint
UPDATE `attachment` SET `updatedAt` = (
  SELECT max(`attachment_blob_chunk`.`createdAt`) FROM `attachment_blob_chunk`
  WHERE `attachment_blob_chunk`.`attachmentId` = `attachment`.`id`
)
WHERE `attachment`.`status` = 'uploading'
  AND `attachment`.`updatedAt` < (
    SELECT max(`attachment_blob_chunk`.`createdAt`) FROM `attachment_blob_chunk`
    WHERE `attachment_blob_chunk`.`attachmentId` = `attachment`.`id`
  );
