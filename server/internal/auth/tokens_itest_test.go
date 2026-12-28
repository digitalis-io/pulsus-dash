//go:build itest

package auth

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func account(t *testing.T, s *Service, name, role string) core.ServiceAccount {
	t.Helper()
	a, err := s.AddServiceAccount(itestCtx(t), system, name, role, "")
	if err != nil {
		t.Fatalf("add a service account: %v", err)
	}
	return a
}

// accountToken makes a token for a service account.
func accountToken(t *testing.T, s *Service, a uuid.UUID, role string) (Secret, core.TokenView) {
	t.Helper()
	text, v, err := s.AddServiceAccountToken(itestCtx(t), system, nil, a, NewToken{"production", role, 30}, "")
	if err != nil {
		t.Fatalf("add a token: %v", err)
	}
	return parseSecret(text), v
}

// personal makes a token for a user, as the API will; it returns the refusal too.
func personal(t *testing.T, s *Service, n core.NewToken) (Secret, core.NewToken, error) {
	t.Helper()
	_, x, err := newSecret(core.ActorUser)
	if err != nil {
		t.Fatal(err)
	}
	n.ID, n.Hash, n.Last4, n.Name = uuid.New(), x.hash, "abcd", "laptop"
	if n.Expires.IsZero() {
		n.Expires = time.Now().Add(24 * time.Hour)
	}
	if n.By.Kind == "" {
		n.By = system
	}
	err = s.o.DB.Tx(itestCtx(t), s.o.Org, func(ctx context.Context, tx *store.OrgTx) error { return tx.AddToken(ctx, n) })
	return x, n, err
}

func mustPersonal(t *testing.T, s *Service, user uuid.UUID, role string) Secret {
	t.Helper()
	x, _, err := personal(t, s, core.NewToken{User: user, Role: role})
	if err != nil {
		t.Fatalf("add a person's token: %v", err)
	}
	return x
}

func use(t *testing.T, s *Service, x Secret) (*APIToken, error) {
	t.Helper()
	return s.Token(itestCtx(t), x, home)
}

// itest:token-revoke: what ends a token, at once on the server that does it and within 2 s on another; for good.
func TestTokenEnds(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, ben core.User) {
		clock := newClock()
		a, b := node(t, tdb.AppURL, Options{Elapsed: clock.now}), node(t, tdb.AppURL, Options{Elapsed: clock.now})
		sa := account(t, a, "terraform", core.RoleEditor)
		restore := func() {
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true")
			storetest.Exec(t, tdb.SuperURL, "UPDATE service_accounts SET active = true")
			storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
		}
		// app runs a statement as an older release would: as pulsus_app, in the organisation, knowing nothing of tokens.
		app := func(sql string, args ...any) error {
			storetest.OrgExec(t, tdb.AppURL, a.o.Org, sql, args...)
			return nil
		}
		for _, x := range []struct {
			name   string
			person bool // the owner; else the service account
			at     bool // this server knows of it at once
			want   error
			end    func(id uuid.UUID) error
		}{
			{"revoked", false, true, ErrTokenRevoked, func(id uuid.UUID) error { _, err := a.RevokeToken(itestCtx(t), system, id, ""); return err }},
			{"the account disabled", false, true, ErrTokenRevoked, func(uuid.UUID) error {
				no := false
				_, err := a.EditServiceAccount(itestCtx(t), system, nil, sa.ID, nil, AccountEdit{Active: &no}, "")
				return err
			}},
			{"the account disabled by a statement", false, false, ErrTokenRevoked, func(uuid.UUID) error { return app("UPDATE service_accounts SET active = false") }},
			{"the person disabled", true, true, ErrTokenRevoked, func(uuid.UUID) error { return a.SetActive(itestCtx(t), system, ben.ID, false, "") }},
			{"the person disabled by an older release", true, false, ErrTokenRevoked, func(uuid.UUID) error { return app("UPDATE users SET active = false WHERE id = $1", ben.ID) }},
			{"a temporary password", true, true, ErrTokenRevoked, func(uuid.UUID) error { _, err := a.ResetPassword(itestCtx(t), system, ben, ""); return err }},
			{"a temporary password by an older release", true, false, ErrTokenRevoked, func(uuid.UUID) error {
				return app("SELECT public.auth_set_password($1, 'x', now() + interval '1 day', (SELECT version FROM public.auth_password($2)))", ben.ID, benMail)
			}},
			{"users set-password", true, true, ErrTokenRevoked, func(uuid.UUID) error { return a.SetPassword(itestCtx(t), system, ben, benPass, "") }},
			{"the end", false, false, ErrTokenExpired, func(id uuid.UUID) error {
				storetest.Exec(t, tdb.SuperURL, "UPDATE api_tokens SET created_at = now() - interval '2 days', expires_at = now() WHERE id = $1", id)
				return nil
			}},
			{"another person disabled", false, true, nil, func(uuid.UUID) error { return a.SetActive(itestCtx(t), system, ben.ID, false, "") }},
		} {
			restore()
			var s Secret
			var id uuid.UUID
			if x.person {
				var n core.NewToken
				var err error
				if s, n, err = personal(t, a, core.NewToken{User: ben.ID, Role: core.RoleAdmin}); err != nil {
					t.Fatalf("%s: %v", x.name, err)
				}
				id = n.ID
			} else {
				var v core.TokenView
				s, v = accountToken(t, a, sa.ID, core.RoleEditor)
				id = v.ID
			}
			for _, n := range []*Service{a, b} {
				if _, err := use(t, n, s); err != nil {
					t.Fatalf("%s: a new token: %v", x.name, err)
				}
			}
			if err := x.end(id); err != nil {
				t.Fatalf("%s: %v", x.name, err)
			}
			if x.at {
				if _, err := use(t, a, s); !errors.Is(err, x.want) {
					t.Errorf("%s: here at once: %v", x.name, err)
				}
			}
			clock.add(freshFor)
			for i, n := range []*Service{a, b} {
				if _, err := use(t, n, s); !errors.Is(err, x.want) {
					t.Errorf("%s: 2 s later on server %d: %v, want %v", x.name, i+1, err, x.want)
				}
			}
			restore()
			clock.add(freshFor)
			if _, err := use(t, b, s); !errors.Is(err, x.want) {
				t.Errorf("%s, and enabled again: %v", x.name, err)
			}
		}
		// Their own new password ends their sessions, not their tokens.
		restore()
		x := mustPersonal(t, a, ben.ID, core.RoleViewer)
		signed, err := a.Session(itestCtx(t), ParseToken(mustSignIn(t, a, benMail, benPass).Session))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := a.ChangePassword(itestCtx(t), Change{Session: signed, Current: benPass, New: nextPass, Address: home}); err != nil {
			t.Fatal(err)
		}
		clock.add(freshFor)
		if _, err := use(t, a, x); err != nil {
			t.Errorf("after their own new password: %v", err)
		}
	})
}

