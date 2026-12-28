-- Historical Outlook folder stock at each successful sync.
-- The first snapshot after local day start is the daily baseline.
CREATE TABLE IF NOT EXISTS folder_count_snapshots (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  captured_at TEXT NOT NULL,
  data_origin TEXT NOT NULL DEFAULT 'real',
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_folder_count_snapshots_daily
  ON folder_count_snapshots(data_origin, mailbox_id, folder_id, captured_at);
