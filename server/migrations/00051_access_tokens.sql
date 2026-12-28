-- +goose Up
-- Access tokens for programs (#60, ENT-015, ENT-017, T06-022, T11 §4.2, T11-027): service accounts, the tokens
-- of service accounts and of people, and the token beside an audit event. Expand only (T11-012): a nullable column,
-- two empty tables, functions and triggers; no row is read or rewritten. A schema-50 binary serves this schema: it
-- ignores tokens, and what it disables or resets ends them all the same, by the triggers. There is no Down section
-- (T11-012); the reverse drops the triggers, the functions, the tables and the column.
SET LOCAL lock_timeout = '1200ms';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- Every lock on a table that serves requests, in one go: people's changes and all audited writes wait while this waits, so it
-- gives up after a moment, lets them pass and tries again. After it nothing below waits. The order is that of a change of a
-- user, which writes users first and its audit event last. 1.2 s is over the deadlock_timeout at which a
-- waiting statement cancels an autovacuum in its way.
DO $$
BEGIN
  FOR i IN 1..15 LOOP
    BEGIN
      LOCK TABLE public.orgs, public.users, public.user_passwords IN SHARE ROW EXCLUSIVE MODE;
      LOCK TABLE public.audit_events IN ACCESS EXCLUSIVE MODE;
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF i = 15 THEN
        RAISE;
      END IF;
    END;
    PERFORM pg_catalog.pg_sleep(1);
  END LOOP;
END $$;
-- +goose StatementEnd

-- The token that an event was caused with; null for everything else. It is in the event's hash only when it is set
-- (store.AuditHash), so the chains from before hold.
ALTER TABLE audit_events ADD COLUMN token_id uuid;

-- A program's own identity. It is disabled, never deleted, so an id is never used again and keeps its name in the audit
-- log. It can't sign in. name_key is the name as the server compares it (auth: without case, width and the like), so that a
-- name never means two of them. The CHECK keeps it from being the local principal.
CREATE TABLE service_accounts (org_id uuid NOT NULL REFERENCES orgs (id),
  id uuid NOT NULL CONSTRAINT service_accounts_not_local CHECK (id <> '00000000-0000-0000-0000-000000000001'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100), name_key text NOT NULL CHECK (name_key <> ''),
  kind text NOT NULL DEFAULT 'generic',
  role text NOT NULL CHECK (role IN ('viewer', 'responder', 'editor', 'admin')),
  active boolean NOT NULL DEFAULT true, etag bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, id));
CREATE UNIQUE INDEX service_accounts_name ON service_accounts (org_id, name_key);

-- The SHA-256 of a token, never the token: a backup holds none that works. The owner is a user or a service account;
-- role is the most the token may do. SQL holds no maximum of the expiry (core.TokenMaxDays does).
CREATE TABLE api_tokens (org_id uuid NOT NULL, id uuid NOT NULL,
  secret_hash bytea NOT NULL CONSTRAINT api_tokens_secret UNIQUE CHECK (octet_length(secret_hash) = 32),
  user_id uuid, service_account_id uuid, CONSTRAINT api_tokens_owner CHECK (num_nonnulls(user_id, service_account_id) = 1),
  kind text NOT NULL DEFAULT 'access', name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  role text NOT NULL CHECK (role IN ('viewer', 'responder', 'editor', 'admin')),
  last4 text NOT NULL CHECK (char_length(last4) = 4),
  created_at timestamptz NOT NULL DEFAULT now(), created_by_kind text NOT NULL, created_by uuid,
  expires_at timestamptz NOT NULL, CONSTRAINT api_tokens_expiry CHECK (expires_at > created_at),
  last_used_at timestamptz, last_used_ip inet, revoked_at timestamptz, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id),
  FOREIGN KEY (org_id, service_account_id) REFERENCES service_accounts (org_id, id));
CREATE INDEX api_tokens_user ON api_tokens (org_id, user_id);
CREATE INDEX api_tokens_sa ON api_tokens (org_id, service_account_id);

-- RLS as on users (migration 48).
ALTER TABLE service_accounts ENABLE ROW LEVEL SECURITY;  ALTER TABLE service_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON service_accounts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON service_accounts TO CURRENT_USER USING (true) WITH CHECK (true);
ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY;  ALTER TABLE api_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON api_tokens USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY owner_all ON api_tokens TO CURRENT_USER USING (true) WITH CHECK (true);

-- Nothing on api_tokens (T11-027): only the functions reach it.
GRANT SELECT, INSERT, UPDATE ON service_accounts TO pulsus_app;