// itest:token-subset-of-owner (#60 §1): the lower of two roles, the owner's as it is now.
func TestTokenRole(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		clock := newClock()
		a, b := node(t, tdb.AppURL, Options{Elapsed: clock.now}), node(t, tdb.AppURL, Options{Elapsed: clock.now})
		sa := account(t, a, "terraform", core.RoleAdmin)
		person, program := mustPersonal(t, a, ben.ID, core.RoleEditor), func() Secret { s, _ := accountToken(t, a, sa.ID, core.RoleEditor); return s }()
		role := func(n *Service, x Secret) string {
			t.Helper()
			k, err := use(t, n, x)
			if err != nil {
				t.Fatal(err)
			}
			return k.Role
		}
		for _, x := range []struct{ owner, want string }{{core.RoleAdmin, core.RoleEditor}, {core.RoleViewer, core.RoleViewer}, {core.RoleResponder, core.RoleResponder}, {core.RoleAdmin, core.RoleEditor}} {
			if err := a.SetRole(itestCtx(t), system, ben.ID, x.owner, ""); err != nil {
				t.Fatal(err)
			}
			if _, err := a.EditServiceAccount(itestCtx(t), system, nil, sa.ID, nil, AccountEdit{Role: &x.owner}, ""); err != nil {
				t.Fatal(err)
			}
			if p, q := role(a, person), role(a, program); p != x.want || q != x.want {
				t.Errorf("owner %s: %s and %s here, want %s", x.owner, p, q, x.want)
			}
			clock.add(freshFor)
			if p, q := role(b, person), role(b, program); p != x.want || q != x.want {
				t.Errorf("owner %s: %s and %s on the other server, want %s", x.owner, p, q, x.want)
			}
		}
		// A role this release doesn't know holds nothing.
		storetest.Exec(t, tdb.SuperURL, "ALTER TABLE service_accounts DROP CONSTRAINT service_accounts_role_check")
		storetest.Exec(t, tdb.SuperURL, "UPDATE service_accounts SET role = 'owner'")
		clock.add(freshFor)
		if got := role(b, program); got != "" {
			t.Errorf("an unknown role gives %q", got)
		}
		k, _ := use(t, b, person)
		if p, x := k.Principal(), k.Actor(); p.ID != ben.ID.String() || p.Name != "Ben Ito" || p.Email != benMail || x.Kind != core.ActorUser || x.ID != ben.ID || x.Token != k.ID || x.Token == uuid.Nil {
			t.Errorf("the caller is %+v, %+v", p, x)
		}
		// Whoever made it may leave.
		made, _, err := personal(t, a, core.NewToken{ServiceAccount: account(t, a, "reports", core.RoleViewer).ID, Role: core.RoleViewer, By: core.Actor{Kind: core.ActorUser, ID: ben.ID}})
		if err != nil {
			t.Fatal(err)
		}
		if all, err := a.Tokens(itestCtx(t), system); err != nil || len(MadeFor(all, ben.ID)) != 1 || len(MadeFor(all, ada.ID)) != 0 || MadeFor(all, ben.ID)[0].Owner.Name != "reports" {
			t.Errorf("what Ben made: %v, %v", MadeFor(all, ben.ID), err)
		}
		if err := a.SetActive(itestCtx(t), system, ben.ID, false, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := use(t, a, made); err != nil {
			t.Errorf("its maker is disabled: %v", err)
		}
	})
}

