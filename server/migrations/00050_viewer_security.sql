-- +goose Up
-- The day sign-in is turned on (#60 part E, ENT-020, T11 §4.2 and §4.3, ADR-0089): row security by viewer on
-- folders and boards, behind the filter that every statement has already (#879); the switch in the binding of a
-- transaction; and what an administrator may do with the Personal boards of somebody who has left. Expand only
-- (T11-012): policies and functions; no row is read or rewritten. While sign-in is off, a schema-49 binary beside it
-- works as before: it binds no viewer, which then means the system. There is no Down section (T11-012); the reverse drops the policies and the
-- functions and restores migration 48's pulsus_bind_org with four arguments.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- Who the transaction is for: a user's id, or 'system' for the server's own work. A transaction that names nobody
-- is the system's while sign-in is off. While it is on it is nobody's (null), so a forgotten name shows no Personal
-- board, never everybody's.
CREATE FUNCTION public.pulsus_viewer() RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v text := pg_catalog.current_setting('pulsus.viewer', true);
BEGIN
  IF v <> '' THEN
    RETURN v;
  END IF;
  IF EXISTS (SELECT 1 FROM public.install_state i WHERE i.sign_in_since IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  RETURN 'system';
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_viewer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_viewer() TO pulsus_app;

-- RESTRICTIVE: beside org_isolation, never instead of it. They bind reads and writes. The owner isn't bound by them:
-- the functions below and the sign-in command run as the owner. Each looks through the one before it: a version or an import record is
-- where its board is, and a board where its folder is.
CREATE POLICY viewer ON folders AS RESTRICTIVE TO pulsus_app
  USING (owner_id IS NULL OR (SELECT public.pulsus_viewer()) IN ('system', owner_id::text));
CREATE POLICY viewer ON boards AS RESTRICTIVE TO pulsus_app
  USING (EXISTS (SELECT 1 FROM public.folders f WHERE f.org_id = boards.org_id AND f.id = boards.folder_id));
CREATE POLICY viewer ON board_versions AS RESTRICTIVE TO pulsus_app
  USING (EXISTS (SELECT 1 FROM public.boards b WHERE b.org_id = board_versions.org_id AND b.id = board_versions.board_id));
CREATE POLICY viewer ON board_imports AS RESTRICTIVE TO pulsus_app
  USING (EXISTS (SELECT 1 FROM public.boards b WHERE b.org_id = board_imports.org_id AND b.id = board_imports.board_id));

-- +goose StatementBegin
-- Migration 48's binding, which now reads the switch too: while sign-in is on, the local principal gets no
-- transaction (PD401), like a schema-47 binary. So a process that hasn't heard of the switch yet, or can't read it,
-- does nothing for people who haven't signed in.
CREATE OR REPLACE FUNCTION public.pulsus_bind_org(org uuid, audit_floor timestamptz, caps text, viewer text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF viewer = '00000000-0000-0000-0000-000000000001'
     AND EXISTS (SELECT 1 FROM public.install_state i WHERE i.sign_in_since IS NOT NULL) THEN
    RAISE EXCEPTION 'sign-in is on, and nobody has signed in' USING ERRCODE = 'PD401';
  END IF;
  PERFORM public.pulsus_bind_settings(org, audit_floor);
  PERFORM pg_catalog.set_config('pulsus.caps', coalesce(caps, ''), true);
  PERFORM pg_catalog.set_config('pulsus.viewer', coalesce(viewer, ''), true);
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- Turns the Personal area of p_owner in the bound organisation into the ordinary folder p_title at the top of Shared,
-- numbered when the title is taken, and returns its id, path and title; no row when there is no such area. The caller holds the tree
-- lock. The order matters: a folder below a root has the owner of that root (pulsus_folder_owner), so the root loses its owner first, then gets
-- its parent, and then each folder below is touched. For the owner only, never pulsus_app.
CREATE FUNCTION public.pulsus_share_area(p_owner uuid, p_title text) RETURNS TABLE (id uuid, path text, title text)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o uuid := public.pulsus_org();
  r record;
  shared uuid;
  t text := p_title;
  n int := 1;
BEGIN
  SELECT f.id, f.path INTO r FROM public.folders f WHERE f.org_id = o AND f.owner_id = p_owner AND f.parent_id IS NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT f.id INTO STRICT shared FROM public.folders f WHERE f.org_id = o AND f.uid = 'root';
  WHILE EXISTS (SELECT 1 FROM public.folders f WHERE f.org_id = o AND f.parent_id = shared AND f.deleted_at IS NULL AND lower(f.title) = lower(t)) LOOP
    n := n + 1;
    t := p_title || ' ' || n;
  END LOOP;
  UPDATE public.folders f SET owner_id = NULL WHERE f.org_id = o AND f.id = r.id;
  UPDATE public.folders f SET parent_id = shared, title = t, managed_by = NULL WHERE f.org_id = o AND f.id = r.id;
  UPDATE public.folders f SET path = f.path WHERE f.org_id = o AND f.id <> r.id AND f.uid <> 'root' AND starts_with(f.path, r.path);
  IF EXISTS (SELECT 1 FROM public.folders f WHERE f.org_id = o AND f.owner_id = p_owner) THEN
    RAISE EXCEPTION 'a folder of the area still has an owner';
  END IF;
  RETURN QUERY SELECT r.id, r.path, t;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_share_area(uuid, text) FROM PUBLIC;

-- +goose StatementBegin
-- How many live boards each user of the bound organisation has in Personal. No title and no uid.
CREATE FUNCTION public.personal_board_counts() RETURNS TABLE (owner_id uuid, boards bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT f.owner_id, count(*) FROM public.folders f JOIN public.boards b ON b.org_id = f.org_id AND b.folder_id = f.id AND b.deleted_at IS NULL
   WHERE f.org_id = public.pulsus_org() AND f.owner_id IS NOT NULL GROUP BY f.owner_id
$$;
-- +goose StatementEnd
-- +goose StatementBegin
-- pulsus_share_area for a disabled user of the bound organisation; no row for anybody else. The user's row is held, so
-- that they aren't enabled meanwhile.
CREATE FUNCTION public.leaver_share_area(p_user uuid, p_title text) RETURNS TABLE (id uuid, path text, title text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.users u WHERE u.org_id = public.pulsus_org() AND u.id = p_user AND NOT u.active FOR SHARE;
  IF FOUND THEN
    RETURN QUERY SELECT s.id, s.path, s.title FROM public.pulsus_share_area(p_user, p_title) s;
  END IF;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Deletes the boards and folders in the Personal area of a disabled user of the bound organisation, as deleting each of them does:
-- the rows stay, marked. It returns the number of boards, null for anybody else. The caller holds the tree lock. The
-- root stays, empty.
CREATE FUNCTION public.leaver_delete_area(p_user uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o uuid := public.pulsus_org();
  n bigint;
BEGIN
  PERFORM 1 FROM public.users u WHERE u.org_id = o AND u.id = p_user AND NOT u.active FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  UPDATE public.boards b SET deleted_at = now(), etag = b.etag + 1 FROM public.folders f
   WHERE b.org_id = o AND b.deleted_at IS NULL AND f.org_id = o AND f.id = b.folder_id AND f.owner_id = p_user;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE public.folders f SET deleted_at = now()
   WHERE f.org_id = o AND f.owner_id = p_user AND f.parent_id IS NOT NULL AND f.deleted_at IS NULL;
  RETURN n;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.personal_board_counts(), public.leaver_share_area(uuid, text), public.leaver_delete_area(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.personal_board_counts(), public.leaver_share_area(uuid, text), public.leaver_delete_area(uuid) TO pulsus_app;
