//go:build itest

package auth

import (
	"context"
	"encoding/base64"
	"errors"
	"net/netip"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Only these throwaway databases have the users of the tests.
const (
	adaMail  = "ada@example.org"
	adaPass  = "correct horse battery"
	benMail  = "ben@example.org"
	benPass  = "zebra teich 41 lampe" // #nosec G101 -- a password of a throwaway database
	wrong    = "not the password at all"
	nextPass = "a quite other sentence" // #nosec G101 -- a password of a throwaway database
)

var (
	home   = netip.MustParseAddr("192.0.2.10")
	system = core.Actor{Kind: core.ActorSystem}
)

// The hashes cost next to nothing here; TestPasswordHash holds the real cost.
func TestMain(m *testing.M) {
	cost = params{memory: 64, time: 1, lanes: 1}
	os.Exit(m.Run())
}

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func migrate(t *testing.T, tdb *storetest.TestDB) {
	t.Helper()
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatal(err)
	}
}

var deviceKey = []byte("the key of these throwaway databases")

// node is one server's service on its own pool.
func node(t *testing.T, url string, o Options) *Service {
	t.Helper()
	return nodeOf(t, url, o, 16)
}

// nodeOf is node with a pool of that size.
func nodeOf(t *testing.T, url string, o Options, pool int32) *Service {
	t.Helper()
	db, err := store.Open(itestCtx(t), url, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	o.DB = db
	if o.Org.IsZero() {
		install, err := db.InstallState(itestCtx(t))
		if err != nil {
			t.Fatal(err)
		}
		o.Org = install.BootstrapOrg
	}
	if o.DeviceKeys == nil {
		o.DeviceKeys = [][]byte{deviceKey}
	}
	if !o.Proxies.Set() {
		o.Proxies = NewProxies(nil)
	}
	s, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func setSwitch(t *testing.T, tdb *storetest.TestDB, on bool) {
	t.Helper()
	storetest.Exec(t, tdb.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
}

func addUser(t *testing.T, s *Service, email, name, role, password string) core.User {
	t.Helper()
	u, err := s.AddUser(itestCtx(t), system, NewUser{Email: email, Name: name, Role: role, Password: password}, "")
	if err != nil {
		t.Fatalf("add a user: %v", err)
	}
	return u
}

// each runs f with a database of the two administrators Ada and Ben on every cluster.
func each(t *testing.T, f func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			tdb := storetest.NewDB(t, c)
			migrate(t, tdb)
			s := node(t, tdb.AppURL, Options{})
			f(t, tdb, addUser(t, s, adaMail, "Ada Okafor", core.RoleAdmin, adaPass), addUser(t, s, benMail, "Ben Ito", core.RoleAdmin, benPass))
		})
	}
}

func signIn(t *testing.T, s *Service, email, password string, from netip.Addr, device string) (SignedIn, error) {
	t.Helper()
	return s.SignIn(itestCtx(t), SignIn{Email: email, Password: password, Address: from, Device: ParseDevice(device)})
}

func mustSignIn(t *testing.T, s *Service, email, password string) SignedIn {
	t.Helper()
	out, err := signIn(t, s, email, password, home, "")
	if err != nil {
		t.Fatalf("sign in: %v", err)
	}
	return out
}

func wantErr(t *testing.T, what string, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Errorf("%s: %v, want %v", what, err, want)
	}
}

// wantWait expects a refusal that asks for a wait of d.
func wantWait(t *testing.T, what string, err error, d time.Duration) {
	t.Helper()
	var th *ThrottledError
	if !errors.As(err, &th) || th.RetryAfter != d {
		t.Errorf("%s: %v, want a wait of %v", what, err, d)
		if th != nil {
			t.Errorf("  it asks for %v", th.RetryAfter)
		}
	}
}