// itest:token-expiry-scope and the refusals of a new token. SQL refuses no length.
func TestTokenRefusedWhenMade(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s := node(t, tdb.AppURL, Options{})
		sa := account(t, s, "terraform", core.RoleEditor)
		add := func(by core.Actor, id uuid.UUID, name, role string, days int) error {
			_, _, err := s.AddServiceAccountToken(itestCtx(t), by, nil, id, NewToken{name, role, days}, "")
			return err
		}
		wantErr(t, "a day over", add(system, sa.ID, "x", core.RoleViewer, core.TokenMaxDays+1), ErrTokenExpiry)
		wantErr(t, "no days", add(system, sa.ID, "x", core.RoleViewer, 0), ErrTokenExpiry)
		wantErr(t, "no name", add(system, sa.ID, " ", core.RoleViewer, 1), ErrTokenName)
		wantErr(t, "a line break", add(system, sa.ID, "a\nb", core.RoleViewer, 1), ErrTokenName)
		wantErr(t, "81 characters", add(system, sa.ID, strings.Repeat("ü", 81), core.RoleViewer, 1), ErrTokenName)
		wantErr(t, "no such role", add(system, sa.ID, "x", "owner", 1), ErrRole)
		wantErr(t, "above the owner", add(system, sa.ID, "x", core.RoleAdmin, 1), core.ErrTokenRole)
		wantErr(t, "nobody", add(system, uuid.New(), "x", core.RoleViewer, 1), core.ErrServiceAccountNotFound)
		wantErr(t, "a user as an account", add(system, ada.ID, "x", core.RoleViewer, 1), core.ErrServiceAccountNotFound)
		if err := add(system, sa.ID, strings.Repeat("ü", 80), core.RoleEditor, core.TokenMaxDays); err != nil {
			t.Errorf("a year and a day, 80 characters: %v", err)
		}
		if _, _, err := personal(t, s, core.NewToken{User: ben.ID, Role: core.RoleViewer, Expires: time.Now().AddDate(30, 0, 0)}); err != nil {
			t.Errorf("SQL refuses 30 years: %v", err)
		}
		// Nobody with a token makes, sees or ends any, or touches users, though the service were asked.
		for name, by := range map[string]core.Actor{"an administrator's token": {Kind: core.ActorUser, ID: ada.ID, Token: uuid.New()}, "a service account": {Kind: core.ActorServiceAccount, ID: sa.ID},
			"a service account's token": {Kind: core.ActorServiceAccount, ID: sa.ID, Token: uuid.New()}, "the system with a token": {Kind: core.ActorSystem, Token: uuid.New()}, "the local principal": core.LocalActor(), "nobody": {}} {
			for what, f := range map[string]func() error{
				"a token":      func() error { return add(by, sa.ID, "x", core.RoleViewer, 1) },
				"a revocation": func() error { _, err := s.RevokeToken(itestCtx(t), by, uuid.New(), ""); return err },
				"an account":   func() error { _, err := s.AddServiceAccount(itestCtx(t), by, "y", core.RoleAdmin, ""); return err },
				"an account's role": func() error {
					r := core.RoleAdmin
					_, err := s.EditServiceAccount(itestCtx(t), by, nil, sa.ID, nil, AccountEdit{Role: &r}, "")
					return err
				},
				"a role":            func() error { return s.SetRole(itestCtx(t), by, ben.ID, core.RoleViewer, "") },
				"a disabling":       func() error { return s.SetActive(itestCtx(t), by, ben.ID, false, "") },
				"the list of users": func() error { _, err := s.UserViews(itestCtx(t), by); return err },
				"an invitation": func() error {
					_, _, err := s.InviteUser(itestCtx(t), by, nil, NewUser{Email: "x@example.org", Name: "X", Role: core.RoleAdmin}, "")
					return err
				},
				"a new password":     func() error { _, err := s.ResetPassword(itestCtx(t), by, ben, ""); return err },
				"the leaver's board": func() error { _, _, err := s.DeleteBoards(itestCtx(t), by, nil, ben.ID, 1, ""); return err },
			} {
				wantErr(t, name+": "+what, f(), core.ErrNotAdmin)
			}
		}
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT (SELECT count(*) FROM users WHERE active AND role = 'admin') || ' ' || (SELECT count(*) FROM service_accounts)"); got != "2 1" {
			t.Errorf("something was written: %s", got)
		}
		// Ten live ones for each owner; those that ended don't count.
		full := account(t, s, "Full", core.RoleViewer)
		_, first := accountToken(t, s, full.ID, core.RoleViewer)
		for range 9 {
			accountToken(t, s, full.ID, core.RoleViewer)
		}
		wantErr(t, "the 11th", add(system, full.ID, "x", core.RoleViewer, 1), core.ErrTokenMany)
		if ok, err := s.RevokeToken(itestCtx(t), system, first.ID, ""); !ok || err != nil {
			t.Fatal(err)
		}
		if ok, err := s.RevokeToken(itestCtx(t), system, first.ID, ""); ok || err != nil {
			t.Errorf("revoked twice: %v, %v", ok, err)
		}
		_, err := s.RevokeToken(itestCtx(t), system, uuid.New(), "")
		wantErr(t, "no such token", err, core.ErrTokenNotFound)
		if err := add(system, full.ID, "x", core.RoleViewer, 1); err != nil {
			t.Errorf("after one ended: %v", err)
		}
		// Names refuse what people's do, and two that a reader could take for one can't both exist.
		for what, n := range map[string]string{"invisible": "a\u200bb", "backwards": "a\u202eb", "nothing else": "\u200b", "a tab": "a\tb", "no text": "a\xffb"} {
			_, err := s.AddServiceAccount(itestCtx(t), system, n, core.RoleViewer, "")
			wantErr(t, "an account's name, "+what, err, ErrAccountName)
			wantErr(t, "a token's name, "+what, add(system, sa.ID, n, core.RoleViewer, 1), ErrTokenName)
		}
		sass := account(t, s, "Sass  Ärger", core.RoleViewer)
		for what, n := range map[string]string{"another case": "sASS  äRGER", "one space": "Sass Ärger", "a long s": "\u017fass Ärger", "wide letters": "\uff33ass Ärger", "composed otherwise": "Sass A\u0308rger", "sharp s": "Saß Ärger"} {
			_, err := s.AddServiceAccount(itestCtx(t), system, n, core.RoleViewer, "")
			wantErr(t, "a second account, "+what, err, core.ErrServiceAccountExists)
			if a, err := s.ServiceAccountByName(itestCtx(t), system, n); err != nil || a.ID != sass.ID || a.Name != "Sass  Ärger" {
				t.Errorf("by name, %s: %v, %v", what, a, err)
			}
		}
		_, err0 := s.ServiceAccountByName(itestCtx(t), system, "Sass")
		wantErr(t, "a part of a name", err0, core.ErrServiceAccountNotFound)
		// Names, whatever their case.
		_, err = s.AddServiceAccount(itestCtx(t), system, "TERRAFORM", core.RoleViewer, "")
		wantErr(t, "a name taken", err, core.ErrServiceAccountExists)
		if a, err := s.ServiceAccountByName(itestCtx(t), system, "Terraform "); err != nil || a.ID != sa.ID {
			t.Errorf("by name: %v", err)
		}
		storetest.Exec(t, tdb.SuperURL, "INSERT INTO service_accounts (org_id, id, name, name_key, role) SELECT $1, gen_random_uuid(), 'n' || i, 'n' || i, 'viewer' FROM generate_series(1, 97) i", uuid.UUID(s.o.Org))
		_, err = s.AddServiceAccount(itestCtx(t), system, "one more", core.RoleViewer, "")
		wantErr(t, "the 101st", err, core.ErrServiceAccountMany)
		// The maker's password: the version that was checked, and the maker still there.
		maker := func(v int64) error {
			_, _, err := personal(t, s, core.NewToken{ServiceAccount: sa.ID, Role: core.RoleViewer, Maker: ada.ID, PasswordVersion: v})
			return err
		}
		if err := maker(1); err != nil {
			t.Errorf("the right version: %v", err)
		}
		wantErr(t, "another password since", maker(2), core.ErrTokenPassword)
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = now() + interval '1 day' WHERE user_id = $1", ada.ID)
		wantErr(t, "a temporary password", maker(1), core.ErrTokenPassword)
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", ada.ID)
		wantErr(t, "a disabled maker", maker(1), core.ErrTokenPassword)
		// A live node that ignores tokens.
		storetest.Exec(t, tdb.SuperURL, "INSERT INTO members (instance, name, version, roles, started_at, heartbeat, capabilities) VALUES (gen_random_uuid(), 'old-node', '0', '{web}', now(), now(), '{sign_in_v1}')")
		var old *OldNodesError
		if err := add(system, sa.ID, "x", core.RoleViewer, 1); !errors.As(err, &old) || old.Names != "old-node" {
			t.Errorf("beside an older node: %v", err)
		}
	})
}

