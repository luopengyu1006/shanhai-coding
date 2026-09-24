export const MIGRATION_001_INIT_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL,
  description TEXT
);

CREATE TABLE session (
  id                 TEXT PRIMARY KEY,
  parent_session_id  TEXT REFERENCES session(id) ON DELETE SET NULL,
  title              TEXT NOT NULL DEFAULT '',
  workspace_root     TEXT NOT NULL,
  project_key        TEXT NOT NULL,
  profile_id         TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('idle','running','awaiting_permission','paused','failed','archived')),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  last_event_seq     INTEGER NOT NULL DEFAULT 0,
  budget_json        TEXT NOT NULL,
  totals_json        TEXT NOT NULL,
  tags_json          TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_session_project   ON session(project_key, updated_at DESC);
CREATE INDEX idx_session_status    ON session(status);
CREATE INDEX idx_session_parent    ON session(parent_session_id);

CREATE TABLE session_event (
  session_id  TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  event_id    TEXT NOT NULL,
  type        TEXT NOT NULL,
  run_id      TEXT,
  at          TEXT NOT NULL,
  payload     TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
) WITHOUT ROWID;
CREATE INDEX idx_event_run  ON session_event(session_id, run_id, seq);
CREATE INDEX idx_event_type ON session_event(session_id, type);

CREATE TABLE message (
  id                TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  run_id            TEXT,
  role              TEXT NOT NULL,
  parts_json        TEXT NOT NULL,
  tokens            INTEGER NOT NULL,
  compaction_level  INTEGER NOT NULL DEFAULT 0 CHECK (compaction_level IN (0,1,2,3)),
  created_at        TEXT NOT NULL,
  meta_json         TEXT NOT NULL DEFAULT '{}',
  seq_first         INTEGER,
  seq_last          INTEGER
);
CREATE INDEX idx_message_session ON message(session_id, created_at);
CREATE INDEX idx_message_level   ON message(session_id, compaction_level);

CREATE TABLE tool_call (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  run_id        TEXT,
  name          TEXT NOT NULL,
  args_json     TEXT NOT NULL,
  args_hash     TEXT NOT NULL,
  tier          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending','awaiting_permission','running','succeeded','failed','denied','aborted','externalized')),
  result_kind   TEXT CHECK (result_kind IN ('inline','externalized')),
  result_text   TEXT,
  artifact_id   TEXT,
  is_error      INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER,
  created_at    TEXT NOT NULL,
  completed_at  TEXT
);
CREATE INDEX idx_toolcall_session ON tool_call(session_id, created_at DESC);
CREATE INDEX idx_toolcall_hash    ON tool_call(run_id, name, args_hash);

