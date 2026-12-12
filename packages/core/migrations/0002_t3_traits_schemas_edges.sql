CREATE TABLE IF NOT EXISTS trait_schema_versions (
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  trait_name text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  schema_jsonb jsonb NOT NULL,
  sync_policy text NOT NULL DEFAULT 'eager' CHECK (sync_policy IN ('eager', 'lazy')),
  description text,
  actor_id text NOT NULL,
  connection_id text NOT NULL,
  client_name text NOT NULL,
  connection_label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, trait_name, version)
);

CREATE TABLE IF NOT EXISTS trait_schemas (
  tenant_id uuid NOT NULL,
  trait_name text NOT NULL,
  active_version integer NOT NULL,
  sync_policy text NOT NULL DEFAULT 'eager' CHECK (sync_policy IN ('eager', 'lazy')),
  updated_by_actor_id text NOT NULL,
  updated_by_connection_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, trait_name),
  FOREIGN KEY (tenant_id, trait_name, active_version)
    REFERENCES trait_schema_versions(tenant_id, trait_name, version) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS trait_schema_audit (
  audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  trait_name text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('apply', 'rollback')),
  from_version integer,
  to_version integer NOT NULL,
  actor_id text NOT NULL,
  connection_id text NOT NULL,
  client_name text NOT NULL,
  connection_label text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trait_schema_audit_recent ON trait_schema_audit (tenant_id, trait_name, created_at DESC);

CREATE TABLE IF NOT EXISTS traits (
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  entity_id uuid NOT NULL,
  trait_name text NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('global', 'entity', 'client')),
  scope_key text NOT NULL,
  scope_entity_id uuid,
  schema_version integer NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  data_jsonb jsonb NOT NULL,
  is_secret boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  stale_after timestamptz,
  source_sensor_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_id, trait_name, scope_key),
  FOREIGN KEY (tenant_id, entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, scope_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, trait_name, schema_version)
    REFERENCES trait_schema_versions(tenant_id, trait_name, version) ON DELETE RESTRICT,
  CHECK (
    (scope_kind = 'global' AND scope_key = 'global' AND scope_entity_id IS NULL) OR
    (scope_kind = 'entity' AND scope_entity_id IS NOT NULL AND scope_key = 'entity:' || scope_entity_id::text) OR
    (scope_kind = 'client' AND scope_entity_id IS NULL AND scope_key ~ '^client:[a-z0-9][a-z0-9_.:-]{0,127}$')
  )
);
CREATE INDEX IF NOT EXISTS traits_tenant_trait_scope ON traits (tenant_id, trait_name, scope_key);
CREATE INDEX IF NOT EXISTS traits_data_gin ON traits USING GIN (data_jsonb);
CREATE INDEX IF NOT EXISTS traits_stale ON traits (tenant_id, stale_after) WHERE stale_after IS NOT NULL;

CREATE TABLE IF NOT EXISTS edges (
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  edge_id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL,
  target_id uuid NOT NULL,
  relation_type text NOT NULL CHECK (relation_type ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  scope_id text NOT NULL DEFAULT 'global',
  scope_entity_id uuid,
  props_jsonb jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  is_secret boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, edge_id),
  UNIQUE (tenant_id, source_id, target_id, relation_type, scope_id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, target_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, scope_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  CHECK (
    (scope_entity_id IS NULL AND (scope_id = 'global' OR scope_id ~ '^client:[a-z0-9][a-z0-9_.:-]{0,127}$')) OR
    (scope_entity_id IS NOT NULL AND scope_id = 'entity:' || scope_entity_id::text)
  )
);
CREATE INDEX IF NOT EXISTS edges_forward_lookup ON edges (tenant_id, source_id, relation_type, scope_id, sort_order, target_id);
CREATE INDEX IF NOT EXISTS edges_reverse_lookup ON edges (tenant_id, target_id, relation_type, source_id);
CREATE INDEX IF NOT EXISTS edges_props_gin ON edges USING GIN (props_jsonb);

CREATE TABLE IF NOT EXISTS resolver_slots (
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  container_id uuid NOT NULL,
  slot_key text NOT NULL CHECK (slot_key ~ '^[a-zA-Z0-9_.:-]{1,128}$'),
  scope_id text NOT NULL DEFAULT 'global',
  scope_entity_id uuid,
  target_entity_id uuid,
  query_spec_jsonb jsonb NOT NULL DEFAULT '{}'::jsonb,
  fallback_text text,
  sort_order integer NOT NULL DEFAULT 0,
  is_secret boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, container_id, slot_key, scope_id),
  FOREIGN KEY (tenant_id, container_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, target_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, scope_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  CHECK (
    (scope_entity_id IS NULL AND (scope_id = 'global' OR scope_id ~ '^client:[a-z0-9][a-z0-9_.:-]{0,127}$')) OR
    (scope_entity_id IS NOT NULL AND scope_id = 'entity:' || scope_entity_id::text)
  )
);

ALTER TABLE action_operations ADD COLUMN IF NOT EXISTS replay_meta jsonb;
