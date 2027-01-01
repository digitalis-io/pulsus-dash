-- +goose Up
-- Saved queries for traces (SRF-083, T11 §4.3): a third language. Expand only (T11-012): every row that is there fits the new check, so it is added
-- NOT VALID, and migrate validates it afterwards without holding anybody up (T11-013). The release before writes the other two languages as it did,
-- and reads one of traces without what its rows are told apart by. There is no Down section (T11-012); the reverse deletes the saved queries for
-- traces and restores the check.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- Replaced in the same transaction by one that allows more.
-- squawk-ignore ban-drop-constraint
ALTER TABLE saved_queries DROP CONSTRAINT saved_queries_lang_check;
ALTER TABLE saved_queries ADD CONSTRAINT saved_queries_lang_check CHECK (lang IN ('promql', 'logql', 'traceql')) NOT VALID;