// 50 rounds each: the owner is disabled while a token is made. Whichever comes first, no live token is left.
func TestTokenRace(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, ben core.User) {
		s := node(t, tdb.AppURL, Options{})
		sa := account(t, s, "terraform", core.RoleEditor)
		for _, x := range []struct {
			name  string
			token core.NewToken
			sql   string
		}{
			{"account", core.NewToken{ServiceAccount: sa.ID, Role: core.RoleViewer}, "UPDATE service_accounts SET active = false"},
			{"person", core.NewToken{User: ben.ID, Role: core.RoleViewer}, "UPDATE users SET active = false WHERE display_name = 'Ben Ito'"},
			{"password", core.NewToken{User: ben.ID, Role: core.RoleViewer, Maker: ben.ID, PasswordVersion: 1}, "SELECT public.auth_set_password(u.id, 'x', now() + interval '1 day', 1) FROM users u WHERE u.display_name = 'Ben Ito'"},
		} {
			made := 0
			for i := range 50 {
				storetest.Exec(t, tdb.SuperURL, "UPDATE service_accounts SET active = true")
				storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true")
				storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL, version = 1")
				storetest.Exec(t, tdb.SuperURL, "DELETE FROM api_tokens")
				var wg sync.WaitGroup
				wg.Go(func() {
					time.Sleep(time.Duration(i) * 400 * time.Microsecond) // the other one has to connect first
					switch _, _, err := personal(t, s, x.token); {
					case err == nil:
						made++
					case !errors.Is(err, core.ErrTokenOwner) && !errors.Is(err, core.ErrTokenPassword):
						t.Errorf("%s: %v", x.name, err)
					}
				})
				wg.Go(func() {
					storetest.OrgExec(t, tdb.AppURL, s.o.Org, x.sql)
				})
				wg.Wait()
				if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL"); n != 0 {
					t.Fatalf("%s, round %d: a live token is left", x.name, i)
				}
			}
			if made == 0 || made == 50 {
				t.Errorf("%s: the token came first in %d of 50 rounds; both orders are wanted", x.name, made)
			}
		}
		// In order: the disabling has written and not committed; the token waits, and isn't made.
		storetest.Exec(t, tdb.SuperURL, "UPDATE service_accounts SET active = true")
		commit := storetest.InTx(t, tdb.SuperURL, "UPDATE service_accounts SET active = false")
		done := make(chan error, 1)
		go func() {
			_, _, err := personal(t, s, core.NewToken{ServiceAccount: sa.ID, Role: core.RoleViewer})
			done <- err
		}()
		waitLocked(t, tdb, 1)
		commit()
		wantErr(t, "behind a disabling", <-done, core.ErrTokenOwner)
	})
}

