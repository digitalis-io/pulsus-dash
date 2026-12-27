-- +goose Up
-- Local users, password hashes and sessions (#60 part A, ENT-001, T06-022, T11 §4.2, ADR-0089), and the switch
-- that says whether sign-in is required: install_state.sign_in_since, null for off. Off, nothing here is
-- read by a request and everyone is the local principal. Expand only (T11-012): a nullable column, five empty
-- tables, functions and a trigger; no row is read or rewritten. A schema-47 binary serves this schema while the
-- switch is off. There is no Down section (T11-012); the reverse drops the trigger, the functions, the tables and
-- the column, and restores migration 25's pulsus_bind_org.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- pulsus_app may only read install_state (migration 1), so no query of the application turns sign-in off.
ALTER TABLE install_state ADD COLUMN sign_in_since timestamptz;

-- A user is disabled, never deleted, so an id is never used again. The CHECK keeps everyone from inheriting the
-- local principal's Personal area and stars. email is in its normal form (auth.NormalEmail).
CREATE TABLE users (org_id uuid NOT NULL REFERENCES orgs (id),
  id uuid NOT NULL CONSTRAINT users_not_local CHECK (id <> '00000000-0000-0000-0000-000000000001'),
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 100),
  role text NOT NULL CHECK (role IN ('viewer', 'responder', 'editor', 'admin')),
  active boolean NOT NULL DEFAULT true, etag bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), last_sign_in_at timestamptz, PRIMARY KEY (org_id, id));
CREATE UNIQUE INDEX users_email ON users (org_id, email);

-- One argon2id hash per user, a PHC string. temporary_until set: it opens no session, only an own password.
CREATE TABLE user_passwords (org_id uuid NOT NULL, user_id uuid NOT NULL, hash text NOT NULL,
  version bigint NOT NULL DEFAULT 1, changed_at timestamptz NOT NULL DEFAULT now(), temporary_until timestamptz,
  PRIMARY KEY (org_id, user_id), FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id));

-- The SHA-256 of a session's id, never the id: a backup holds no usable cookie.
CREATE TABLE sessions (sid_hash bytea PRIMARY KEY CHECK (octet_length(sid_hash) = 32), org_id uuid NOT NULL,
  user_id uuid NOT NULL, method text NOT NULL CHECK (method IN ('password', 'oidc')), auth_time timestamptz NOT NULL,
  idle_expires_at timestamptz NOT NULL, absolute_expires_at timestamptz NOT NULL, ip inet,
  FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id));
CREATE INDEX sessions_user ON sessions (org_id, user_id);

-- The browsers a user has signed in on, by the SHA-256 of a second cookie: strangers can't lock those out.
CREATE TABLE known_devices (org_id uuid NOT NULL, user_id uuid NOT NULL,
  device_hash bytea NOT NULL CHECK (octet_length(device_hash) = 32), last_used_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, user_id, device_hash), FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id));

-- The counters of failed sign-ins. Keys are SHA-256, since people type passwords into the wrong field; account
-- is the hash of the e-mail as typed, to clear every counter of one account.
CREATE TABLE sign_in_failures (org_id uuid NOT NULL REFERENCES orgs (id), key bytea NOT NULL, account bytea,
  failures bigint NOT NULL, first_at timestamptz NOT NULL, next_at timestamptz NOT NULL, PRIMARY KEY (org_id, key));

-- RLS template (T11-003), and owner_all: FORCE binds the owner too, so the functions below, which run as the
-- owner, would see nothing before an organisation is bound. It gives pulsus_app nothing. The functions, and
-- the commands that connect as the owner, name the organisation themselves.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;  ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON users USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON users TO CURRENT_USER USING (true) WITH CHECK (true);
ALTER TABLE user_passwords ENABLE ROW LEVEL SECURITY;  ALTER TABLE user_passwords FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON user_passwords USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON user_passwords TO CURRENT_USER USING (true) WITH CHECK (true);
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;  ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON sessions USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON sessions TO CURRENT_USER USING (true) WITH CHECK (true);
ALTER TABLE known_devices ENABLE ROW LEVEL SECURITY;  ALTER TABLE known_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON known_devices USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON known_devices TO CURRENT_USER USING (true) WITH CHECK (true);
ALTER TABLE sign_in_failures ENABLE ROW LEVEL SECURITY;  ALTER TABLE sign_in_failures FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON sign_in_failures USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON sign_in_failures TO CURRENT_USER USING (true) WITH CHECK (true);

-- Nothing on user_passwords and sessions (T11-027): only the functions reach them.
GRANT SELECT, INSERT, UPDATE ON users TO pulsus_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON known_devices, sign_in_failures TO pulsus_app;

