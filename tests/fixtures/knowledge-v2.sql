-- Schema emitted by openKnowledge before the v3 migration.
CREATE TABLE knowledge (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('fact','preference','qa','self','note','rule','decision','constraint')),
  project      TEXT NOT NULL DEFAULT 'jarvis' CHECK (project IN ('jarvis','yug-transfer','shared')),
  topic        TEXT NOT NULL DEFAULT '',
  question     TEXT NOT NULL DEFAULT '',
  qkey         TEXT NOT NULL DEFAULT '',
  answer       TEXT NOT NULL,
  provenance   TEXT NOT NULL,
  confidence   TEXT NOT NULL CHECK (confidence IN ('verified','unverified')),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','retired')),
  volatile     INTEGER NOT NULL DEFAULT 0,
  source       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  confirmed_at TEXT,
  expires_at   TEXT,
  hits         INTEGER NOT NULL DEFAULT 0,
  review_after TEXT,
  retired_reason TEXT,
  related_id   INTEGER
);
CREATE INDEX knowledge_qkey ON knowledge (project, qkey) WHERE qkey <> '';
CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  question, answer, topic,
  content='knowledge', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge BEGIN
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
END;
CREATE TRIGGER knowledge_au AFTER UPDATE OF question, answer, topic ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
CREATE TABLE tasks (
  id          INTEGER PRIMARY KEY,
  project     TEXT NOT NULL CHECK (project IN ('jarvis','yug-transfer','shared')),
  goal        TEXT NOT NULL,
  stage       TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','interrupted','failed','done','cleared')),
  state       TEXT NOT NULL DEFAULT '{}',
  last_error  TEXT,
  result      TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  closed_at   TEXT
);
CREATE INDEX tasks_open ON tasks (project, status, updated_at);
CREATE TABLE episodes (
  id          INTEGER PRIMARY KEY,
  project     TEXT NOT NULL CHECK (project IN ('jarvis','yug-transfer','shared')),
  task_id     INTEGER,
  kind        TEXT NOT NULL CHECK (kind IN ('request','context','action','result','error','fix','feedback','status')),
  summary     TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  signature   TEXT NOT NULL DEFAULT '',
  outcome     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX episodes_task ON episodes (task_id, id);
CREATE INDEX episodes_sig ON episodes (project, kind, signature, created_at);
CREATE VIRTUAL TABLE episodes_fts USING fts5(summary, detail, content='episodes', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER episodes_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO episodes_fts (rowid, summary, detail) VALUES (new.id, new.summary, new.detail);
END;
CREATE TRIGGER episodes_ad AFTER DELETE ON episodes BEGIN
  INSERT INTO episodes_fts (episodes_fts, rowid, summary, detail) VALUES ('delete', old.id, old.summary, old.detail);
END;
CREATE TRIGGER episodes_au AFTER UPDATE OF summary, detail ON episodes BEGIN
  INSERT INTO episodes_fts (episodes_fts, rowid, summary, detail) VALUES ('delete', old.id, old.summary, old.detail);
  INSERT INTO episodes_fts (rowid, summary, detail) VALUES (new.id, new.summary, new.detail);
END;
CREATE TABLE skills (
  id            INTEGER PRIMARY KEY,
  project       TEXT NOT NULL CHECK (project IN ('jarvis','yug-transfer','shared')),
  name          TEXT NOT NULL,
  nkey          TEXT NOT NULL,
  applies_when  TEXT NOT NULL,
  steps         TEXT NOT NULL,
  expected      TEXT NOT NULL DEFAULT '',
  limits        TEXT NOT NULL DEFAULT '',
  checks        TEXT NOT NULL DEFAULT '',
  changes_world INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL CHECK (status IN ('hypothesis','verified','retired')),
  provenance    TEXT NOT NULL,
  lesson_id     INTEGER,
  uses          INTEGER NOT NULL DEFAULT 0,
  successes     INTEGER NOT NULL DEFAULT 0,
  failures      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  verified_at   TEXT
);
CREATE UNIQUE INDEX skills_name ON skills (project, nkey) WHERE status <> 'retired';
CREATE VIRTUAL TABLE skills_fts USING fts5(name, applies_when, steps, content='skills', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER skills_ai AFTER INSERT ON skills BEGIN
  INSERT INTO skills_fts (rowid, name, applies_when, steps) VALUES (new.id, new.name, new.applies_when, new.steps);
END;
CREATE TRIGGER skills_ad AFTER DELETE ON skills BEGIN
  INSERT INTO skills_fts (skills_fts, rowid, name, applies_when, steps) VALUES ('delete', old.id, old.name, old.applies_when, old.steps);
END;
CREATE TRIGGER skills_au AFTER UPDATE OF name, applies_when, steps ON skills BEGIN
  INSERT INTO skills_fts (skills_fts, rowid, name, applies_when, steps) VALUES ('delete', old.id, old.name, old.applies_when, old.steps);
  INSERT INTO skills_fts (rowid, name, applies_when, steps) VALUES (new.id, new.name, new.applies_when, new.steps);
END;
CREATE TABLE lessons (
  id              INTEGER PRIMARY KEY,
  project         TEXT NOT NULL CHECK (project IN ('jarvis','yug-transfer','shared')),
  signature       TEXT NOT NULL,
  problem         TEXT NOT NULL,
  conditions      TEXT NOT NULL DEFAULT '',
  cause           TEXT NOT NULL DEFAULT '',
  cause_status    TEXT NOT NULL DEFAULT 'unknown' CHECK (cause_status IN ('unknown','hypothesis','confirmed')),
  fix             TEXT NOT NULL DEFAULT '',
  fix_status      TEXT NOT NULL DEFAULT 'none' CHECK (fix_status IN ('none','hypothesis','verified')),
  verification    TEXT NOT NULL DEFAULT '',
  regression_test TEXT NOT NULL DEFAULT '',
  occurrences     INTEGER NOT NULL DEFAULT 1,
  skill_id        INTEGER,
  first_seen      TEXT NOT NULL,
  last_seen       TEXT NOT NULL,
  fixed_at        TEXT,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX lessons_sig ON lessons (project, signature);
CREATE VIRTUAL TABLE lessons_fts USING fts5(problem, conditions, cause, fix, content='lessons', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER lessons_ai AFTER INSERT ON lessons BEGIN
  INSERT INTO lessons_fts (rowid, problem, conditions, cause, fix) VALUES (new.id, new.problem, new.conditions, new.cause, new.fix);
END;
CREATE TRIGGER lessons_ad AFTER DELETE ON lessons BEGIN
  INSERT INTO lessons_fts (lessons_fts, rowid, problem, conditions, cause, fix) VALUES ('delete', old.id, old.problem, old.conditions, old.cause, old.fix);
END;
CREATE TRIGGER lessons_au AFTER UPDATE OF problem, conditions, cause, fix ON lessons BEGIN
  INSERT INTO lessons_fts (lessons_fts, rowid, problem, conditions, cause, fix) VALUES ('delete', old.id, old.problem, old.conditions, old.cause, old.fix);
  INSERT INTO lessons_fts (rowid, problem, conditions, cause, fix) VALUES (new.id, new.problem, new.conditions, new.cause, new.fix);
END;
CREATE TABLE voice_aliases (
  id            INTEGER PRIMARY KEY,
  contract      INTEGER NOT NULL DEFAULT 1,
  rev           INTEGER NOT NULL DEFAULT 1,
  project       TEXT NOT NULL DEFAULT 'shared' CHECK (project IN ('jarvis','yug-transfer','shared')),
  heard         TEXT NOT NULL,
  corrected     TEXT NOT NULL DEFAULT '',
  pkey          TEXT NOT NULL,
  intent        TEXT NOT NULL CHECK (length(intent) BETWEEN 1 AND 40),
  params        TEXT NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','confirmed','rejected')),
  provenance    TEXT NOT NULL,
  confirmed_via TEXT CHECK (confirmed_via IN ('voice','terminal')),
  token         TEXT,
  related_id    INTEGER,
  uses          INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  confirmed_at  TEXT,
  last_used_at  TEXT
);
CREATE UNIQUE INDEX voice_aliases_live ON voice_aliases (pkey) WHERE status = 'confirmed';
CREATE INDEX voice_aliases_pkey ON voice_aliases (pkey, status);
PRAGMA user_version = 2;
