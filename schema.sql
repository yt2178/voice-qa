CREATE TABLE IF NOT EXISTS calls (
  call_id TEXT PRIMARY KEY, phone TEXT, start_at TEXT, end_at TEXT,
  duration_sec INTEGER, turns_count INTEGER, api_calls_count INTEGER,
  status TEXT DEFAULT 'new', source TEXT DEFAULT 'yemot', overall_rating REAL, synced_at TEXT
);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT NOT NULL, seq INTEGER NOT NULL,
  enter_at TEXT, exit_at TEXT, duration_sec INTEGER, question_path TEXT, question_sec INTEGER,
  question_transcript TEXT, answer_path TEXT, answer_transcript TEXT,
  response_sec REAL, api_calls INTEGER, confidence TEXT, data_missing INTEGER DEFAULT 0,
  UNIQUE(call_id, seq)
);
CREATE TABLE IF NOT EXISTS recordings (
  checksum TEXT PRIMARY KEY, call_id TEXT, turn_seq INTEGER, path TEXT, seconds INTEGER,
  recorded_at TEXT, owner TEXT DEFAULT 'user', available INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS api_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT, at TEXT, extension TEXT,
  answer_type TEXT, audio_path TEXT, UNIQUE(call_id, at, extension)
);
CREATE TABLE IF NOT EXISTS ratings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT, turn_seq INTEGER, score INTEGER,
  note TEXT, rated_by TEXT, rated_at TEXT, superseded INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, type TEXT, severity INTEGER,
  status TEXT DEFAULT 'new', description TEXT, evidence TEXT, call_ids TEXT,
  root_cause TEXT, confidence INTEGER, group_key TEXT, created_at TEXT, resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS fixes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, issue_id INTEGER, description TEXT, root_cause TEXT,
  components TEXT, proposed_change TEXT, affected_calls TEXT, tests_planned TEXT, risk TEXT,
  status TEXT DEFAULT 'proposed', approved_by TEXT, approved_at TEXT,
  previous_version TEXT, new_version TEXT, test_results TEXT, rolled_back INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS test_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, fix_id INTEGER, started_at TEXT, finished_at TEXT,
  cases TEXT, passed INTEGER, failed INTEGER, regression_ok INTEGER, notes TEXT
);
CREATE TABLE IF NOT EXISTS prompt_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, version TEXT, hash TEXT, content TEXT,
  changed_at TEXT, changed_by TEXT, active INTEGER DEFAULT 0, calls_count INTEGER, notes TEXT
);
CREATE TABLE IF NOT EXISTS sync_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, finished_at TEXT, status TEXT,
  months_scanned TEXT, calls_new INTEGER, turns_new INTEGER, errors TEXT
);
CREATE INDEX IF NOT EXISTS idx_turns_call ON turns(call_id, seq);
CREATE INDEX IF NOT EXISTS idx_apilogs_call ON api_logs(call_id, at);
CREATE INDEX IF NOT EXISTS idx_calls_start ON calls(start_at DESC);
CREATE INDEX IF NOT EXISTS idx_ratings_call ON ratings(call_id, turn_seq);
