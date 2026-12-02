-- +goose Up
-- The alert rule store (#524 Part A, T11 §4.6, T16 §4.17): rules versioned like boards, and the
-- derived rows of their links to board panels. New, empty tables: no backfill and no lock on an
-- existing table (T11-012, T11-013). Part A writes every link row 'unverified'; #579 fills the
-- state columns. The (shard, org_id) index and rules_for_eval() come with the evaluator loop.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
CREATE TABLE alert_rules (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  uid text NOT NULL CHECK (uid ~ '^[a-z0-9-]{1,40}$'), folder_id uuid NOT NULL,
  owner_team_id uuid, owner_sa_id uuid NOT NULL,   -- team null until T10; SA = local principal (D12)
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('threshold','sloBurn','entityTemplate','anomaly','absence','journey','composite')),
  head_version bigint NOT NULL CHECK (head_version >= 1), etag bigint NOT NULL CHECK (etag >= 1),
  paused boolean NOT NULL DEFAULT false, managed_by text,
  -- shard is bounded to 0-255 by its CHECK (T16 §4.2.1): smallint cannot overflow.
  -- squawk-ignore prefer-bigint-over-smallint
  shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 255),
  last_eval_at timestamptz, last_eval_status text, deleted_at timestamptz,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid),
  FOREIGN KEY (org_id, folder_id) REFERENCES folders (org_id, id));
CREATE TABLE alert_rule_versions (org_id uuid NOT NULL, rule_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1), spec jsonb NOT NULL,
  schema_version bigint NOT NULL CHECK (schema_version >= 1),
  content_hash bytea NOT NULL CHECK (octet_length(content_hash) = 32),
  author_kind text NOT NULL CHECK (author_kind IN ('local','user','service_account')), author_id uuid,
  source text NOT NULL CHECK (source IN ('ui','api','git','terraform','import','ai','restore','provisioning')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, rule_id, version), FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id));
CREATE TABLE alert_rule_links (org_id uuid NOT NULL, rule_id uuid NOT NULL,
  board_uid text NOT NULL CHECK (board_uid ~ '^[a-z0-9-]{1,40}$'),
  panel_id text NOT NULL CHECK (panel_id ~ '^[a-z0-9-]{1,40}$'),
  refs text[] NOT NULL CHECK (cardinality(refs) BETWEEN 1 AND 4), origin boolean NOT NULL,
  source_board_version bigint NOT NULL CHECK (source_board_version >= 1),
  source_query_hash bytea NOT NULL CHECK (octet_length(source_query_hash) = 32),
  rule_query_hash bytea NOT NULL CHECK (octet_length(rule_query_hash) = 32),
  -- #579 fills the next five columns; Part A writes 'unverified' and NULLs
  panel_query_hash bytea CHECK (octet_length(panel_query_hash) = 32),
  link_state text NOT NULL DEFAULT 'unverified' CHECK (link_state IN ('unverified','inSync','drifted','unlinked')),
  drift text CHECK (drift IN ('panel','rule','both')),
  unlinked_reason text CHECK (unlinked_reason IN ('boardDeleted','panelRemoved','refRemoved','boardMissing')),
  checked_at timestamptz,
  CHECK ((link_state = 'drifted') = (drift IS NOT NULL)),
  CHECK ((link_state = 'unlinked') = (unlinked_reason IS NOT NULL)),
  CHECK ((link_state IN ('inSync','drifted')) = (panel_query_hash IS NOT NULL)),
  CHECK ((link_state = 'unverified') = (checked_at IS NULL)),
  PRIMARY KEY (org_id, rule_id, board_uid, panel_id),
  FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id));
CREATE INDEX alert_rule_links_board ON alert_rule_links (org_id, board_uid);
CREATE INDEX alert_rule_links_state ON alert_rule_links (org_id, link_state) WHERE link_state <> 'inSync';

-- RLS template (T11-003)
ALTER TABLE alert_rules ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_rules USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_rule_versions ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_rule_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_rule_versions USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_rule_links ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_rule_links FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_rule_links USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE ON alert_rules TO pulsus_app;               -- soft delete only
GRANT SELECT, INSERT ON alert_rule_versions TO pulsus_app;               -- T11-006
GRANT SELECT, INSERT, UPDATE, DELETE ON alert_rule_links TO pulsus_app;  -- derived rows
