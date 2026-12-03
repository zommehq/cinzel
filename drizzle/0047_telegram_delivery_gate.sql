-- CIN-76 Telegram delivery gate: the durable per-bot state of the delivery
-- worker. One row per bot, keyed by the public decimal bot id — the same id
-- the Bot API token carries — and nothing else names a destination: no chat,
-- no cipher, no payload, no transport text lives here. `leaseOwner` +
-- `leaseUntil` are the durable batch lease: one opaque owner token, checked
-- on every gate write, so batches over one bot serialize and a worker whose
-- lease was taken over cannot stamp the gate afterwards. `nextBatchAt` is the
-- earliest instant the next batch may claim: the worker writes the cooldown
-- after its last send attempt and any 429 `retry_after` into it, so the pause
-- survives the process and holds for every instance. Polling keeps its own
-- cursor elsewhere (this table gates sends, not the update feed).
CREATE TABLE `telegram_delivery_gate` (
  `botId` text PRIMARY KEY NOT NULL,
  `leaseOwner` text,
  `leaseUntil` integer,
  `nextBatchAt` integer NOT NULL,
  CONSTRAINT `telegram_delivery_gate_limits_check` CHECK (length(`botId`) between 1 and 20 and (`leaseOwner` is null or length(`leaseOwner`) between 1 and 64))
);
