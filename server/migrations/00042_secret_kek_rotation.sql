-- +goose Up
-- KEK rotation of the secret store (#603, T11 §4.7, T18-020): the maintenance role enumerates the
-- data keys of every organisation and counts them per KEK, for pulsus-dash secrets rewrap, check
-- and recover. The re-wrap itself runs as pulsus_app in organisation-bound transactions. Both
-- functions run with the caller's rights and only pulsus_maint may execute them; the grant leaves
-- out wrapped_dek. Two functions and a grant: metadata only, no lock on a table's data (T11-012,
-- T11-013).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

GRANT SELECT (org_id, id, kek_ref) ON data_keys TO pulsus_maint;

-- +goose StatementBegin
-- The data keys after (after_org, after_id) in (org_id, id) order, at most lim (1 to 1000); NULL
-- cursors start at the beginning. A caller subject to row-level security would silently see no
-- key, and a KEK still in use would look retired, so it is refused (42501).
CREATE FUNCTION public.secrets_data_keys(after_org uuid, after_id uuid, lim int)
  RETURNS TABLE (org_id uuid, id uuid, kek_ref text)
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_catalog.row_security_active('public.data_keys'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'secrets_data_keys: role % is subject to row-level security', current_user USING ERRCODE = '42501';
  END IF;
  IF lim IS NULL OR lim < 1 OR lim > 1000 THEN
    RAISE EXCEPTION 'secrets_data_keys: lim must be from 1 to 1000' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT k.org_id, k.id, k.kek_ref FROM public.data_keys k
    WHERE after_org IS NULL OR after_id IS NULL OR (k.org_id, k.id) > (after_org, after_id)
    ORDER BY k.org_id, k.id LIMIT lim;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The data keys, retired ones included, counted per KEK id.
CREATE FUNCTION public.secrets_kek_census() RETURNS TABLE (kek_ref text, n bigint)
  LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_catalog.row_security_active('public.data_keys'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'secrets_kek_census: role % is subject to row-level security', current_user USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT k.kek_ref, pg_catalog.count(*) FROM public.data_keys k GROUP BY k.kek_ref ORDER BY k.kek_ref;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.secrets_data_keys(uuid, uuid, int), public.secrets_kek_census() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.secrets_data_keys(uuid, uuid, int), public.secrets_kek_census() TO pulsus_maint;
