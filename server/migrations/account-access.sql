ALTER TABLE word_atlas_personal.users ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user' CHECK(role IN ('admin','member','user'));
ALTER TABLE word_atlas_personal.users ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
ALTER TABLE word_atlas_personal.users ADD COLUMN IF NOT EXISTS must_change boolean NOT NULL DEFAULT false;
ALTER TABLE word_atlas_personal.users ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE word_atlas_personal.users ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'existing';
CREATE TABLE IF NOT EXISTS word_atlas_personal.registration (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton), mode text NOT NULL CHECK(mode IN ('closed','invite','open'))
);
INSERT INTO word_atlas_personal.registration VALUES (true,'closed') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS word_atlas_personal.invites (
  id text PRIMARY KEY, code text UNIQUE NOT NULL, note text NOT NULL,
  max_uses int NOT NULL CHECK(max_uses BETWEEN 1 AND 10000),
  used int NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL,
  revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS word_atlas_personal.invite_uses (
  invite_id text NOT NULL REFERENCES word_atlas_personal.invites(id),
  user_id text NOT NULL UNIQUE REFERENCES word_atlas_personal.users(id),
  used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(invite_id,user_id)
);
