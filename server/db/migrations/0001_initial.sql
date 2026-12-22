-- Migration initiale TLMail Tracking (compatible SQLite & Cloudflare D1)

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  siret TEXT,
  contact_name TEXT,
  contact_email TEXT,
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  data_origin TEXT NOT NULL DEFAULT 'real',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_companies_origin ON companies(data_origin);
CREATE INDEX IF NOT EXISTS idx_companies_active ON companies(is_active);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL UNIQUE,
  hostname TEXT NOT NULL,
  display_name TEXT NOT NULL,
  windows_user TEXT,
  outlook_version TEXT,
  agent_version TEXT,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  last_seen_at TEXT,
  last_sync_at TEXT,
  detected_mailbox_count INTEGER NOT NULL DEFAULT 0,
  total_sync_count INTEGER NOT NULL DEFAULT 0,
  data_origin TEXT NOT NULL DEFAULT 'real',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_origin ON agents(data_origin);
CREATE INDEX IF NOT EXISTS idx_agents_token_hash ON agents(token_hash);

CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  email TEXT NOT NULL,
  display_name TEXT,
  detection_status TEXT NOT NULL DEFAULT 'pending',
  monitoring_enabled INTEGER NOT NULL DEFAULT 1,
  last_sync_at TEXT,
  last_agent_id TEXT,
  data_origin TEXT NOT NULL DEFAULT 'real',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(email, data_origin),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (last_agent_id) REFERENCES agents(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_mailboxes_company ON mailboxes(company_id);
CREATE INDEX IF NOT EXISTS idx_mailboxes_origin ON mailboxes(data_origin);

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  parent_folder_id TEXT,
  external_folder_id TEXT,
  name TEXT NOT NULL,
  full_path TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  is_technical INTEGER NOT NULL DEFAULT 0,
  is_archive INTEGER NOT NULL DEFAULT 0,
  is_monitored INTEGER NOT NULL DEFAULT 0,
  current_message_count INTEGER NOT NULL DEFAULT 0,
  last_counted_at TEXT,
  data_origin TEXT NOT NULL DEFAULT 'real',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(mailbox_id, full_path),
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE,
  FOREIGN KEY (parent_folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_folders_mailbox ON folders(mailbox_id);
CREATE INDEX IF NOT EXISTS idx_folders_monitored ON folders(is_monitored);

CREATE TABLE IF NOT EXISTS tracked_messages (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  internet_message_id TEXT,
  entry_id TEXT,
  fingerprint TEXT,
  current_folder_id TEXT NOT NULL,
  received_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_moved_at TEXT,
  last_seen_at TEXT NOT NULL,
  is_present INTEGER NOT NULL DEFAULT 1,
  data_origin TEXT NOT NULL DEFAULT 'real',
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE,
  FOREIGN KEY (current_folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_mailbox ON tracked_messages(mailbox_id);
CREATE INDEX IF NOT EXISTS idx_messages_folder ON tracked_messages(current_folder_id);
CREATE INDEX IF NOT EXISTS idx_messages_inet_id ON tracked_messages(mailbox_id, internet_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_entry_id ON tracked_messages(mailbox_id, entry_id);
CREATE INDEX IF NOT EXISTS idx_messages_fingerprint ON tracked_messages(mailbox_id, fingerprint);

CREATE TABLE IF NOT EXISTS message_movements (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  from_folder_id TEXT,
  from_folder_path TEXT,
  to_folder_id TEXT NOT NULL,
  to_folder_path TEXT NOT NULL,
  moved_at TEXT NOT NULL,
  reconciliation_method TEXT NOT NULL,
  data_origin TEXT NOT NULL DEFAULT 'real',
  FOREIGN KEY (message_id) REFERENCES tracked_messages(id) ON DELETE CASCADE,
  FOREIGN KEY (from_folder_id) REFERENCES folders(id) ON DELETE SET NULL,
  FOREIGN KEY (to_folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_movements_message ON message_movements(message_id);
CREATE INDEX IF NOT EXISTS idx_movements_moved_at ON message_movements(moved_at);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  company_id TEXT,
  mailbox_id TEXT,
  agent_id TEXT,
  message_id TEXT,
  internet_message_id TEXT,
  from_folder_path TEXT,
  to_folder_path TEXT,
  reconciliation_method TEXT,
  summary TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  data_origin TEXT NOT NULL DEFAULT 'real',
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE SET NULL,
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE SET NULL,
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE SET NULL,
  FOREIGN KEY (message_id) REFERENCES tracked_messages(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_events_origin_time ON events(data_origin, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_company ON events(company_id);
CREATE INDEX IF NOT EXISTS idx_events_mailbox ON events(mailbox_id);

CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  mailbox_id TEXT,
  mailbox_email TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  new_messages_count INTEGER NOT NULL DEFAULT 0,
  moved_messages_count INTEGER NOT NULL DEFAULT 0,
  folders_updated_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  data_origin TEXT NOT NULL DEFAULT 'real',
  UNIQUE(agent_id, idempotency_key),
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_agent ON sync_runs(agent_id, synced_at DESC);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