func waitLocked(t *testing.T, tdb *storetest.TestDB, n int64) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") < n; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("nobody waits")
		}
	}
}

// itest:tokens-definer (T11-027): pulsus_app reaches tokens through the functions only; no hash comes out; another
// organisation sees nothing; another kind of token is unknown to this release.
func TestTokensDefiner(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		sa := account(t, s, "terraform", core.RoleEditor)
		x, v := accountToken(t, s, sa.ID, core.RoleEditor)
		for _, sql := range []string{"SELECT 1 FROM api_tokens", "INSERT INTO api_tokens (name) VALUES ('')", "UPDATE api_tokens SET revoked_at = NULL", "DELETE FROM api_tokens", "DELETE FROM service_accounts",
			"SELECT public.api_tokens_end_with_owner()", "ALTER TABLE users DISABLE TRIGGER api_tokens_end"} {
			if code := storetest.OrgExecCode(t, tdb.AppURL, s.o.Org, sql); code == "" {
				t.Errorf("pulsus_app may: %s", sql)
			}
		}
		if got := storetest.OrgQueryString(t, tdb.AppURL, s.o.Org, time.Now(), "SELECT string_agg(x::text, ' ') FROM public.auth_tokens() x"); !strings.Contains(got, "terraform") || strings.Contains(got, fmt.Sprintf("%x", x.hash)) {
			t.Errorf("the list: %s", got)
		}
		other, _ := core.NewOrgID()
		storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", uuid.UUID(other))
		if n := storetest.OrgQueryInt(t, tdb.AppURL, other, time.Now(), "SELECT count(*) FROM public.auth_tokens()"); n != 0 {
			t.Error("another organisation sees the tokens")
		}
		if n := storetest.OrgQueryInt(t, tdb.AppURL, other, time.Now(), "SELECT public.auth_revoke_token($1)", v.ID); n != 0 {
			t.Error("another organisation revokes the token")
		}
		_, err := use(t, node(t, tdb.AppURL, Options{Org: other}), x)
		wantErr(t, "at another organisation's server", err, ErrTokenInvalid)
		storetest.Exec(t, tdb.SuperURL, "UPDATE api_tokens SET kind = 'narrowed'")
		_, err = use(t, s, x)
		wantErr(t, "another kind", err, ErrTokenInvalid)
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM audit_events WHERE action IN ('service_account.create', 'token.create') AND actor_kind = 'system' AND token_id IS NULL AND diff::text NOT LIKE '%terraform%' AND diff::text NOT LIKE '%production%'"); n != 2 {
			t.Errorf("%d audit events, want 2 without names", n)
		}
	})
}

