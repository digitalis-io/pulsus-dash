-- +goose Up
-- Where an imported board came from, and the report of its import (#888, SRF-025, T11 §4.3): one row for each
-- version that an import wrote, in the transaction of that version. source_key names the source's board, and
-- source_hash is of its content, so that a second import is recognised. The report is data: it is stored and
-- answered as it was sent, never read; json and not jsonb, which writes 1e-16383 out in full. Expand only (T11-012): one empty table; a schema-48 binary never touches it, and a board it
-- saves has a head past its newest record, which is what an edited board looks like. There is no Down section
-- (T11-012); the reverse drops the table.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE board_imports (org_id uuid NOT NULL, board_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  source_key text NOT NULL CHECK (char_length(source_key) BETWEEN 1 AND 200),
  source_hash bytea NOT NULL CHECK (octet_length(source_hash) = 32),
  source_name text NOT NULL CHECK (char_length(source_name) <= 200),
  converter bigint NOT NULL CHECK (converter >= 1),
  report json NOT NULL CHECK (json_typeof(report) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, board_id, version),
  FOREIGN KEY (org_id, board_id, version) REFERENCES board_versions (org_id, board_id, version));
CREATE INDEX board_imports_key ON board_imports (org_id, source_key);

-- RLS template (T11-003)
ALTER TABLE board_imports ENABLE ROW LEVEL SECURITY;  ALTER TABLE board_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON board_imports USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT ON board_imports TO pulsus_app;      -- immutable, as the versions (T11-006)
