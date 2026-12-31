CREATE TABLE IF NOT EXISTS agent_commands (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  command_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  result_message TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_agent_commands_pending ON agent_commands(agent_id, status, requested_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_commands_one_active
ON agent_commands(agent_id, command_type)
WHERE status IN ('pending', 'running');
