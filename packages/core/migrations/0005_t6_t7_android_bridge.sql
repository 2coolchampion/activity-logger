CREATE TABLE android_journal_authority (
  tenant_id uuid REFERENCES tenants ON DELETE RESTRICT,
  journal text,
  authority text NOT NULL DEFAULT 'd1' CHECK (authority IN ('d1','fenced','postgres')),
  transition_generation bigint NOT NULL DEFAULT 0 CHECK (transition_generation >= 0),
  publication_pending boolean NOT NULL DEFAULT false,
  fenced_from text CHECK (fenced_from IN ('d1','postgres')),
  fenced_at timestamptz,
  cutover_at timestamptz,
  reconciled_at timestamptz,
  reconciled_digest text,
  reconciliation_required boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT false,
  floor_sequence bigint,
  floor_cursor text,
  -- Private control plane. Includes installation hashes, approval snapshots and revocations.
  control jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id,journal),
  CHECK ((authority='fenced') = (fenced_from IS NOT NULL)),
  CHECK ((floor_cursor IS NULL) = (floor_sequence IS NULL))
);

CREATE TABLE android_import_checkpoints (
  tenant_id uuid, journal text,
  source_digest text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('notes','receipts','verify','complete')),
  processed bigint NOT NULL DEFAULT 0,
  cursor text,
  last_verified_digest text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,journal),
  FOREIGN KEY (tenant_id,journal) REFERENCES android_journal_authority
);

CREATE TABLE android_notes (
  tenant_id uuid, journal text, note_id text CHECK (note_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  entity_id uuid NOT NULL,
  synced_revision bigint NOT NULL CHECK (synced_revision > 0),
  created_at_ms bigint, edited_at_ms bigint, capture_zone text,
  unknown_date boolean GENERATED ALWAYS AS (created_at_ms IS NULL) STORED,
  unknown_edit_date boolean GENERATED ALWAYS AS (edited_at_ms IS NULL) STORED,
  format_json text NOT NULL,
  edit_history jsonb NOT NULL,
  provenance jsonb NOT NULL,
  retired_at timestamptz,
  deleted_revision bigint,
  PRIMARY KEY (tenant_id,journal,note_id),
  UNIQUE (tenant_id,entity_id),
  UNIQUE (tenant_id,journal,note_id,entity_id),
  FOREIGN KEY (tenant_id,entity_id) REFERENCES entities,
  FOREIGN KEY (tenant_id,journal) REFERENCES android_journal_authority,
  CHECK ((retired_at IS NULL) = (deleted_revision IS NULL)),
  CHECK (deleted_revision IS NULL OR deleted_revision=synced_revision)
);
CREATE INDEX android_capture ON android_notes(tenant_id,journal,capture_zone,created_at_ms)
  WHERE retired_at IS NULL;

CREATE FUNCTION android_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Immutable journal record';
END $$;
CREATE TRIGGER android_retired BEFORE UPDATE OR DELETE ON android_notes
  FOR EACH ROW WHEN (OLD.retired_at IS NOT NULL) EXECUTE FUNCTION android_immutable();

CREATE TABLE android_batch_receipts (
  tenant_id uuid, journal text,
  kind text CHECK (kind IN ('operation','batch')),
  receipt_id text, sequence bigint NOT NULL,
  cursor text,
  payload jsonb NOT NULL,
  PRIMARY KEY (tenant_id,journal,kind,receipt_id),
  UNIQUE (tenant_id,journal,kind,sequence),
  UNIQUE (tenant_id,journal,cursor),
  FOREIGN KEY (tenant_id,journal) REFERENCES android_journal_authority
);
CREATE TRIGGER android_keep_receipt BEFORE UPDATE OR DELETE ON android_batch_receipts
  FOR EACH ROW EXECUTE FUNCTION android_immutable();

-- Retention advances the floor, leaving old cursors recognizable via the receipts.
CREATE TABLE android_change_feed (
  tenant_id uuid, journal text, sequence bigint,
  cursor text NOT NULL, entity_id uuid NOT NULL, note_id text NOT NULL,
  revision bigint NOT NULL, change_kind text NOT NULL, payload jsonb NOT NULL,
  created_at_ms bigint, edited_at_ms bigint, accepted_at_ms bigint,
  connection_id text, client_name text, label text,
  PRIMARY KEY (tenant_id,journal,sequence),
  UNIQUE (tenant_id,journal,cursor),
  UNIQUE (tenant_id,journal,note_id,revision),
  FOREIGN KEY (tenant_id,journal,note_id,entity_id) REFERENCES android_notes(tenant_id,journal,note_id,entity_id)
);
CREATE TRIGGER android_keep_feed BEFORE UPDATE OR DELETE ON android_change_feed
  FOR EACH ROW EXECUTE FUNCTION android_immutable();

-- Imported notes and promoted children stay private until publication.
CREATE VIEW android_hidden_entities AS
WITH RECURSIVE hidden(tenant_id,entity_id) AS (
  SELECT n.tenant_id,n.entity_id FROM android_notes n
  JOIN android_journal_authority a USING(tenant_id,journal)
  WHERE NOT a.active OR a.authority<>'postgres' OR a.publication_pending OR n.retired_at IS NOT NULL
  UNION
  SELECT m.tenant_id,m.span_entity_id FROM entity_text_spans m JOIN hidden h USING(tenant_id,entity_id)
)
SELECT * FROM hidden;

-- Force a fresh snapshot across a change of writer, even for filtered pulls.
-- A single invalidation covers the journal's notes, Span children and incident edges.
CREATE FUNCTION android_invalidate_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH advanced AS (
    UPDATE tenant_sync_state SET last_seq=last_seq+1,updated_at=now()
    WHERE tenant_id=NEW.tenant_id RETURNING last_seq
  )
  INSERT INTO sync_log(tenant_id,seq,record_kind,record_key,op_kind,revision,sync_policy,payload_jsonb,
    actor_id,connection_id,dependency_ids,was_public,refresh_snapshot)
  SELECT NEW.tenant_id,last_seq,'tombstone','android/authority','delete',last_seq,'eager','{}',
    'android-bridge','android','{}',false,true FROM advanced;
  RETURN NEW;
END $$;
CREATE TRIGGER android_visibility_change AFTER UPDATE ON android_journal_authority
  FOR EACH ROW WHEN ((OLD.authority='postgres' AND OLD.active AND NOT OLD.publication_pending)
    IS DISTINCT FROM (NEW.authority='postgres' AND NEW.active AND NOT NEW.publication_pending))
  EXECUTE FUNCTION android_invalidate_sync();
