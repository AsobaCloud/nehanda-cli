-- CLEAN_ROOM_SPEC.md §4.3 (canonical DDL)

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
    id              TEXT PRIMARY KEY,
    project_dir     TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    last_active     TEXT NOT NULL DEFAULT (datetime('now')),
    phase           TEXT NOT NULL DEFAULT 'idle'
);

CREATE TABLE IF NOT EXISTS sessions (
    session_id      TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    started_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS state (
    conversation_id TEXT NOT NULL,
    key             TEXT NOT NULL,
    value           TEXT,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (conversation_id, key)
);

CREATE TABLE IF NOT EXISTS plans (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    file_path       TEXT,
    content         TEXT NOT NULL,
    hash            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft',
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    approved_at     TEXT,
    completed_at    TEXT
);

CREATE TABLE IF NOT EXISTS summaries (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
    content         TEXT NOT NULL,
    word_count      INTEGER NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    session_id      TEXT,
    timestamp       TEXT NOT NULL DEFAULT (datetime('now')),
    event_type      TEXT NOT NULL,
    detail          TEXT
);

CREATE TABLE IF NOT EXISTS task_ratings (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    rating          INTEGER NOT NULL,
    objective       TEXT,
    timestamp       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT,
    keywords TEXT,
    anticipated_queries TEXT,
    concept_tags TEXT,
    project_scope TEXT,
    correction_count INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_accessed INTEGER,
    access_count INTEGER DEFAULT 0,
    attention_score REAL DEFAULT 0.5,
    -- Jev-Mem canonical node extensions (schema_version >= 2)
    conversation_id TEXT,
    session_id TEXT,
    provenance TEXT,
    entities_json TEXT DEFAULT '[]',
    t_episodic REAL DEFAULT 0,
    t_semantic REAL DEFAULT 0,
    t_procedural REAL DEFAULT 0,
    t_preference REAL DEFAULT 0,
    source_entry_id INTEGER,
    observation_ts INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    title, content, keywords, anticipated_queries,
    tokenize='porter unicode61'
);

-- Multi-relational memory plane: independent views over shared nodes
CREATE TABLE IF NOT EXISTS memory_edges (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    src_id          TEXT NOT NULL REFERENCES memories(id),
    dst_id          TEXT NOT NULL REFERENCES memories(id),
    relation        TEXT NOT NULL CHECK (relation IN ('semantic', 'temporal', 'causal', 'entity')),
    weight          REAL NOT NULL DEFAULT 0,
    meta_json       TEXT,
    created_at      INTEGER NOT NULL,
    UNIQUE(src_id, dst_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_memory_edges_src ON memory_edges(src_id, relation);
CREATE INDEX IF NOT EXISTS idx_memory_edges_dst ON memory_edges(dst_id, relation);
-- Note: idx_memories_conversation is created by migrateStore (v1→v2) after ALTER TABLE
-- adds conversation_id, not here — schema.sql runs before migrateStore on existing DBs.

-- System-1 session control block (canonical state header for System-2)
CREATE TABLE IF NOT EXISTS laya_jev_state (
    session_id          TEXT PRIMARY KEY REFERENCES sessions(session_id),
    task_status         TEXT NOT NULL DEFAULT 'investigating'
                        CHECK (task_status IN (
                          'investigating', 'modifying_code', 'awaiting_user',
                          'verifying', 'blocked', 'idle'
                        )),
    file_target         TEXT,
    escalation_risk     INTEGER NOT NULL DEFAULT 0 CHECK (escalation_risk IN (0, 1)),
    confidence_score    REAL NOT NULL DEFAULT 0,
    state_json          TEXT,
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transcript_entries (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT NOT NULL REFERENCES sessions(session_id),
    sequence        INTEGER NOT NULL,
    parent_entry_id INTEGER REFERENCES transcript_entries(id),
    entry_type      TEXT NOT NULL,
    payload_json    TEXT NOT NULL,
    tool_use_id     TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(session_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_transcript_session ON transcript_entries(session_id, sequence);

CREATE TABLE IF NOT EXISTS hook_invocations (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id     TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    hook_event     TEXT NOT NULL,
    hook_ordinal   INTEGER NOT NULL,
    matcher        TEXT NOT NULL,
    command        TEXT NOT NULL,
    tool_use_id    TEXT,
    tool_name      TEXT,
    input_json     TEXT NOT NULL,
    exit_code      INTEGER,
    stdout_text    TEXT,
    stderr_text    TEXT,
    started_at     TEXT NOT NULL,
    completed_at   TEXT,
    skipped_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_hook_inv_session ON hook_invocations(session_id, hook_ordinal);

CREATE TABLE IF NOT EXISTS tool_permission_log (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT NOT NULL,
    tool_use_id     TEXT NOT NULL,
    tool_name       TEXT NOT NULL,
    decision        TEXT NOT NULL,
    reason_json     TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings_snapshot (
    scope      TEXT PRIMARY KEY,
    json       TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Runtime evidence tables promoted to default schema (CLEAN_ROOM_SPEC §4.3 / Issue #36)
CREATE TABLE IF NOT EXISTS red_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  output_digest TEXT NOT NULL,
  source TEXT DEFAULT 'manual',
  execution_json TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS safety_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  checker_name TEXT NOT NULL,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  output TEXT NOT NULL,
  path_coverage REAL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- #36: provenance of executed behavioral tests, distinct from compatibility RED rows.
CREATE TABLE IF NOT EXISTS test_executions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  classification TEXT NOT NULL,
  evidence_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_test_executions_conversation ON test_executions(conversation_id, finished_at);

-- #66: workflow records for the explore-convergence contract (type/phase in rowid order).
CREATE TABLE IF NOT EXISTS records (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  type TEXT NOT NULL,
  phase TEXT,
  detail TEXT,
  created_at TEXT
);

-- #77: Batch Mode campaigns and atomic 1-Task-ID-per-turn execution log
CREATE TABLE IF NOT EXISTS batch_campaigns (
  id                 TEXT PRIMARY KEY,
  conversation_id    TEXT NOT NULL,
  project_dir        TEXT NOT NULL,
  title              TEXT NOT NULL,
  mode               TEXT NOT NULL CHECK (mode IN ('governed', 'standalone')),
  issue_ref          TEXT,
  pinned_provider    TEXT,
  pinned_model       TEXT,
  allowed_paths_json TEXT NOT NULL,
  spec_json          TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'gate', 'blocked', 'completed')),
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS batch_tasks (
  id                   TEXT NOT NULL,
  campaign_id          TEXT NOT NULL REFERENCES batch_campaigns(id),
  ordinal              INTEGER NOT NULL,
  action               TEXT NOT NULL,
  tools_json           TEXT NOT NULL,
  pass_cmd             TEXT NOT NULL,
  negative_control_cmd TEXT,
  depends_on_json      TEXT NOT NULL DEFAULT '[]',
  gate                 INTEGER NOT NULL DEFAULT 0 CHECK (gate IN (0, 1)),
  status               TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'done', 'blocked', 'gate')),
  proof_path           TEXT,
  error_path           TEXT,
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (campaign_id, id)
);