-- +goose StatementBegin
-- Whose a token is; no row for one that nobody has. It runs before an organisation is bound. It answers for kind
-- 'access' alone: a later release that narrows tokens gives them another kind, and this one then knows none of them.
CREATE FUNCTION public.auth_lookup_token(p_hash bytea) RETURNS TABLE (org_id uuid, token_id uuid, token_name text, owner_kind text,
    owner_id uuid, owner_name text, owner_email text, owner_role text, token_role text, expires_at timestamptz, state text, touch boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.org_id, t.id, t.name, CASE WHEN t.user_id IS NOT NULL THEN 'user' ELSE 'service_account' END,
         coalesce(u.id, a.id), coalesce(u.display_name, a.name), coalesce(u.email, ''), coalesce(u.role, a.role), t.role, t.expires_at,
         CASE WHEN t.revoked_at IS NOT NULL THEN 'revoked' WHEN NOT coalesce(u.active, a.active) THEN 'disabled'
              WHEN t.expires_at <= now() THEN 'expired' ELSE 'live' END,
         coalesce(t.last_used_at < now() - interval '5 minutes', true)
    FROM public.api_tokens t
    LEFT JOIN public.users u ON u.org_id = t.org_id AND u.id = t.user_id
    LEFT JOIN public.service_accounts a ON a.org_id = t.org_id AND a.id = t.service_account_id
   WHERE t.secret_hash = p_hash AND t.kind = 'access'
$$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Notes the use of a live token, at most once in 5 minutes. A row that is being changed is left alone: a request never waits
-- for whoever is revoking its token.
CREATE FUNCTION public.auth_touch_token(p_hash bytea, p_ip inet) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
BEGIN
  SELECT t.org_id, t.id INTO r FROM public.api_tokens t WHERE t.secret_hash = p_hash AND t.revoked_at IS NULL AND t.expires_at > now()
    AND (t.last_used_at IS NULL OR t.last_used_at < now() - interval '5 minutes') FOR NO KEY UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.api_tokens t SET last_used_at = now(), last_used_ip = p_ip WHERE t.org_id = r.org_id AND t.id = r.id;
  RETURN true;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Makes a token in the bound organisation, for the user or the service account that p_user or p_service_account
-- names, and returns null; else why not: 'password' (p_maker, null for a command, is disabled or has another password than
-- the one that was checked), 'owner' (nobody, or disabled), 'role' (more than the owner's), 'many' (10 live ones already).
-- The locks make a disabling, a lower role or a new password at the same time come wholly before it, and then it sees
-- them, or wholly after it, and then the triggers below find the token. Lock order: users by id,
-- user_passwords, service_accounts, api_tokens.
CREATE FUNCTION public.auth_add_token(p_id uuid, p_hash bytea, p_user uuid, p_service_account uuid, p_name text, p_role text, p_last4 text,
    p_expires_at timestamptz, p_by_kind text, p_by uuid, p_maker uuid, p_password_version bigint) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o uuid := public.pulsus_org();
  roles text[] := ARRAY['viewer', 'responder', 'editor', 'admin'];
  owner_role text;
BEGIN
  PERFORM 1 FROM public.users u WHERE u.org_id = o AND u.id IN (p_user, p_maker) ORDER BY u.id FOR NO KEY UPDATE;
  IF p_maker IS NOT NULL THEN
    PERFORM 1 FROM public.users u WHERE u.org_id = o AND u.id = p_maker AND u.active;
    IF NOT FOUND THEN
      RETURN 'password';
    END IF;
    PERFORM 1 FROM public.user_passwords p WHERE p.org_id = o AND p.user_id = p_maker AND p.version = p_password_version
      AND p.temporary_until IS NULL FOR SHARE;
    IF NOT FOUND THEN
      RETURN 'password';
    END IF;
  END IF;
  IF p_user IS NOT NULL THEN
    SELECT u.role INTO owner_role FROM public.users u WHERE u.org_id = o AND u.id = p_user AND u.active;
  ELSE
    SELECT a.role INTO owner_role FROM public.service_accounts a WHERE a.org_id = o AND a.id = p_service_account AND a.active FOR NO KEY UPDATE;
  END IF;
  IF owner_role IS NULL THEN
    RETURN 'owner';
  END IF;
  IF coalesce(array_position(roles, p_role) > array_position(roles, owner_role), true) THEN
    RETURN 'role';
  END IF;
  IF (SELECT count(*) FROM public.api_tokens t WHERE t.org_id = o AND t.revoked_at IS NULL AND t.expires_at > now()
        AND (t.user_id = p_user OR t.service_account_id = p_service_account)) >= 10 THEN
    RETURN 'many';
  END IF;
  INSERT INTO public.api_tokens (org_id, id, secret_hash, user_id, service_account_id, name, role, last4, expires_at, created_by_kind, created_by)
    VALUES (o, p_id, p_hash, p_user, p_service_account, p_name, p_role, p_last4, p_expires_at, p_by_kind, p_by);
  RETURN NULL;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The tokens of the bound organisation, those that ended for 90 days more. No hash.
CREATE FUNCTION public.auth_tokens() RETURNS TABLE (id uuid, name text, owner_kind text, owner_id uuid, owner_name text, owner_role text,
    role text, last4 text, created_at timestamptz, created_by_kind text, created_by uuid, created_by_name text, expires_at timestamptz,
    last_used_at timestamptz, last_used_ip inet, revoked_at timestamptz, state text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.id, t.name, CASE WHEN t.user_id IS NOT NULL THEN 'user' ELSE 'service_account' END, coalesce(u.id, a.id),
         coalesce(u.display_name, a.name), coalesce(u.role, a.role), t.role, t.last4, t.created_at, t.created_by_kind, t.created_by,
         coalesce(m.display_name, ''), t.expires_at, t.last_used_at, t.last_used_ip, t.revoked_at,
         CASE WHEN t.revoked_at IS NOT NULL THEN 'revoked' WHEN NOT coalesce(u.active, a.active) THEN 'disabled'
              WHEN t.expires_at <= now() THEN 'expired' ELSE 'live' END
    FROM public.api_tokens t
    LEFT JOIN public.users u ON u.org_id = t.org_id AND u.id = t.user_id
    LEFT JOIN public.service_accounts a ON a.org_id = t.org_id AND a.id = t.service_account_id
    LEFT JOIN public.users m ON m.org_id = t.org_id AND m.id = t.created_by
   WHERE t.org_id = public.pulsus_org() AND least(t.expires_at, t.revoked_at) > now() - interval '90 days'
   ORDER BY t.expires_at, t.id
$$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Revokes one token of the bound organisation; 0 when there is none, or it was revoked already.
CREATE FUNCTION public.auth_revoke_token(p_id uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  n bigint;
BEGIN
  UPDATE public.api_tokens t SET revoked_at = now() WHERE t.org_id = public.pulsus_org() AND t.id = p_id AND t.revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Revokes every token of a user of the bound organisation; returns how many.
CREATE FUNCTION public.auth_revoke_user_tokens(p_user uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  n bigint;
BEGIN
  UPDATE public.api_tokens t SET revoked_at = now() WHERE t.org_id = public.pulsus_org() AND t.user_id = p_user AND t.revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.auth_lookup_token(bytea), public.auth_touch_token(bytea, inet),
  public.auth_add_token(uuid, bytea, uuid, uuid, text, text, text, timestamptz, text, uuid, uuid, bigint),
  public.auth_tokens(), public.auth_revoke_token(uuid), public.auth_revoke_user_tokens(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_lookup_token(bytea), public.auth_touch_token(bytea, inet),
  public.auth_add_token(uuid, bytea, uuid, uuid, text, text, text, timestamptz, text, uuid, uuid, bigint),
  public.auth_tokens(), public.auth_revoke_token(uuid), public.auth_revoke_user_tokens(uuid) TO pulsus_app;

-- +goose StatementBegin
-- Whoever is disabled loses their tokens for good, whichever release or statement does it: enabling doesn't bring them back.
-- SECURITY DEFINER: pulsus_app, which updates users, may not touch api_tokens.
CREATE FUNCTION public.api_tokens_end_with_owner() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.api_tokens t SET revoked_at = now() WHERE t.org_id = NEW.org_id AND t.revoked_at IS NULL
    AND CASE WHEN TG_TABLE_NAME = 'users' THEN t.user_id = NEW.id ELSE t.service_account_id = NEW.id END;
  RETURN NULL;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- A temporary password is given when somebody else may have had the old one: the person's tokens end with it.
CREATE FUNCTION public.api_tokens_end_with_password() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.api_tokens t SET revoked_at = now() WHERE t.org_id = NEW.org_id AND t.user_id = NEW.user_id AND t.revoked_at IS NULL;
  RETURN NULL;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.api_tokens_end_with_owner(), public.api_tokens_end_with_password() FROM PUBLIC;
CREATE TRIGGER api_tokens_end AFTER UPDATE OF active ON users
  FOR EACH ROW WHEN (OLD.active AND NOT NEW.active) EXECUTE FUNCTION public.api_tokens_end_with_owner();
CREATE TRIGGER api_tokens_end AFTER UPDATE OF active ON service_accounts
  FOR EACH ROW WHEN (OLD.active AND NOT NEW.active) EXECUTE FUNCTION public.api_tokens_end_with_owner();
CREATE TRIGGER api_tokens_end AFTER INSERT OR UPDATE ON user_passwords
  FOR EACH ROW WHEN (NEW.temporary_until IS NOT NULL) EXECUTE FUNCTION public.api_tokens_end_with_password();
