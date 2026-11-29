CREATE TABLE IF NOT EXISTS `attachment_blob_chunk` (
  `attachmentId` text NOT NULL REFERENCES `attachment`(`id`) ON DELETE CASCADE,
  `chunkIndex` integer NOT NULL,
  `byteSize` integer NOT NULL,
  `createdAt` integer NOT NULL,
  PRIMARY KEY (`attachmentId`, `chunkIndex`),
  CHECK (`chunkIndex` >= 0 AND `byteSize` > 0 AND `byteSize` <= 196608)
);
