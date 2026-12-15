-- Shared across isolated test schemas. Missing pgvector must fail migration.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

CREATE TABLE IF NOT EXISTS media_staging (
 tenant_id uuid REFERENCES tenants, upload_id uuid DEFAULT gen_random_uuid(),
 operation_id text NOT NULL, fingerprint text NOT NULL, actor_id text NOT NULL, connection_id text NOT NULL,
 sha256 text NOT NULL, mime text NOT NULL, size integer NOT NULL, expires_at timestamptz NOT NULL,
 attached_to uuid, PRIMARY KEY(tenant_id,upload_id), UNIQUE(tenant_id,operation_id)
);
CREATE TABLE IF NOT EXISTS source_originals (
 tenant_id uuid REFERENCES tenants, source_id text NOT NULL, source_version text NOT NULL,
 entity_id uuid NOT NULL, digest text NOT NULL, original jsonb NOT NULL,
 actor_id text NOT NULL, connection_id text NOT NULL, created_at timestamptz DEFAULT now(),
 PRIMARY KEY(tenant_id,source_id,source_version),
 FOREIGN KEY(tenant_id,entity_id) REFERENCES entities
);
CREATE TABLE IF NOT EXISTS source_documents (
 tenant_id uuid, entity_id uuid, revision bigint NOT NULL, kind text NOT NULL,
 source_id text, parent_id uuid, ordinal integer, source_ids uuid[] NOT NULL DEFAULT '{}',
 stream_revision bigint, digest text, mime text, item jsonb NOT NULL, active boolean NOT NULL DEFAULT true,
 generation uuid NOT NULL DEFAULT gen_random_uuid(), candy_asset jsonb,
 searchable text NOT NULL, terms tsvector GENERATED ALWAYS AS (to_tsvector('simple',searchable)) STORED,
 PRIMARY KEY(tenant_id,entity_id), UNIQUE(tenant_id,source_id),
 FOREIGN KEY(tenant_id,entity_id) REFERENCES entities,
 FOREIGN KEY(tenant_id,parent_id) REFERENCES entities
);
CREATE INDEX IF NOT EXISTS source_children ON source_documents(tenant_id,parent_id,ordinal);
CREATE INDEX IF NOT EXISTS source_lexical ON source_documents USING gin(terms) WHERE active;
CREATE TABLE IF NOT EXISTS source_vectors (
 tenant_id uuid, entity_id uuid, generation uuid NOT NULL, model text NOT NULL, version text NOT NULL,
 dimensions integer NOT NULL, gemma public.halfvec(512), bge public.halfvec(1024),
 PRIMARY KEY(tenant_id,entity_id,model,version,dimensions),
 FOREIGN KEY(tenant_id,entity_id) REFERENCES source_documents,
 CHECK ((dimensions=512 AND gemma IS NOT NULL AND bge IS NULL) OR
        (dimensions=1024 AND gemma IS NULL AND bge IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS source_gemma_cosine ON source_vectors USING hnsw(gemma public.halfvec_cosine_ops);
CREATE INDEX IF NOT EXISTS source_bge_cosine ON source_vectors USING hnsw(bge public.halfvec_cosine_ops);
CREATE TABLE IF NOT EXISTS source_jobs (
 tenant_id uuid, job_id uuid DEFAULT gen_random_uuid(), entity_id uuid NOT NULL, generation uuid NOT NULL,
 kind text NOT NULL, actor_id text NOT NULL, connection_id text NOT NULL, epoch bigint NOT NULL,
 state text NOT NULL DEFAULT 'pending', created_at timestamptz DEFAULT now(), started_at timestamptz,
 model text, policy_revision bigint, reserved bigint, document_revision bigint,
 PRIMARY KEY(tenant_id,job_id), FOREIGN KEY(tenant_id,entity_id) REFERENCES entities
);
CREATE INDEX IF NOT EXISTS jobs_by_entity ON source_jobs(tenant_id,entity_id,state);
CREATE TABLE IF NOT EXISTS visual_cache (
 tenant_id uuid REFERENCES tenants, digest text, claim uuid, expires_at timestamptz, facts jsonb,
 PRIMARY KEY(tenant_id,digest)
);
-- Managed data is delivered through a lineage-authorized projection. Generic
-- sync carries invalidations only, including when a client requests lazy data.
CREATE TABLE IF NOT EXISTS managed_trait_schemas (
 tenant_id uuid, trait_name text, PRIMARY KEY(tenant_id,trait_name),
 FOREIGN KEY(tenant_id,trait_name) REFERENCES trait_schemas
);
CREATE OR REPLACE VIEW graph_sync_records AS
SELECT r.tenant_id,r.entity_id,r.kind,r.key,r.revision,r.secret,r.policy,r.deps,
 CASE WHEN m.trait_name IS NULL THEN r.payload
 ELSE jsonb_set(r.payload,'{data}','{}'::jsonb) END AS payload,r.is_secret
FROM structured_sync_records r LEFT JOIN managed_trait_schemas m
 ON r.kind='trait' AND m.tenant_id=r.tenant_id AND m.trait_name=r.payload->>'trait_name'
UNION ALL
SELECT s.tenant_id,s.entity_id,'text_stream','text/'||s.entity_id,s.projected_revision,
 e.is_secret,e.sync_policy,ARRAY[s.entity_id],'{}'::jsonb,e.is_secret
FROM entity_text_streams s JOIN entities e USING(tenant_id,entity_id)
WHERE e.deleted_at IS NULL AND s.projected_revision>0;