// Last use is written once in 5 minutes, and never waits for whoever changes the token.
func TestTokenLastUse(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		clock := newClock()
		s := node(t, tdb.AppURL, Options{Elapsed: clock.now})
		x, _ := accountToken(t, s, account(t, s, "terraform", core.RoleEditor).ID, core.RoleEditor)
		used := func() string {
			return storetest.QueryString(t, tdb.SuperURL, "SELECT coalesce(host(last_used_ip), '-') || ' ' || coalesce(round(extract(epoch FROM now() - last_used_at) / 60)::text, '-') FROM api_tokens")
		}
		if used() != "- -" {
			t.Error("used before it was used")
		}
		look := func() {
			t.Helper()
			clock.add(freshFor)
			if _, err := use(t, s, x); err != nil {
				t.Fatal(err)
			}
		}
		look()
		if used() != "192.0.2.10 0" {
			t.Errorf("after the first use: %s", used())
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE api_tokens SET last_used_at = now() - interval '4 minutes'")
		if look(); used() != "192.0.2.10 4" {
			t.Errorf("written again within 5 minutes: %s", used())
		}
		commit := storetest.InTx(t, tdb.SuperURL, "UPDATE api_tokens SET last_used_at = now() - interval '6 minutes'")
		commit()
		commit = storetest.InTx(t, tdb.SuperURL, "UPDATE api_tokens SET name = 'held'")
		begun := time.Now()
		if look(); time.Since(begun) > time.Second {
			t.Error("a request waits for a change of its token")
		}
		commit()
		if look(); used() != "192.0.2.10 0" {
			t.Errorf("after 6 minutes: %s", used())
		}
	})
}

// itest:token-db-away: a token that was confirmed is good for 60 s, then nobody knows; never that it doesn't exist.
func TestTokenDBAway(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		url, stop := storetest.NewProxy(t, tdb.AppURL)
		clock := newClock()
		s := node(t, url, Options{Elapsed: clock.now})
		sa := account(t, s, "terraform", core.RoleEditor)
		x, _ := accountToken(t, s, sa.ID, core.RoleEditor)
		y, _ := accountToken(t, s, sa.ID, core.RoleEditor)
		z, v := accountToken(t, s, sa.ID, core.RoleEditor)
		if _, err := s.RevokeToken(itestCtx(t), system, v.ID, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := use(t, s, x); err != nil {
			t.Fatal(err)
		}
		_, err := use(t, s, z)
		wantErr(t, "a revoked one", err, ErrTokenRevoked)
		stop()
		for _, d := range []time.Duration{0, freshFor, 57 * time.Second} {
			clock.add(d)
			if k, err := use(t, s, x); err != nil || k.Role != core.RoleEditor {
				t.Errorf("within 60 s: %v", err)
			}
			_, err := use(t, s, z)
			wantErr(t, "a revoked one within 60 s", err, ErrTokenRevoked)
			_, err = use(t, s, y)
			wantErr(t, "one this server hasn't seen", err, ErrUnavailable)
		}
		clock.add(time.Second)
		for name, k := range map[string]Secret{"known": x, "revoked": z, "new": y} {
			_, err := use(t, s, k)
			wantErr(t, "after 60 s, "+name, err, ErrUnavailable)
		}
	})
}

// lateTurn for tokens (review R2-1).
func TestLateTurnKeepsNoToken(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		clock := newClock()
		s := nodeOf(t, tdb.AppURL, Options{Elapsed: clock.now}, 8)
		lateTurn(t, s.tokens, clock, ErrTokenRevoked, func() (ask, end func() error) {
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true")
			x := mustPersonal(t, s, ada.ID, core.RoleAdmin)
			return func() error { _, err := use(t, s, x); return err }, func() error {
				storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", ada.ID)
				return nil
			}
		})
	})
}

