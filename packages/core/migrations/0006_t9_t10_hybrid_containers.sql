CREATE TABLE consumer_invalidations (
  tenant_id uuid NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
  consumer_entity_id uuid NOT NULL,
  target_entity_id uuid NOT NULL,
  source_container_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('container_retired', 'invalidate_everywhere')),
  operation_id text NOT NULL,
  is_secret boolean NOT NULL,
  scope_entity_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, consumer_entity_id, target_entity_id),
  FOREIGN KEY (tenant_id, consumer_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, target_entity_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, source_container_id) REFERENCES entities(tenant_id, entity_id) ON DELETE RESTRICT
);
CREATE INDEX invalidations_by_target ON consumer_invalidations (tenant_id, target_entity_id, consumer_entity_id);
CREATE INDEX slots_by_target ON resolver_slots (tenant_id, target_entity_id, container_id);