// itest:sign-in-same-answer (#60 §3): unknown, disabled, wrong and expired are one error after one hash run each.
func TestSignInSameAnswer(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, ben core.User) {
		s := node(t, tdb.AppURL, Options{})
		cleo := addUser(t, s, "cleo@example.org", "Cleo Marsh", core.RoleViewer, adaPass)
		temporary, err := s.ResetPassword(itestCtx(t), system, cleo, "")
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = now() - interval '1 second' WHERE user_id = $1", cleo.ID)
		dora := addUser(t, s, "dora@example.org", "Dora Lind", core.RoleViewer, adaPass)
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET hash = 'nonsense' WHERE user_id = $1", dora.ID)
		if err := s.SetActive(itestCtx(t), system, ben.ID, false, ""); err != nil {
			t.Fatal(err)
		}
		madeUp := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
		for i, c := range [][3]string{{"unknown", "nobody@example.org", wrong}, {"disabled, right password", benMail, benPass}, {"wrong", adaMail, wrong},
			{"expired temporary", cleo.Email, temporary}, {"unusable hash", dora.Email, adaPass}, {"not an e-mail", "\x00", wrong}, {"unknown again", "nobody@example.org", wrong}, {"wrong again", adaMail, wrong}} {
			device := ""
			if i%2 == 0 {
				device = madeUp
			}
			before := s.gate.runs.Load()
			looks := s.deviceLooks.Load()
			_, err := signIn(t, s, c[1], c[2], home, device)
			if err != ErrSignIn { //nolint:errorlint // the very same error, nothing wrapped that could tell
				t.Errorf("%s: %v", c[0], err)
			}
			if n := s.gate.runs.Load() - before; n != 1 {
				t.Errorf("%s: %d hash runs, want 1", c[0], n)
			}
			// A made-up cookie must not cost a question only for those who have an account.
			if n := s.deviceLooks.Load() - looks; n != 1 {
				t.Errorf("%s with device %q: %d questions for the device, want 1", c[0], device, n)
			}
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sessions"); n != 0 {
			t.Errorf("%d sessions", n)
		}
	})
}

// A temporary password opens no session (#60 §4): it needs an own one that keeps the rules, in one request.
func TestTemporaryPasswordNeedsOwn(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, ben core.User) {
		s := node(t, tdb.AppURL, Options{})
		dev := mustSignIn(t, s, benMail, benPass)
		temporary, err := s.ResetPassword(itestCtx(t), system, ben, "")
		if err != nil {
			t.Fatal(err)
		}
		if until := storetest.QueryString(t, tdb.SuperURL, "SELECT (temporary_until BETWEEN now() + interval '71 hours' AND now() + interval '72 hours')::text FROM user_passwords WHERE user_id = $1", ben.ID); until != "true" {
			t.Error("a temporary password isn't valid for 72 h")
		}
		in := SignIn{Email: benMail, Password: temporary, Address: home, Device: ParseDevice(dev.Device)}
		for range 20 { // right each time, so never a failure
			_, err = s.SignIn(itestCtx(t), in)
			wantErr(t, "without an own password", err, ErrChangeRequired)
		}
		for own, rule := range map[string]string{"short": "length", temporary: "same", "Ben Ito for ever and ever": "name"} {
			in.New = own
			var weak *WeakError
			if _, err = s.SignIn(itestCtx(t), in); !errors.As(err, &weak) || weak.Rule != rule {
				t.Errorf("an own password against the rule %s: %v", rule, err)
			}
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT (SELECT count(*) FROM sessions) + (SELECT count(*) FROM sign_in_failures)"); n != 0 {
			t.Errorf("%d sessions and counters after refusals, want 0", n)
		}
		in.New = nextPass
		out, err := s.SignIn(itestCtx(t), in)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Session(itestCtx(t), ParseToken(out.Session)); err != nil {
			t.Errorf("the session: %v", err)
		}
		_, err = signIn(t, s, benMail, temporary, home, "")
		wantErr(t, "the temporary password again", err, ErrSignIn)
		mustSignIn(t, s, benMail, nextPass)
		// With an own password new_password is not read: nobody changes one without a session.
		if _, err := s.SignIn(itestCtx(t), SignIn{Email: benMail, Password: nextPass, New: adaPass, Address: home}); err != nil {
			t.Fatal(err)
		}
		mustSignIn(t, s, benMail, nextPass)
	})
}

// A hash of a lower cost is replaced when its owner signs in.
func TestRehash(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		was := cost
		cost = params{memory: 128, time: 1, lanes: 1}
		defer func() { cost = was }()
		out := mustSignIn(t, s, adaMail, adaPass)
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT (hash LIKE '$argon2id$v=19$m=128,t=1,p=1$%')::text || version FROM user_passwords WHERE user_id = $1", ada.ID); got != "true2" {
			t.Errorf("the hash has the new cost and version: %s, want true2", got)
		}
		if _, err := s.Session(itestCtx(t), ParseToken(out.Session)); err != nil {
			t.Errorf("the session of that sign-in: %v", err)
		}
		mustSignIn(t, s, adaMail, adaPass)
	})
}

