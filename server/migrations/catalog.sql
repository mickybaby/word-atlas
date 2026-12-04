CREATE SCHEMA IF NOT EXISTS word_atlas;
CREATE TABLE IF NOT EXISTS word_atlas.settings (key text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS word_atlas.topics (
  id text PRIMARY KEY, name text NOT NULL UNIQUE, position integer NOT NULL, enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS word_atlas.entries (
  id text PRIMARY KEY, word_key text NOT NULL UNIQUE, entry jsonb NOT NULL,
  topic text NOT NULL REFERENCES word_atlas.topics(id), stage text NOT NULL CHECK (stage IN ('draft','published','withdrawn')),
  assets jsonb NOT NULL DEFAULT '{}', revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS atlas_entries_stage_topic ON word_atlas.entries(stage, topic);
CREATE TABLE IF NOT EXISTS word_atlas.imports (
  id text PRIMARY KEY, filename text NOT NULL, author text NOT NULL, result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS word_atlas.jobs (
  id text PRIMARY KEY, entry_id text NOT NULL REFERENCES word_atlas.entries(id), kind text NOT NULL,
  state text NOT NULL DEFAULT 'queued', error text, started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_active_job ON word_atlas.jobs(entry_id, kind)
  WHERE state IN ('queued', 'running');
