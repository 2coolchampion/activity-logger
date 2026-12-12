CREATE TABLE tenant_sync_state (
  tenant_id uuid PRIMARY KEY REFERENCES tenants ON DELETE RESTRICT,
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  compaction_floor_seq bigint NOT NULL DEFAULT 0 CHECK (compaction_floor_seq BETWEEN 0 AND last_seq),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sync_log (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE RESTRICT,
  seq bigint NOT NULL CHECK (seq >= 1),
  entity_id uuid,
  record_kind text NOT NULL CHECK (record_kind IN ('entity','trait','edge','schema','tombstone')),
  record_key text NOT NULL,
  op_kind text NOT NULL CHECK (op_kind IN ('upsert','delete','schema_apply','schema_rollback')),
  revision bigint NOT NULL CHECK (revision >= 1),
  is_secret boolean NOT NULL DEFAULT false,
  sync_policy text NOT NULL DEFAULT 'eager' CHECK (sync_policy IN ('eager','lazy')),
  payload_jsonb jsonb NOT NULL,
  actor_id text NOT NULL,
  connection_id text NOT NULL,
  operation_id text,
  committed_at timestamptz NOT NULL DEFAULT now(),
  dependency_ids uuid[] NOT NULL,
  was_public boolean NOT NULL,
  refresh_snapshot boolean NOT NULL,
  PRIMARY KEY (tenant_id, seq)
);
CREATE INDEX sync_entity_history ON sync_log (tenant_id, entity_id, seq);
ALTER TABLE action_operations ADD COLUMN sync_seq bigint;

-- Retain revision high water marks across deletion and log compaction.
CREATE TABLE deleted_graph_keys (
  tenant_id uuid NOT NULL REFERENCES tenants ON DELETE RESTRICT,
  record_key text NOT NULL,
  revision bigint NOT NULL,
  PRIMARY KEY (tenant_id, record_key)
);

-- One projection for the log, bootstrap and conflict recovery. An absent or
-- deleted endpoint (including the scope) makes the entire record invisible.
CREATE VIEW graph_sync_records AS
WITH records(tenant_id, entity_id, kind, key, revision, secret, policy, deps, payload) AS (
  SELECT tenant_id, entity_id, 'entity', entity_id::text, revision, is_secret, sync_policy,
    ARRAY[entity_id], to_jsonb(e)-'tenant_id'-'deleted_at'
  FROM entities e WHERE deleted_at IS NULL
  UNION ALL
  SELECT t.tenant_id, entity_id, 'trait', entity_id||'/'||trait_name||'/'||scope_key, t.revision,
    t.is_secret, effective.policy, array_remove(ARRAY[entity_id,scope_entity_id],NULL),
    (to_jsonb(t)-'tenant_id'-'scope_key'-'scope_kind'-'scope_entity_id'-'data_jsonb') ||
    jsonb_build_object('data',data_jsonb,'scope',scope_key,'sync_policy',effective.policy)
  FROM traits t JOIN trait_schemas s USING(tenant_id,trait_name)
  JOIN entities parent USING(tenant_id,entity_id)
  CROSS JOIN LATERAL (SELECT CASE WHEN parent.sync_policy='lazy' THEN 'lazy' ELSE s.sync_policy END AS policy) effective
  UNION ALL
  SELECT tenant_id, source_id, 'edge', source_id||'/'||target_id||'/'||relation_type||'/'||scope_id,
    revision,is_secret,'eager',array_remove(ARRAY[source_id,target_id,scope_entity_id],NULL),
    (to_jsonb(l)-'tenant_id'-'scope_id'-'scope_entity_id'-'props_jsonb') ||
    jsonb_build_object('props',props_jsonb,'scope',scope_id)
  FROM edges l
  UNION ALL
  SELECT tenant_id, container_id, 'edge', container_id||'/slot/'||slot_key||'/'||scope_id,
    revision,is_secret,'eager',array_remove(ARRAY[container_id,target_entity_id,scope_entity_id],NULL),
    (to_jsonb(r)-'tenant_id'-'scope_id'-'scope_entity_id'-'query_spec_jsonb') ||
    jsonb_build_object('query_spec',query_spec_jsonb,'scope',scope_id)
  FROM resolver_slots r
  UNION ALL
  SELECT s.tenant_id,NULL,'schema','schema/'||trait_name,active_version,false,s.sync_policy,ARRAY[]::uuid[],
    jsonb_build_object('trait_name',trait_name,'active_version',active_version,'schema',schema_jsonb,
      'sync_policy',s.sync_policy,'description',description)
  FROM trait_schemas s JOIN trait_schema_versions v USING(tenant_id,trait_name)
  WHERE v.version=s.active_version
)
SELECT r.*, (secret OR endpoints.protected) AS is_secret
FROM records r CROSS JOIN LATERAL (
  SELECT coalesce(bool_or(e.is_secret),false) AS protected, count(e.entity_id) AS present
  FROM unnest(r.deps) id LEFT JOIN entities e
  ON e.tenant_id=r.tenant_id AND e.entity_id=id AND e.deleted_at IS NULL
) endpoints WHERE endpoints.present=cardinality(r.deps);
