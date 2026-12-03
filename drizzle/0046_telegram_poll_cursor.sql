-- CIN-76 Telegram update polling: one persistent cursor per bot, keyed by the
-- bot's public numeric identity (the token's stable decimal prefix — public,
-- not a secret). `lastUpdateId` is the `getUpdates` position already safe to
-- confirm to Telegram (0: nothing consumed yet, so the next read goes without
-- an offset); `lastProgressAt` is the last instant the position moved, which
-- arms the no-progress reset that accepts a fresh update sequence;
-- `leaseOwner` and `leaseUntil` are the transient claim of one poll: the
-- owner is an opaque random token that lives only while its lease is alive,
-- so a crashed holder is retaken after expiry and a late holder cannot move
-- another's row. Strictly operational fields: no token, code, chat id,
-- message or payload sits here. No existing table changes.
CREATE TABLE `telegram_poll_cursor` (
  `botId` text PRIMARY KEY NOT NULL,
  `lastProgressAt` integer NOT NULL,
  `lastUpdateId` integer NOT NULL,
  `leaseOwner` text,
  `leaseUntil` integer,
  CONSTRAINT `telegram_poll_cursor_limits_check` CHECK (`lastUpdateId` >= 0 and `botId` not glob '*[^0-9]*' and length(`botId`) between 1 and 20 and substr(`botId`, 1, 1) <> '0' and ((`leaseOwner` is null and `leaseUntil` is null) or (`leaseOwner` is not null and `leaseUntil` is not null and length(`leaseOwner`) between 1 and 64)))
);
