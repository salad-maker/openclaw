CREATE TABLE IF NOT EXISTS doorbell_mcp_diagnostics (
  trace_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  method TEXT NOT NULL,
  stages TEXT NOT NULL
);
