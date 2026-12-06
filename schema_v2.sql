-- Voice QA D1 schema v2 (all timestamps TEXT ISO, Israel local for call data)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS collection_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  label TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY,
  phone TEXT, start_at TEXT, end_at TEXT, duration_sec INTEGER,
  turns_count INTEGER DEFAULT 0, api_calls_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'new', source TEXT DEFAULT 'yemot',
  overall_rating REAL, synced_at TEXT, hangup_at TEXT,
  first_seen_at TEXT, last_sync_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_calls_start ON calls(start_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_phone ON calls(phone);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  enter_at TEXT, exit_at TEXT, duration_sec INTEGER,
  question_path TEXT, question_sec INTEGER, question_transcript TEXT,
  answer_path TEXT, answer_transcript TEXT, answer_at TEXT,
  response_sec REAL, api_calls INTEGER,
  confidence TEXT, data_missing INTEGER DEFAULT 0,
  q_state TEXT, a_state TEXT,
  q_audio_key TEXT, a_audio_key TEXT,
  UNIQUE(call_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_turns_call ON turns(call_id, seq);

CREATE TABLE IF NOT EXISTS system_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL,
  kind TEXT NOT NULL,           -- greeting | system | no_audio | reask
  at TEXT, audio_path TEXT, audio_key TEXT, text TEXT,
  UNIQUE(call_id, kind, at)
);
CREATE INDEX IF NOT EXISTS idx_sys_call ON system_events(call_id);

-- transcripts: original ASR (real-time) vs corrected vs retro (from audio)
CREATE TABLE IF NOT EXISTS transcripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL, turn_seq INTEGER,
  kind TEXT NOT NULL,           -- asr_raw | asr_corrected | retro
  text TEXT NOT NULL,
  engine TEXT, model TEXT, fallback_used INTEGER DEFAULT 0,
  source TEXT,                  -- live_line | qa_retro
  created_at TEXT, latency_ms INTEGER,
  UNIQUE(call_id, turn_seq, kind)
);
CREATE INDEX IF NOT EXISTS idx_tr_call ON transcripts(call_id, turn_seq);

CREATE TABLE IF NOT EXISTS stt_meta (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT, turn_seq INTEGER, at TEXT,
  engine TEXT, model TEXT, fallback_used INTEGER DEFAULT 0,
  audio_sec REAL, latency_ms INTEGER, error TEXT
);

CREATE TABLE IF NOT EXISTS api_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT, at TEXT, extension TEXT, answer_type TEXT, audio_path TEXT,
  ms INTEGER, UNIQUE(call_id, at, extension)
);

CREATE TABLE IF NOT EXISTS ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT, turn_seq INTEGER, score INTEGER, note TEXT,
  rated_by TEXT, rated_at TEXT, superseded INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ratings_call ON ratings(call_id);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT, type TEXT, severity INTEGER, status TEXT DEFAULT 'new',
  description TEXT, evidence TEXT, call_ids TEXT, root_cause TEXT,
  confidence INTEGER, group_key TEXT, created_at TEXT, resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS fixes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER, title TEXT, proposal TEXT, status TEXT DEFAULT 'proposed',
  created_at TEXT, updated_at TEXT
);

CREATE TABLE IF NOT EXISTS fix_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fix_id INTEGER, from_status TEXT, to_status TEXT, note TEXT, at TEXT
);

CREATE TABLE IF NOT EXISTS testruns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  suite TEXT, started_at TEXT, finished_at TEXT, passed INTEGER, failed INTEGER,
  detail TEXT, commit_sha TEXT
);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT, content TEXT, note TEXT, created_at TEXT, active INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT, finished_at TEXT, status TEXT, months_scanned TEXT,
  calls_new INTEGER, turns_new INTEGER, errors TEXT, trigger TEXT
);

CREATE TABLE IF NOT EXISTS hangup_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT, received_at TEXT, source_ip TEXT, payload TEXT,
  signature_ok INTEGER, processed INTEGER DEFAULT 0, error TEXT,
  UNIQUE(call_id, received_at)
);

CREATE TABLE IF NOT EXISTS audio_objects (
  key TEXT PRIMARY KEY,          -- R2 key
  call_id TEXT, turn_seq INTEGER, kind TEXT,  -- q | a | sys
  bytes INTEGER, format TEXT, created_at TEXT,
  available INTEGER DEFAULT 1, sha256 TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT, actor TEXT, action TEXT, target TEXT, level TEXT, detail TEXT, request_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);
