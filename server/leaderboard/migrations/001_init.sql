CREATE TABLE IF NOT EXISTS lb_schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lb_user (
  id BIGSERIAL PRIMARY KEY,
  subject TEXT NOT NULL UNIQUE,
  contribute BOOLEAN NOT NULL DEFAULT FALSE,
  public BOOLEAN NOT NULL DEFAULT FALSE,
  nickname TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lb_user_public_requires_contribute CHECK (NOT public OR contribute),
  CONSTRAINT lb_user_public_requires_nickname CHECK (NOT public OR nickname IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS lb_user_consent_idx ON lb_user (contribute, public);

CREATE TABLE IF NOT EXISTS lb_session (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES lb_user(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lb_session_user_idx ON lb_session (user_id);
CREATE INDEX IF NOT EXISTS lb_session_expires_idx ON lb_session (expires_at);

CREATE TABLE IF NOT EXISTS lb_device_login (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  github_device_code TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 5,
  expires_at TIMESTAMPTZ NOT NULL,
  last_poll_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  slow_down_until TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lb_device_login_expires_idx ON lb_device_login (expires_at);

CREATE TABLE IF NOT EXISTS lb_day_total (
  user_id BIGINT NOT NULL REFERENCES lb_user(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  revision BIGINT NOT NULL,
  input BIGINT NOT NULL DEFAULT 0,
  output BIGINT NOT NULL DEFAULT 0,
  calls BIGINT NOT NULL DEFAULT 0,
  failed BIGINT NOT NULL DEFAULT 0,
  unknown_calls BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS lb_day_total_day_user_idx ON lb_day_total (day, user_id);
CREATE INDEX IF NOT EXISTS lb_day_total_revision_idx ON lb_day_total (revision);

CREATE TABLE IF NOT EXISTS lb_day_model (
  user_id BIGINT NOT NULL REFERENCES lb_user(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  channel TEXT NOT NULL,
  input BIGINT NOT NULL DEFAULT 0,
  output BIGINT NOT NULL DEFAULT 0,
  calls BIGINT NOT NULL DEFAULT 0,
  failed BIGINT NOT NULL DEFAULT 0,
  unknown_calls BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, model, provider, channel)
);

CREATE INDEX IF NOT EXISTS lb_day_model_day_model_idx ON lb_day_model (day, model);
CREATE INDEX IF NOT EXISTS lb_day_model_day_channel_idx ON lb_day_model (day, channel);

CREATE TABLE IF NOT EXISTS lb_day_snapshot (
  user_id BIGINT NOT NULL REFERENCES lb_user(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  revision BIGINT NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, day, revision)
);

CREATE INDEX IF NOT EXISTS lb_day_snapshot_day_idx ON lb_day_snapshot (day, user_id);
