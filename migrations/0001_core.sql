-- Small key/value store shared by all integrations, one namespace per integration.
CREATE TABLE IF NOT EXISTS kv_state (
  ns TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
);
