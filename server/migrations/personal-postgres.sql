CREATE SCHEMA IF NOT EXISTS word_atlas_personal;
CREATE TABLE IF NOT EXISTS word_atlas_personal.settings (key text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS word_atlas_personal.users (id text PRIMARY KEY, name text UNIQUE NOT NULL, password text NOT NULL);
CREATE TABLE IF NOT EXISTS word_atlas_personal.profiles (
  owner text PRIMARY KEY REFERENCES word_atlas_personal.users(id) ON DELETE CASCADE,
  nickname text NOT NULL DEFAULT '', bio text NOT NULL DEFAULT '',
  avatar text, avatar_mime text, avatar_version text
);
CREATE TABLE IF NOT EXISTS word_atlas_personal.sessions (token text PRIMARY KEY, owner text NOT NULL REFERENCES word_atlas_personal.users(id), expiry bigint NOT NULL);
CREATE TABLE IF NOT EXISTS word_atlas_personal.items (
  id text PRIMARY KEY, owner text NOT NULL REFERENCES word_atlas_personal.users(id), stage text NOT NULL,
  word_key text NOT NULL, updated bigint NOT NULL, data text NOT NULL, revision integer NOT NULL DEFAULT 1, UNIQUE(owner, stage, word_key)
);
CREATE TABLE IF NOT EXISTS word_atlas_personal.assets (
  item text NOT NULL REFERENCES word_atlas_personal.items(id) ON DELETE CASCADE,
  kind text NOT NULL, mime text NOT NULL, bytes text NOT NULL, PRIMARY KEY(item, kind)
);
CREATE TABLE IF NOT EXISTS word_atlas_personal.user_preferences (
  owner text PRIMARY KEY REFERENCES word_atlas_personal.users(id) ON DELETE CASCADE,
  preferences jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS word_atlas_personal.rate_windows (
  scope text NOT NULL, subject text NOT NULL, minute bigint NOT NULL, hits int NOT NULL,
  PRIMARY KEY(scope,subject,minute)
);
CREATE INDEX IF NOT EXISTS rate_windows_minute ON word_atlas_personal.rate_windows(minute);
CREATE TABLE IF NOT EXISTS word_atlas_personal.rate_events (
  scope text NOT NULL, subject text NOT NULL, minute bigint NOT NULL,
  PRIMARY KEY(scope,subject,minute)
);
CREATE INDEX IF NOT EXISTS rate_events_minute ON word_atlas_personal.rate_events(minute);
CREATE TABLE IF NOT EXISTS word_atlas_personal.learning_progress (
  owner text NOT NULL REFERENCES word_atlas_personal.users(id) ON DELETE CASCADE,
  dataset text NOT NULL, progress jsonb NOT NULL, revision integer NOT NULL DEFAULT 1,
  mutation_id text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner,dataset)
);
ALTER TABLE word_atlas_personal.learning_progress
  ADD COLUMN IF NOT EXISTS recent_mutations text[] NOT NULL DEFAULT ARRAY[]::text[];
CREATE TABLE IF NOT EXISTS word_atlas_personal.usage (
  owner text NOT NULL, day integer NOT NULL, count integer NOT NULL, PRIMARY KEY(owner,day)
);
