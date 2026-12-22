-- Migration 0002 : Renforcement d'intégrité (compatible SQLite & Cloudflare D1)
-- Empêche au niveau moteur les doublons de messages identifiés et de mouvements identiques.

-- Supprimer d'éventuels doublons historiques sur tracked_messages avant création des index uniques
DELETE FROM tracked_messages
WHERE internet_message_id IS NOT NULL
  AND rowid NOT IN (
    SELECT MIN(rowid)
    FROM tracked_messages
    WHERE internet_message_id IS NOT NULL
    GROUP BY mailbox_id, internet_message_id
  );

DELETE FROM message_movements
WHERE rowid NOT IN (
  SELECT MIN(rowid)
  FROM message_movements
  GROUP BY message_id, to_folder_id, moved_at
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_mailbox_inet_id
  ON tracked_messages(mailbox_id, internet_message_id)
  WHERE internet_message_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_movements_unique_step
  ON message_movements(message_id, to_folder_id, moved_at);

CREATE INDEX IF NOT EXISTS idx_folders_mailbox_monitored
  ON folders(mailbox_id, is_monitored);

CREATE INDEX IF NOT EXISTS idx_events_origin_mailbox_time
  ON events(data_origin, mailbox_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_events_origin_company_time
  ON events(data_origin, company_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_user
  ON sessions(user_id);

CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions(expires_at);
