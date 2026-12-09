-- +goose Up
-- The author name of a rule version (#530 §3.7, T11 §4.6): the display name of the principal who
-- wrote the version, as it was then, so the version list names a board editor who detached a rule
-- (ALR-104 AC3). NULL for the local principal, the server and every older row; names are never
-- rewritten. Metadata only (T11-012): one nullable column and a CHECK added NOT VALID (no scan
-- under this transaction's locks), enforced on new writes at once; `migrate` validates it
-- afterwards in its own transaction (SHARE UPDATE EXCLUSIVE). A schema-22 binary ignores the
-- column, so a rollback is safe; the reverse drops the constraint and the column. Audit rows are
-- unchanged (the T11-017 chain).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';
ALTER TABLE alert_rule_versions ADD COLUMN author_name text;
ALTER TABLE alert_rule_versions ADD CONSTRAINT alert_rule_versions_author_name_len
  CHECK (author_name IS NULL OR char_length(author_name) BETWEEN 1 AND 200) NOT VALID;