// itest:token-flood, the look-ups: 200 made-up tokens a second from one address, for some seconds. What is known there goes on, what is new
// elsewhere too, sessions and transactions as well; and a token revoked meanwhile on another node ends within 2 s.
func TestTokenFlood(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, ben core.User) {
		a, b := nodeOf(t, tdb.AppURL, Options{}, 8), node(t, tdb.AppURL, Options{})
		sa := account(t, b, "terraform", core.RoleEditor)
		steady, _ := accountToken(t, b, sa.ID, core.RoleEditor)
		ending, v := accountToken(t, b, sa.ID, core.RoleEditor)
		fresh, _ := accountToken(t, b, sa.ID, core.RoleEditor)
		cookie := ParseToken(mustSignIn(t, b, benMail, benPass).Session)
		for _, x := range []Secret{steady, ending} {
			if _, err := use(t, a, x); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := a.Session(itestCtx(t), cookie); err != nil {
			t.Fatal(err)
		}
		ctx, stop := context.WithTimeout(itestCtx(t), 6*time.Second)
		defer stop()
		var wg sync.WaitGroup
		var asked, throttled atomic.Int64
		stranger := func() Secret { _, x, _ := newSecret(core.ActorServiceAccount); return x }
		wg.Go(func() {
			tick := time.NewTicker(5 * time.Millisecond)
			defer tick.Stop()
			for i := 0; ctx.Err() == nil; i++ {
				<-tick.C
				from := home
				if i%4 == 0 { // some come from all over the place
					from = addr(i)
				}
				wg.Go(func() {
					_, err := a.Token(ctx, stranger(), from)
					var late *ThrottledError
					switch {
					case errors.As(err, &late) && late.RetryAfter > 0 && late.RetryAfter <= time.Minute:
						throttled.Add(1)
					case !errors.Is(err, ErrTokenInvalid) && !errors.Is(err, ErrBusy) && !errors.Is(err, ErrUnavailable):
						t.Errorf("a made-up token: %v", err)
					}
					asked.Add(1)
				})
			}
		})
		time.Sleep(time.Second)
		if _, err := b.RevokeToken(itestCtx(t), system, v.ID, ""); err != nil {
			t.Fatal(err)
		}
		revoked := time.Now()
		if _, err := a.Token(ctx, fresh, addr(7000)); err != nil {
			t.Errorf("a new token from elsewhere: %v", err)
		}
		for ctx.Err() == nil {
			begun := time.Now()
			if _, err := use(t, a, steady); err != nil {
				t.Fatalf("a known token at the flood's address: %v", err)
			}
			if _, err := a.Session(itestCtx(t), cookie); err != nil {
				t.Fatalf("a session: %v", err)
			}
			if _, err := use(t, a, ending); err == nil && begun.Sub(revoked) > freshFor+100*time.Millisecond {
				t.Fatalf("the revoked token still works after %v", begun.Sub(revoked))
			}
			err := a.o.DB.Tx(itestCtx(t), a.o.Org, func(ctx context.Context, tx *store.OrgTx) error { _, err := tx.AuthClock(ctx); return err })
			if err != nil {
				t.Fatal(err)
			}
			time.Sleep(50 * time.Millisecond)
		}
		wg.Wait()
		_, err := use(t, a, ending)
		wantErr(t, "the revoked token after the flood", err, ErrTokenRevoked)
		t.Logf("%d made-up tokens, %d of them held back", asked.Load(), throttled.Load())
		if n := len(a.strangers.unknown); n > maxStrangers {
			t.Errorf("%d unknown tokens are remembered", n)
		}
	})
}

// Who has tried 30 unknown tokens gets one place, waits, and is told to come back; the others go on.
func TestTokenStrangers(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		clock := newClock()
		s := node(t, tdb.AppURL, Options{Elapsed: clock.now})
		x, _ := accountToken(t, s, account(t, s, "terraform", core.RoleEditor).ID, core.RoleEditor)
		looks := &atomic.Int64{}
		look := s.tokens.look
		s.tokens.look = func(ctx context.Context, h [32]byte) (knownToken, time.Time, bool, error) {
			looks.Add(1)
			return look(ctx, h)
		}
		_, one, _ := newSecret(core.ActorServiceAccount)
		for range 100 { // the same wrong one again and again costs one look-up in 5 s, and holds nobody back
			_, err := use(t, s, one)
			wantErr(t, "unknown", err, ErrTokenInvalid)
		}
		if looks.Load() != 1 {
			t.Errorf("%d look-ups for one token", looks.Load())
		}
		clock.add(askAgain)
		if _, err := use(t, s, one); !errors.Is(err, ErrTokenInvalid) || looks.Load() != 2 {
			t.Error("it isn't asked about again after 5 s")
		}
		for range maxTries {
			_, k, _ := newSecret(core.ActorServiceAccount)
			_, _ = use(t, s, k)
		}
		if s.strangers.tooMany(addressKey(home)) == 0 {
			t.Fatal("the address isn't held back")
		}
		// Its one place is taken and all who may wait do: the next is refused at once.
		if _, err := s.Token(itestCtx(t), x, addr(3)); err != nil {
			t.Errorf("another address: %v", err)
		}
		clock.add(freshFor)
		release := make(chan struct{})
		s.tokens.look = func(ctx context.Context, h [32]byte) (knownToken, time.Time, bool, error) {
			if h == x.hash {
				return look(ctx, h)
			}
			<-release
			return knownToken{}, time.Time{}, false, nil
		}
		var wg sync.WaitGroup
		var late atomic.Int64
		for range slowWaiting + 10 {
			wg.Go(func() {
				_, k, _ := newSecret(core.ActorServiceAccount)
				_, err := use(t, s, k)
				var x *ThrottledError
				if errors.As(err, &x) {
					late.Add(1)
				}
			})
		}
		for deadline := time.Now().Add(2 * time.Second); late.Load() < 9; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Errorf("%d are refused at once, want 9", late.Load())
				break
			}
		}
		// With every place for first look-ups taken, by others too, a token that is known is asked about all the same, at that address.
		wg.Go(func() {
			_, k, _ := newSecret(core.ActorServiceAccount)
			_, _ = s.Token(itestCtx(t), k, addr(4))
		})
		for deadline := time.Now().Add(2 * time.Second); len(s.tokens.turns.first.c) < cap(s.tokens.turns.first.c); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the places for first look-ups aren't taken")
			}
		}
		if _, err := use(t, s, x); err != nil {
			t.Errorf("a token in memory, at the address: %v", err)
		}
		close(release)
		wg.Wait()
		s.tokens.look = look
		clock.add(triesFor)
		if s.strangers.tooMany(addressKey(home)) != 0 {
			t.Error("still held back after a minute")
		}
		// 20 at once for each token.
		var leave []func()
		id := uuid.New()
		for range maxRunning {
			f, ok := s.EnterToken(id)
			if !ok {
				t.Fatal("refused before 20")
			}
			leave = append(leave, f)
		}
		if _, ok := s.EnterToken(id); ok {
			t.Error("the 21st gets in")
		}
		if _, ok := s.EnterToken(uuid.New()); !ok {
			t.Error("another token doesn't")
		}
		leave[0]()
		leave[0]()
		if _, ok := s.EnterToken(id); !ok {
			t.Error("not after one has left")
		}
		if _, ok := s.EnterToken(id); ok {
			t.Error("leaving twice counts twice")
		}
	})
}

