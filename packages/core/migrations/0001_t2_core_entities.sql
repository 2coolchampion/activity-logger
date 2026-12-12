CREATE TABLE IF NOT EXISTS tenants (
  tenant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_hash text NOT NULL UNIQUE,
  worker_owner boolean UNIQUE CHECK (worker_owner),
  credential_epoch bigint NOT NULL DEFAULT 1 CHECK (credential_epoch >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS entities (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE RESTRICT,
  entity_id uuid NOT NULL DEFAULT gen_random_uuid(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  is_secret boolean NOT NULL DEFAULT false,
  sync_policy text NOT NULL DEFAULT 'eager' CHECK (sync_policy IN ('eager','lazy')),
  verified_at timestamptz,
  stale_after timestamptz,
  source_sensor_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (tenant_id, entity_id)
);
CREATE INDEX IF NOT EXISTS entities_changed ON entities (tenant_id, updated_at, entity_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS entities_stale ON entities (tenant_id, stale_after) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS action_operations (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE RESTRICT,
  operation_id text NOT NULL,
  action_name text NOT NULL,
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  actor_id text NOT NULL,
  connection_id text NOT NULL,
  client_name text NOT NULL,
  connection_label text NOT NULL,
  transport text NOT NULL CHECK (transport IN ('ui','cli','http','mcp')),
  entity_id uuid,
  result_revision bigint,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, operation_id)
);

CREATE TABLE IF NOT EXISTS connection_policies (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE RESTRICT,
  connection_id text NOT NULL,
  owner_hash text NOT NULL,
  credential_epoch bigint NOT NULL,
  scopes text[] NOT NULL,
  excluded_entity_ids uuid[] NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, connection_id),
  CHECK (NOT ('graph:read-secret' = ANY(scopes)) OR 'graph:read' = ANY(scopes))
);
