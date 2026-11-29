-- Remove only assistant page favorites written with the membership's timestamp.
-- Favorites pinned later and both view favorite representations stay untouched.
DELETE FROM `favorite`
WHERE `kind` = 'page' AND `targetId` = 'assistant'
  AND EXISTS (
    SELECT 1 FROM `workspace_membership` AS membership
    WHERE membership.`userId` = `favorite`.`userId`
      AND membership.`workspaceId` = `favorite`.`workspaceId`
      AND membership.`createdAt` = `favorite`.`createdAt`
  );
