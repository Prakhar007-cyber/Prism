-- Prism schema. One migration keeps the whole data model readable in one place.
--
-- Core idea: config_versions rows with status 'published' are IMMUTABLE. Every change to an
-- environment's flags/segments/experiments inserts a new numbered version holding the full config
-- document. A trigger enforces this, so time-travel answers ("what did user U get at time T?") can
-- trust history.

CREATE TABLE projects (
  id          serial PRIMARY KEY,
  key         text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE environments (
  id                 serial PRIMARY KEY,
  project_id         int NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key                text NOT NULL,
  requires_approval  boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, key)
);

-- Only a SHA-256 hash of each key is stored; the plaintext is shown once at creation.
CREATE TABLE api_keys (
  id          serial PRIMARY KEY,
  env_id      int NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('server', 'client', 'admin')),
  name        text NOT NULL,
  key_hash    text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Drafts hold a change set (not served). Published rows hold the full document (served, immutable).
CREATE TABLE config_versions (
  id            bigserial PRIMARY KEY,
  env_id        int NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  version       int,
  status        text NOT NULL CHECK (status IN
                  ('draft', 'pending_approval', 'scheduled', 'published', 'applied', 'rejected')),
  doc           jsonb,
  changes       jsonb,
  base_version  int,
  message       text,
  created_by    text NOT NULL,
  approved_by   text,
  source_draft  bigint,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  scheduled_at  timestamptz,
  UNIQUE (env_id, version),
  CHECK (status <> 'published' OR (version IS NOT NULL AND doc IS NOT NULL AND published_at IS NOT NULL))
);
CREATE INDEX config_versions_time_idx ON config_versions (env_id, published_at) WHERE status = 'published';
CREATE INDEX config_versions_sched_idx ON config_versions (scheduled_at) WHERE status = 'scheduled';

CREATE FUNCTION forbid_published_mutation() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'published' THEN
    RAISE EXCEPTION 'config version % is published and immutable', OLD.version;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER config_versions_immutable
  BEFORE UPDATE OR DELETE ON config_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_published_mutation();

CREATE TABLE layers (
  env_id      int NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  key         text NOT NULL,
  salt        text NOT NULL,
  description text,
  PRIMARY KEY (env_id, key)
);

CREATE TABLE metrics (
  env_id      int NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  key         text NOT NULL,
  type        text NOT NULL CHECK (type IN ('conversion', 'count', 'mean')),
  event_key   text NOT NULL,
  description text,
  PRIMARY KEY (env_id, key)
);

-- Experiment metadata. The evaluation-relevant part (weights, layer range) is copied into the
-- config document when the experiment starts, so it is versioned like everything else.
CREATE TABLE experiments (
  env_id            int NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  key               text NOT NULL,
  flag_key          text NOT NULL,
  layer_key         text,
  unit              text NOT NULL CHECK (unit IN ('user', 'org', 'device')),
  variants          jsonb NOT NULL,
  allocation        int NOT NULL CHECK (allocation BETWEEN 1 AND 10000),
  primary_metric    text NOT NULL,
  secondary_metrics text[] NOT NULL DEFAULT '{}',
  mde               double precision NOT NULL DEFAULT 0.05,
  alpha             double precision NOT NULL DEFAULT 0.05,
  power             double precision NOT NULL DEFAULT 0.8,
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'stopped')),
  started_at        timestamptz,
  stopped_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (env_id, key)
);

-- Conversion and custom events. id is the client-generated event id => idempotent inserts.
CREATE TABLE events (
  id          uuid PRIMARY KEY,
  env_id      int NOT NULL,
  type        text NOT NULL,
  event_key   text NOT NULL,
  user_key    text NOT NULL,
  org_key     text,
  device_key  text,
  value       double precision,
  ts          timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_user_idx ON events (env_id, event_key, user_key, ts);
CREATE INDEX events_org_idx ON events (env_id, event_key, org_key, ts) WHERE org_key IS NOT NULL;
CREATE INDEX events_device_idx ON events (env_id, event_key, device_key, ts) WHERE device_key IS NOT NULL;

-- One row per (experiment, unit): the unique key IS the exposure deduplication.
CREATE TABLE exposures (
  env_id          int NOT NULL,
  experiment_key  text NOT NULL,
  unit_key        text NOT NULL,
  variation       text NOT NULL,
  flag_key        text NOT NULL,
  config_version  int,
  first_ts        timestamptz NOT NULL,
  PRIMARY KEY (env_id, experiment_key, unit_key)
);
CREATE INDEX exposures_unit_idx ON exposures (env_id, unit_key);

-- Latest known attributes per user: the sample population for the change-impact simulator.
CREATE TABLE contexts (
  env_id      int NOT NULL,
  user_key    text NOT NULL,
  attributes  jsonb NOT NULL,
  last_seen   timestamptz NOT NULL,
  PRIMARY KEY (env_id, user_key)
);
CREATE INDEX contexts_recent_idx ON contexts (env_id, last_seen DESC);

-- Per-experiment, per-metric, per-variant aggregates maintained by the rollup job.
CREATE TABLE experiment_rollups (
  env_id          int NOT NULL,
  experiment_key  text NOT NULL,
  metric_key      text NOT NULL,
  variation       text NOT NULL,
  units           bigint NOT NULL,
  total           double precision NOT NULL,
  total_sq        double precision NOT NULL,
  converters      bigint NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (env_id, experiment_key, metric_key, variation)
);

-- Feature C: every SDK evaluation sample that the reference engine disagrees with.
CREATE TABLE drift_incidents (
  id               bigserial PRIMARY KEY,
  env_id           int NOT NULL,
  flag_key         text NOT NULL,
  config_version   int NOT NULL,
  sdk              text NOT NULL,
  context          jsonb NOT NULL,
  sdk_variation    text,
  server_variation text,
  sdk_bucket       int,
  server_bucket    int,
  detected_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE drift_checks (
  env_id   int PRIMARY KEY,
  checked  bigint NOT NULL DEFAULT 0,
  mismatched bigint NOT NULL DEFAULT 0
);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  project_id  int,
  env_id      int,
  actor       text NOT NULL,
  action      text NOT NULL,
  target      text,
  details     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_env_idx ON audit_log (env_id, created_at DESC);