CREATE TABLE artifact (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  run_id        TEXT,
  tool_call_id  TEXT,
  tool_name     TEXT NOT NULL,
  path          TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  lines         INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  summary       TEXT NOT NULL,
  preview       TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  last_access   TEXT NOT NULL,
  access_count  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_artifact_session ON artifact(session_id, created_at DESC);

CREATE TABLE memory (
  id            TEXT PRIMARY KEY,
  layer         TEXT NOT NULL CHECK (layer IN ('working','longterm','project')),
  kind          TEXT NOT NULL,
  content       TEXT NOT NULL,
  detail        TEXT,
  scope_json    TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('candidate','active','pinned','archived','rejected')),
  confidence    REAL NOT NULL DEFAULT 0.5,
  hit_count     INTEGER NOT NULL DEFAULT 0,
  last_hit_at   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  source_json   TEXT NOT NULL,
  supersedes    TEXT REFERENCES memory(id) ON DELETE SET NULL,
  file_path     TEXT,
  tags_json     TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX idx_memory_layer   ON memory(layer, status, updated_at DESC);
CREATE INDEX idx_memory_kind    ON memory(kind, status);
CREATE INDEX idx_memory_project ON memory(json_extract(scope_json,'$.projectKey'), status);

CREATE TABLE working_memory (
  session_id  TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  component   TEXT NOT NULL CHECK (component IN ('scratchpad','todo','file_touch','open_question')),
  item_key    TEXT NOT NULL,
  payload     TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (session_id, component, item_key)
) WITHOUT ROWID;

CREATE TABLE session_file_touch (
  session_id  TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  op          TEXT NOT NULL CHECK (op IN ('read','write','delete','move')),
  count       INTEGER NOT NULL DEFAULT 1,
  last_at     TEXT NOT NULL,
  summary     TEXT,
  PRIMARY KEY (session_id, path, op)
) WITHOUT ROWID;

CREATE TABLE checkpoint (
  id            TEXT PRIMARY KEY,
  project_key   TEXT NOT NULL,
  session_id    TEXT REFERENCES session(id) ON DELETE SET NULL,
  run_id        TEXT,
  commit_sha    TEXT NOT NULL,
  reason        TEXT NOT NULL,
  message       TEXT NOT NULL,
  file_count    INTEGER NOT NULL,
  size_bytes    INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  meta_json     TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_checkpoint_project ON checkpoint(project_key, created_at DESC);

CREATE TABLE permission_rule (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL CHECK (scope IN ('session','project','global')),
  project_key TEXT,
  session_id  TEXT,
  match_json  TEXT NOT NULL,
  effect      TEXT NOT NULL CHECK (effect IN ('allow','deny','ask')),
  fingerprint TEXT NOT NULL,
  hit_count   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  note        TEXT,
  UNIQUE (scope, project_key, fingerprint)
);

CREATE TABLE plugin_trust (
  plugin_name  TEXT NOT NULL,
  version      TEXT NOT NULL,
  scope        TEXT NOT NULL CHECK (scope IN ('global','project')),
  project_key  TEXT,
  manifest_hash TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  trusted_at   TEXT NOT NULL,
  PRIMARY KEY (plugin_name, scope, project_key)
) WITHOUT ROWID;

CREATE TABLE index_meta (
  project_key        TEXT PRIMARY KEY,
  workspace_root     TEXT NOT NULL,
  state              TEXT NOT NULL,
  embedding_backend  TEXT,
  embedding_dims     INTEGER,
  embedding_model    TEXT,
  file_count         INTEGER NOT NULL DEFAULT 0,
  symbol_count       INTEGER NOT NULL DEFAULT 0,
  chunk_count        INTEGER NOT NULL DEFAULT 0,
  last_indexed_at    TEXT,
  stats_json         TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE index_file (
  project_key  TEXT NOT NULL,
  path         TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  size         INTEGER NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  language     TEXT,
  ignored      INTEGER NOT NULL DEFAULT 0,
  indexed_at   TEXT NOT NULL,
  PRIMARY KEY (project_key, path)
) WITHOUT ROWID;

CREATE TABLE index_symbol (
  project_key  TEXT NOT NULL,
  path         TEXT NOT NULL,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  container    TEXT,
  start_line   INTEGER NOT NULL,
  end_line     INTEGER NOT NULL,
  signature    TEXT,
  PRIMARY KEY (project_key, path, name, start_line)
) WITHOUT ROWID;
CREATE INDEX idx_symbol_name ON index_symbol(project_key, name);

CREATE TABLE index_chunk (
  id           TEXT PRIMARY KEY,
  project_key  TEXT NOT NULL,
  path         TEXT NOT NULL,
  start_line   INTEGER NOT NULL,
  end_line     INTEGER NOT NULL,
  content      TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  language     TEXT
);
CREATE INDEX idx_chunk_path ON index_chunk(project_key, path);

CREATE TABLE usage_record (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        TEXT REFERENCES session(id) ON DELETE SET NULL,
  run_id            TEXT,
  at                TEXT NOT NULL,
  provider_id       TEXT NOT NULL,
  model_id          TEXT NOT NULL,
  role              TEXT NOT NULL,
  purpose           TEXT,
  prompt_tokens     INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  cached_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd          REAL NOT NULL,
  latency_ms        INTEGER,
  ttft_ms           INTEGER,
  attempt           INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL,
  error_code        TEXT
);
CREATE INDEX idx_usage_at      ON usage_record(at DESC);
CREATE INDEX idx_usage_session ON usage_record(session_id, at DESC);
CREATE INDEX idx_usage_model   ON usage_record(model_id, at DESC);

CREATE TABLE run (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  parent_run_id TEXT,
  trigger       TEXT NOT NULL,
  status        TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  usage_json    TEXT NOT NULL DEFAULT '{}',
  error         TEXT
);
CREATE INDEX idx_run_session ON run(session_id, started_at DESC);

CREATE TABLE task_schedule (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('cron','queue')),
  cron         TEXT,
  timezone     TEXT NOT NULL DEFAULT 'UTC',
  payload_json TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  last_run_at  TEXT,
  next_run_at  TEXT,
  created_at   TEXT NOT NULL
);

CREATE TABLE task_run (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES task_schedule(id) ON DELETE CASCADE,
  run_id      TEXT,
  session_id  TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT,
  error       TEXT,
  usage_json  TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_taskrun_task ON task_run(task_id, started_at DESC);

CREATE TABLE session_lock (
  session_id    TEXT PRIMARY KEY,
  owner_pid     INTEGER NOT NULL,
  acquired_at   TEXT NOT NULL,
  heartbeat_at  TEXT NOT NULL
);

CREATE TABLE config_profile (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0,
  scope       TEXT NOT NULL CHECK (scope IN ('global','project')),
  project_key TEXT,
  data_json   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE trace (
  id          TEXT PRIMARY KEY,
  session_id  TEXT,
  run_id      TEXT,
  parent_id   TEXT,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  duration_ms INTEGER,
  status      TEXT NOT NULL,
  attrs_json  TEXT NOT NULL DEFAULT '{}',
  tokens      INTEGER,
  cost_usd    REAL
);
CREATE INDEX idx_trace_run ON trace(run_id, started_at);
`;
