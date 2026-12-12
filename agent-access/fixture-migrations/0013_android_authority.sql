-- Durable routing survives removing the Hyperdrive binding or changing a deploy flag.
CREATE TABLE android_route (
  journal TEXT PRIMARY KEY REFERENCES synced_fixture_journals(journal),
  tenant_id TEXT NOT NULL,
  authority TEXT NOT NULL CHECK (authority IN ('fenced','postgres','d1'))
);
