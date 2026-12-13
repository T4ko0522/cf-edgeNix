CREATE TABLE `quota_state` (
  `id` integer PRIMARY KEY NOT NULL,
  `snapshot` text NOT NULL,
  CONSTRAINT `quota_state_singleton` CHECK (`id` = 1)
);