// itest:sessions-definer (#60 §2, T11-027).
func TestSessionsDefiner(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s := node(t, tdb.AppURL, Options{})
		out := mustSignIn(t, s, adaMail, adaPass)
		org := uuid.UUID(s.o.Org)
		for _, sql := range []string{"SELECT 1 FROM sessions", "SELECT 1 FROM user_passwords", "INSERT INTO sessions (sid_hash) VALUES ('')", "DELETE FROM sessions",
			"UPDATE sessions SET idle_expires_at = now()", "UPDATE user_passwords SET hash = ''", "DELETE FROM user_passwords", "DELETE FROM users",
			"UPDATE install_state SET sign_in_since = NULL", "DELETE FROM install_state"} {
			if code := storetest.OrgExecCode(t, tdb.AppURL, org, sql); code != "42501" {
				t.Errorf("pulsus_app: %s: SQLSTATE %q, want 42501", sql, code)
			}
		}
		// The local principal's id can't be a user's, for anyone.
		if code := storetest.ExecCode(t, tdb.SuperURL, "UPDATE users SET id = '00000000-0000-0000-0000-000000000001' WHERE id = $1", ben.ID); code != "23514" && code != "23503" {
			t.Errorf("a user with the local principal's id: SQLSTATE %q", code)
		}
		if code := storetest.ExecCode(t, tdb.SuperURL, `INSERT INTO users (org_id, id, email, display_name, role)
			VALUES ($1, '00000000-0000-0000-0000-000000000001', 'x@y', 'x', 'admin')`, org); code != "23514" {
			t.Errorf("a new user with the local principal's id: SQLSTATE %q, want 23514", code)
		}
		// The look-up binds no organisation.
		hash := ParseToken(out.Session).hash
		row, err := s.o.DB.LookupSession(itestCtx(t), hash)
		if err != nil || row == nil || row.User != ada.ID || row.Org != s.o.Org || row.Role != core.RoleAdmin {
			t.Fatalf("the look-up without an organisation: %+v, %v", row, err)
		}
		if row, err := s.o.DB.LookupSession(itestCtx(t), [32]byte{1}); err != nil || row != nil {
			t.Errorf("an unknown session: %+v, %v", row, err)
		}
		// Another organisation reaches neither the password nor the user, and a session of another organisation
		// is none here.
		b := uuid.New()
		storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'b', 'B')", b)
		other := node(t, tdb.AppURL, Options{Org: core.OrgID(b)})
		err = other.o.DB.Tx(itestCtx(t), core.OrgID(b), func(ctx context.Context, tx *store.OrgTx) error {
			if _, found, err := tx.Password(ctx, adaMail); found || err != nil {
				t.Errorf("the password from another organisation: found %v, %v", found, err)
			}
			if _, ok, err := tx.SetPassword(ctx, ada.ID, "x", nil, 1); ok || err != nil {
				t.Errorf("a password set from another organisation: %v, %v", ok, err)
			}
			if own, err := tx.OwnPasswords(ctx); len(own) != 0 || err != nil {
				t.Errorf("own passwords from another organisation: %d, %v", len(own), err)
			}
			if ok, err := tx.OpenSession(ctx, store.NewSession{User: ada.ID, PasswordVersion: 1, SIDHash: [32]byte{2}}); ok || err != nil {
				t.Errorf("a session opened from another organisation: %v, %v", ok, err)
			}
			if n, err := tx.CloseUserSessions(ctx, ada.ID); n != 0 || err != nil {
				t.Errorf("sessions closed from another organisation: %d, %v", n, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		_, err = other.Session(itestCtx(t), ParseToken(out.Session))
		wantErr(t, "a session of another organisation", err, ErrNoSession)
		// Naming the first organisation while the second is bound is no way round.
		for _, sql := range []string{"SELECT public.auth_open_session($1, $2, 1, sha256('x'), NULL)::text", "SELECT public.auth_close_user_sessions($1, $2, NULL)::text"} {
			if got := storetest.BoundQueryString(t, tdb.AppURL, b, sql, org, ada.ID); got != "false" && got != "0" {
				t.Errorf("%s with another organisation bound: %s", sql, got)
			}
		}
		// A stale version writes nothing and opens nothing.
		err = s.o.DB.Tx(itestCtx(t), s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
			for _, v := range []int64{0, 2} {
				if _, ok, err := tx.SetPassword(ctx, ada.ID, "x", nil, v); ok || err != nil {
					t.Errorf("a password over version %d: %v, %v", v, ok, err)
				}
			}
			if ok, err := tx.OpenSession(ctx, store.NewSession{User: ada.ID, PasswordVersion: 2, SIDHash: [32]byte{3}}); ok || err != nil {
				t.Errorf("a session with a stale version: %v, %v", ok, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		mustSignIn(t, s, adaMail, adaPass)
		// The functions themselves refuse a temporary password and a disabled user, whatever the server asks.
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = now() + interval '1 hour' WHERE user_id = $1", ben.ID)
		err = s.o.DB.Tx(itestCtx(t), s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
			if ok, err := tx.OpenSession(ctx, store.NewSession{User: ben.ID, PasswordVersion: 1, SIDHash: [32]byte{4}}); ok || err != nil {
				t.Errorf("a session with a temporary password: %v, %v", ok, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", ada.ID)
		if row, err := s.o.DB.LookupSession(itestCtx(t), hash); err != nil || row != nil {
			t.Errorf("the session of a disabled user: %+v, %v", row, err)
		}
	})
}

// itest:auth-prune (#60 §2): over two organisations, none bound, exactly what has run out goes.
func TestAuthPrune(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES (gen_random_uuid(), 'b', 'B')")
		storetest.Exec(t, tdb.SuperURL, "INSERT INTO users (org_id, id, email, display_name, role) SELECT id, gen_random_uuid(), 'p@example.org', 'keep', 'viewer' FROM orgs")
		const users = " FROM users WHERE display_name = 'keep'"
		for _, x := range []struct{ label, idle, absolute string }{{"keep", "1 minute", "1 day"}, {"idle", "-1 second", "1 day"}, {"old", "1 day", "-1 second"}} {
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO sessions (sid_hash, org_id, user_id, method, auth_time, idle_expires_at, absolute_expires_at)
				SELECT sha256(convert_to($1 || org_id::text, 'UTF8')), org_id, id, 'password', now(), now() + $2::text::interval, now() + $3::text::interval`+users, x.label, x.idle, x.absolute)
		}
		for _, x := range []struct{ label, first, next string }{{"keep", "-23 hours", "-23 hours"}, {"keep-waiting", "-2 days", "1 minute"}, {"old", "-25 hours", "-2 hours"}} {
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO sign_in_failures (org_id, key, failures, first_at, next_at)
				SELECT org_id, convert_to($1, 'UTF8'), 3, now() + $2::text::interval, now() + $3::text::interval`+users, x.label, x.first, x.next)
		}
		for _, x := range []struct{ label, last string }{{"keep", "-179 days"}, {"old", "-181 days"}} {
			storetest.Exec(t, tdb.SuperURL, `INSERT INTO known_devices (org_id, user_id, device_hash, last_used_at)
				SELECT org_id, id, sha256(convert_to($1, 'UTF8')), now() + $2::text::interval`+users, x.label, x.last)
		}
		n, err := s.o.DB.PruneAuth(itestCtx(t))
		if err != nil || n != (store.AuthPruned{Sessions: 4, Failures: 2, Devices: 2}) {
			t.Errorf("pruned %+v, %v; want 4 sessions, 2 counters, 2 devices", n, err)
		}
		if got := storetest.QueryString(t, tdb.SuperURL, `SELECT (SELECT count(*) FROM sessions WHERE sid_hash = sha256(convert_to('keep' || org_id::text, 'UTF8'))) || ' '
			|| (SELECT count(*) FROM sign_in_failures WHERE convert_from(key, 'UTF8') LIKE 'keep%') || ' ' || (SELECT count(*) FROM known_devices)`); got != "2 4 2" {
			t.Errorf("left: %s, want 2 4 2", got)
		}
	})
}
