ALTER TABLE sync_log DROP CONSTRAINT IF EXISTS sync_log_record_kind_check;
ALTER TABLE sync_log ADD CONSTRAINT sync_log_record_kind_check
  CHECK (record_kind IN ('entity','trait','edge','schema','tombstone','text_stream'));

CREATE TABLE entity_text_streams (
  tenant_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  engine text NOT NULL DEFAULT 'loro',
  accepted_revision bigint NOT NULL DEFAULT 0 CHECK (accepted_revision >= 0),
  projected_revision bigint NOT NULL DEFAULT 0 CHECK (projected_revision >= 0),
  projection_status text NOT NULL DEFAULT 'ready' CHECK (projection_status IN ('ready','pending','error')),
  pending_operation_id text,
  pending_snapshot_hash bytea,
  projection_digest text,
  plain_text text NOT NULL DEFAULT '',
  snapshot_bytes bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_id),
  FOREIGN KEY (tenant_id, entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT
);

CREATE TABLE entity_text_spans (
  tenant_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  span_id text NOT NULL,
  span_entity_id uuid NOT NULL,
  edge_id uuid,
  sort_order integer NOT NULL,
  start_utf16 integer NOT NULL CHECK (start_utf16 >= 0),
  end_utf16 integer NOT NULL CHECK (end_utf16 >= start_utf16),
  start_unicode integer NOT NULL CHECK (start_unicode >= 0),
  end_unicode integer NOT NULL CHECK (end_unicode >= start_unicode),
  is_secret boolean NOT NULL DEFAULT false,
  label_redacted boolean NOT NULL DEFAULT false,
  label text NOT NULL DEFAULT '',
  anchor_json jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_id, span_id),
  FOREIGN KEY (tenant_id, entity_id) REFERENCES entity_text_streams(tenant_id, entity_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, span_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, edge_id) REFERENCES edges(tenant_id, edge_id) ON DELETE SET NULL (edge_id)
);
CREATE INDEX text_span_entity ON entity_text_spans (tenant_id, span_entity_id);
CREATE INDEX text_span_ranges ON entity_text_spans (tenant_id, entity_id, start_utf16, end_utf16, span_id);

-- A missing or altered marker must never turn protected text into plaintext.
-- Hash only persisted projection fields, independent of live graph policy.
CREATE VIEW text_projection_integrity AS
SELECT s.tenant_id, s.entity_id,
  encode(sha256(convert_to(jsonb_build_array(encode(sha256(s.snapshot_bytes), 'hex'), s.plain_text, s.projected_revision, (
    SELECT jsonb_agg(jsonb_build_array(m.span_id, m.span_entity_id, m.start_utf16,
      m.end_utf16, m.start_unicode, m.end_unicode, m.label, m.is_secret, m.label_redacted)
      ORDER BY m.span_id COLLATE "C")
    FROM entity_text_spans m WHERE m.tenant_id=s.tenant_id AND m.entity_id=s.entity_id
  ))::text, 'UTF8')), 'hex') AS digest
FROM entity_text_streams s;

CREATE TABLE text_stream_commits (
  tenant_id uuid NOT NULL,
  entity_id uuid NOT NULL,
  operation_id text NOT NULL,
  revision bigint NOT NULL,
  span_id text,
  span_entity_id uuid,
  edge_id uuid,
  response_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, operation_id, entity_id),
  UNIQUE (tenant_id, entity_id, revision),
  -- Visibility commits precede the graph receipt in the same transaction.
  FOREIGN KEY (tenant_id, operation_id) REFERENCES action_operations(tenant_id, operation_id)
    DEFERRABLE INITIALLY DEFERRED
);

-- Include first reservations without a commit and commits whose projection
-- has disappeared. Neither can be treated as an empty stream.
CREATE VIEW text_projection_state AS
WITH streams AS (
  SELECT tenant_id,entity_id,revision FROM text_stream_commits
  UNION ALL
  SELECT tenant_id,entity_id,NULL::bigint FROM entity_text_streams
), expected AS (
  SELECT tenant_id,entity_id,max(revision) AS revision
  FROM streams GROUP BY tenant_id,entity_id
)
SELECT c.tenant_id,c.entity_id,s.accepted_revision,s.projected_revision,s.projection_status,
  s.projection_digest=i.digest AND s.projected_revision=c.revision AS intact
FROM expected c
LEFT JOIN entity_text_streams s USING(tenant_id,entity_id)
LEFT JOIN text_projection_integrity i USING(tenant_id,entity_id);

-- The log carries only an invalidation key. Replay always resolves today's
-- projection, even for a page preceding the first secret promotion.
ALTER VIEW graph_sync_records RENAME TO structured_sync_records;
CREATE VIEW graph_sync_records AS
SELECT * FROM structured_sync_records
UNION ALL
SELECT s.tenant_id,s.entity_id,'text_stream','text/'||s.entity_id,s.projected_revision,
  e.is_secret,e.sync_policy,ARRAY[s.entity_id],'{}'::jsonb,e.is_secret
FROM entity_text_streams s JOIN entities e USING(tenant_id,entity_id)
WHERE e.deleted_at IS NULL AND s.projected_revision>0;
