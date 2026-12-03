-- +goose Up
-- The write-only secret store (#571, T11 §4.7, T18-019, T18-020): per-organisation data keys
-- wrapped by the KEK, and secret values sealed with AES-256-GCM under AAD bound to org, owner
-- table, owner row and field. New, empty tables: no backfill and no lock on an existing table
-- (T11-012, T11-013). secrets has no foreign key to its owner table (contact points, #572).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
CREATE TABLE data_keys (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  wrapped_dek bytea NOT NULL CHECK (octet_length(wrapped_dek) = 60),
  kek_ref text NOT NULL CHECK (kek_ref ~ '^file#[0-9a-f]{16}$'),   -- relaxed when KMS providers land
  created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz,
  PRIMARY KEY (org_id, id));
-- One active DEK per organisation: serialises concurrent first use and rotation.
CREATE UNIQUE INDEX data_keys_active ON data_keys (org_id) WHERE retired_at IS NULL;
CREATE TABLE secrets (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('inline','vault','aws_sm','gcp_sm','azure_kv')),
  owner_table text NOT NULL CHECK (owner_table IN ('contact_points')),
  owner_id uuid NOT NULL,
  field text NOT NULL CHECK (field ~ '^[a-z0-9][a-z0-9_.-]{0,99}$'),
  ciphertext bytea CHECK (octet_length(ciphertext) BETWEEN 17 AND 16400),
  nonce bytea CHECK (octet_length(nonce) = 12), dek_id uuid, ref text,
  aad text NOT NULL, last4 text CHECK (char_length(last4) BETWEEN 1 AND 4),
  rotated_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'inline') = (ciphertext IS NOT NULL AND nonce IS NOT NULL AND dek_id IS NOT NULL)),
  CHECK ((kind = 'inline') = (ref IS NULL)),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, owner_table, owner_id, field),
  FOREIGN KEY (org_id, dek_id) REFERENCES data_keys (org_id, id));
CREATE INDEX secrets_dek ON secrets (org_id, dek_id);

-- RLS template (T11-003)
ALTER TABLE data_keys ENABLE ROW LEVEL SECURITY;  ALTER TABLE data_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON data_keys USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE secrets ENABLE ROW LEVEL SECURITY;  ALTER TABLE secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON secrets USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON secrets TO pulsus_app;   -- hard delete (T11 §4.0)
GRANT SELECT, INSERT, UPDATE ON data_keys TO pulsus_app;         -- retired, never deleted here