// What the log and the metrics say of tokens: a refusal once a minute for each address and reason, an end that comes near once a day, and never a
// token or its hash.
func TestTokenLog(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		clock := newClock()
		var log bytes.Buffer
		reg := prometheus.NewRegistry()
		s := node(t, tdb.AppURL, Options{Elapsed: clock.now, Registerer: reg, Logger: slog.New(slog.NewTextHandler(&log, nil))})
		text, v, err := s.AddServiceAccountToken(itestCtx(t), system, nil, account(t, s, "terraform", core.RoleEditor).ID, NewToken{"production", core.RoleEditor, 15}, "")
		if err != nil {
			t.Fatal(err)
		}
		lines := func(what string, n int, parts ...string) {
			t.Helper()
			got := 0
			for l := range strings.Lines(log.String()) {
				if strings.Contains(l, "msg="+what+" ") {
					got++
					for _, p := range parts {
						if !strings.Contains(l, p) {
							t.Errorf("%s: %s, want %s", what, l, p)
						}
					}
				}
			}
			if got != n {
				t.Errorf("%d lines of %s, want %d:\n%s", got, what, n, log.String())
			}
		}
		look := func() {
			t.Helper()
			if _, err := use(t, s, parseSecret(text)); err != nil {
				t.Fatal(err)
			}
		}
		look()
		lines("token_expiring", 0)
		storetest.Exec(t, tdb.SuperURL, "UPDATE api_tokens SET expires_at = now() + interval '13 days'")
		clock.add(freshFor)
		look()
		clock.add(23 * time.Hour)
		look()
		lines("token_expiring", 1, "token_id="+v.ID.String(), "expires_at=")
		clock.add(2 * time.Hour)
		look()
		lines("token_expiring", 2)

		for range 3 {
			s.TokenResult(itestCtx(t), "token.revoked", v.ID, home, "r1")
			s.TokenResult(itestCtx(t), "ok", v.ID, home, "r1")
		}
		lines("token_refused", 1, "reason=token.revoked", "address=192.0.2.10", "token_id="+v.ID.String(), "request_id=r1")
		s.TokenResult(itestCtx(t), "token.invalid", uuid.Nil, home, "r2")
		s.TokenResult(itestCtx(t), "token.revoked", v.ID, addr(1), "r3")
		lines("token_refused", 3)
		clock.add(time.Minute)
		s.TokenResult(itestCtx(t), "token.revoked", v.ID, home, "r4")
		lines("token_refused", 4)
		if strings.Contains(log.String(), text[12:]) || strings.Contains(log.String(), fmt.Sprintf("%x", parseSecret(text).hash)) {
			t.Error("the log holds the token or its hash")
		}
		counts := map[string]float64{}
		fams, err := reg.Gather()
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range fams {
			if f.GetName() == "dash_token_requests_total" {
				for _, m := range f.GetMetric() {
					counts[m.GetLabel()[0].GetValue()] = m.GetCounter().GetValue()
				}
			}
		}
		if counts["token.revoked"] != 5 || counts["ok"] != 3 || counts["token.invalid"] != 1 {
			t.Errorf("dash_token_requests_total: %v", counts)
		}
	})
}