-- +goose StatementBegin
-- The password of one e-mail of the bound organisation.
CREATE FUNCTION public.auth_password(p_email text) RETURNS TABLE (user_id uuid, active boolean, hash text,
    version bigint, temporary_until timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, u.active, p.hash, p.version, p.temporary_until
    FROM public.users u JOIN public.user_passwords p ON p.org_id = u.org_id AND p.user_id = u.id
   WHERE u.org_id = public.pulsus_org() AND u.email = p_email
$$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Writes the hash of a user of the bound organisation if its version is still p_expected (0: none yet), and
-- returns the new version, null when it was not. Lock order here and below: users, user_passwords, sessions.
CREATE FUNCTION public.auth_set_password(p_user uuid, p_hash text, p_temporary_until timestamptz, p_expected bigint)
  RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o uuid := public.pulsus_org();
  v bigint;
BEGIN
  PERFORM 1 FROM public.users u WHERE u.org_id = o AND u.id = p_user FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF p_expected = 0 THEN
    INSERT INTO public.user_passwords (org_id, user_id, hash, temporary_until) VALUES (o, p_user, p_hash, p_temporary_until)
      ON CONFLICT (org_id, user_id) DO NOTHING RETURNING version INTO v;
  ELSE
    UPDATE public.user_passwords p SET hash = p_hash, temporary_until = p_temporary_until, version = p.version + 1, changed_at = now()
     WHERE p.org_id = o AND p.user_id = p_user AND p.version = p_expected RETURNING p.version INTO v;
  END IF;
  RETURN v;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The users of the bound organisation who have a password of their own, not a temporary one. No hash.
CREATE FUNCTION public.auth_own_passwords() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.user_id FROM public.user_passwords p WHERE p.org_id = public.pulsus_org() AND p.temporary_until IS NULL
$$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Who a session belongs to; no row when it has expired or its user is disabled. It runs before an organisation
-- is bound. touch says that the idle expiry is due for auth_touch_session.
CREATE FUNCTION public.auth_lookup_session(p_sid_hash bytea) RETURNS TABLE (org_id uuid, user_id uuid, display_name text,
    email text, role text, auth_time timestamptz, absolute_expires_at timestamptz, touch boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.org_id, s.user_id, u.display_name, u.email, u.role, s.auth_time, s.absolute_expires_at,
         s.idle_expires_at < least(now() + interval '3 days', s.absolute_expires_at) - interval '5 minutes'
    FROM public.sessions s JOIN public.users u ON u.org_id = s.org_id AND u.id = s.user_id
   WHERE s.sid_hash = p_sid_hash AND s.idle_expires_at > now() AND s.absolute_expires_at > now() AND u.active
$$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Opens a session (idle 3 days, absolute 14 days) in the bound organisation, only if the user is active and the
-- password is still the version that was verified and not a temporary one. The locks make a disabling or a
-- change of the password at the same time come wholly before it, and then it opens nothing, or wholly after
-- it, and then that one ends the session.
CREATE FUNCTION public.auth_open_session(p_org uuid, p_user uuid, p_password_version bigint, p_sid_hash bytea, p_ip inet)
  RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.users u WHERE u.org_id = p_org AND u.org_id = public.pulsus_org() AND u.id = p_user AND u.active
    FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.user_passwords p WHERE p.org_id = p_org AND p.user_id = p_user
    AND p.version = p_password_version AND p.temporary_until IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.users u SET last_sign_in_at = now() WHERE u.org_id = p_org AND u.id = p_user;
  INSERT INTO public.sessions (sid_hash, org_id, user_id, method, auth_time, idle_expires_at, absolute_expires_at, ip)
    VALUES (p_sid_hash, p_org, p_user, 'password', now(), now() + interval '3 days', now() + interval '14 days', p_ip);
  RETURN true;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Moves the idle expiry of a live session, at most once in 5 minutes, never past the absolute one.
CREATE FUNCTION public.auth_touch_session(p_sid_hash bytea) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.sessions s SET idle_expires_at = least(now() + interval '3 days', s.absolute_expires_at)
   WHERE s.sid_hash = p_sid_hash AND s.idle_expires_at > now()
     AND s.idle_expires_at < least(now() + interval '3 days', s.absolute_expires_at) - interval '5 minutes';
  RETURN FOUND;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Ends one session; false when there was none.
CREATE FUNCTION public.auth_close_session(p_sid_hash bytea) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.sessions s WHERE s.sid_hash = p_sid_hash;
  RETURN FOUND;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Ends every session of a user of the bound organisation but p_except (null: every one); returns how many.
CREATE FUNCTION public.auth_close_user_sessions(p_org uuid, p_user uuid, p_except bytea) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  n bigint;
BEGIN
  DELETE FROM public.sessions s WHERE s.org_id = p_org AND s.org_id = public.pulsus_org() AND s.user_id = p_user
    AND s.sid_hash IS DISTINCT FROM p_except;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Over all organisations: expired sessions, counters older than a day that hold nobody back, devices unused for
-- 180 days. Every node runs it once an hour; it needs no organisation.
CREATE FUNCTION public.auth_prune(OUT sessions bigint, OUT failures bigint, OUT devices bigint)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM public.sessions s WHERE s.idle_expires_at <= now() OR s.absolute_expires_at <= now();
  GET DIAGNOSTICS sessions = ROW_COUNT;
  DELETE FROM public.sign_in_failures f WHERE f.first_at < now() - interval '1 day' AND f.next_at < now() - interval '1 hour';
  GET DIAGNOSTICS failures = ROW_COUNT;
  DELETE FROM public.known_devices d WHERE d.last_used_at < now() - interval '180 days';
  GET DIAGNOSTICS devices = ROW_COUNT;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.auth_password(text), public.auth_set_password(uuid, text, timestamptz, bigint),
  public.auth_own_passwords(), public.auth_lookup_session(bytea), public.auth_open_session(uuid, uuid, bigint, bytea, inet),
  public.auth_touch_session(bytea), public.auth_close_session(bytea), public.auth_close_user_sessions(uuid, uuid, bytea),
  public.auth_prune() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_password(text), public.auth_set_password(uuid, text, timestamptz, bigint),
  public.auth_own_passwords(), public.auth_lookup_session(bytea), public.auth_open_session(uuid, uuid, bigint, bytea, inet),
  public.auth_touch_session(bytea), public.auth_close_session(bytea), public.auth_close_user_sessions(uuid, uuid, bytea),
  public.auth_prune() TO pulsus_app;

-- +goose StatementBegin
-- What migration 25's pulsus_bind_org did, for both forms below.
CREATE FUNCTION public.pulsus_bind_settings(org uuid, audit_floor timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d text;
  cls bigint;
  fmin timestamptz;
BEGIN
  PERFORM pg_catalog.set_config('pulsus.org_id', org::text, true);
  PERFORM pg_catalog.set_config('pulsus.floor.audit',
    pg_catalog.to_char(audit_floor AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), true);
  FOREACH d IN ARRAY ARRAY['alert_history', 'eval_health'] LOOP
    SELECT p.rclass, p.floor_min INTO cls, fmin FROM public.retention_policies p WHERE p.org_id = org AND p.domain = d;
    IF NOT FOUND THEN
      cls := public.pulsus_retention_default(d);
      fmin := NULL;
    END IF;
    PERFORM pg_catalog.set_config('pulsus.rclass.' || d, cls::text, true);
    PERFORM pg_catalog.set_config('pulsus.floor.' || d,
      pg_catalog.to_char(public.pulsus_retention_floor(d, cls, fmin) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), true);
  END LOOP;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The binding of this release and later ones (T11-003): the settings, the binary's capabilities (pulsus.caps,
-- #602) and the viewer (pulsus.viewer; null binds none). Nothing reads the viewer yet.
CREATE FUNCTION public.pulsus_bind_org(org uuid, audit_floor timestamptz, caps text, viewer text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.pulsus_bind_settings(org, audit_floor);
  PERFORM pg_catalog.set_config('pulsus.caps', coalesce(caps, ''), true);
  PERFORM pg_catalog.set_config('pulsus.viewer', coalesce(viewer, ''), true);
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The form schema-47 binaries call. They take everyone for the local administrator, so while sign-in is on they
-- get no transaction (PD401): a process that hung or was left over answers 503. While it is off, nothing changes.
CREATE OR REPLACE FUNCTION public.pulsus_bind_org(org uuid, audit_floor timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.install_state i WHERE i.sign_in_since IS NOT NULL) THEN
    RAISE EXCEPTION 'sign-in is on, and this release does not know it' USING ERRCODE = 'PD401';
  END IF;
  PERFORM public.pulsus_bind_settings(org, audit_floor);
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_bind_settings(uuid, timestamptz), public.pulsus_bind_org(uuid, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_bind_settings(uuid, timestamptz), public.pulsus_bind_org(uuid, timestamptz, text, text) TO pulsus_app;

-- +goose StatementBegin
-- The lease statements bind no organisation. Without this, a schema-47 process that wakes while sign-in is on
-- could take the alerting lease and renew it for ever, while each of its evaluations fails: no alerts. While
-- sign-in is on, an acquire or a renew (whatever moves the expiry forward) for a holder whose members row lacks
-- sessions_v1 is skipped without an error; a release, a yield and the vacancy stamp apply. A holder without a
-- row is skipped too: a process writes its row when it starts and tries again.
CREATE FUNCTION public.job_leases_sign_in_bar() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.expires_at > OLD.expires_at
     AND EXISTS (SELECT 1 FROM public.install_state i WHERE i.sign_in_since IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM public.members m WHERE m.instance = NEW.holder AND 'sessions_v1' = ANY (m.capabilities)) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER job_leases_sign_in_bar BEFORE UPDATE ON job_leases
  FOR EACH ROW EXECUTE FUNCTION public.job_leases_sign_in_bar();
