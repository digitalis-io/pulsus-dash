//go:build itest

package auth

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:session-lifecycle (#60 §2): what ends a session, on this server at once and on another within 2 s.
func TestSessionLifecycle(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		clock := newClock()
		a, b := node(t, tdb.AppURL, Options{Elapsed: clock.now}), node(t, tdb.AppURL, Options{Elapsed: clock.now})
		// ended opens two sessions of Ada's known to both servers and expects end, on a, to end the first; both says
		// whether the second goes too.
		ended := func(what string, both bool, end func(first SignedIn) error) {
			t.Helper()
			ss := []SignedIn{mustSignIn(t, a, adaMail, adaPass), mustSignIn(t, b, adaMail, adaPass)}
			for _, x := range ss {
				for _, s := range []*Service{a, b} {
					if got, err := s.Session(itestCtx(t), ParseToken(x.Session)); err != nil || got.User != ada.ID {
						t.Fatalf("%s: a new session: %v", what, err)
					}
				}
			}
			if err := end(ss[0]); err != nil {
				t.Fatalf("%s: %v", what, err)
			}
			check := func(s *Service, where string) {
				t.Helper()
				for i, x := range ss {
					_, err := s.Session(itestCtx(t), ParseToken(x.Session))
					if gone := errors.Is(err, ErrNoSession); gone != (i == 0 || both) || (!gone && err != nil) {
						t.Errorf("%s: session %d on %s: %v", what, i+1, where, err)
					}
				}
			}
			check(a, "this server, at once")
			clock.add(2 * time.Second)
			check(b, "the other server, 2 s later")
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true")
		}
		ended("sign-out here", false, func(x SignedIn) error { return a.SignOut(itestCtx(t), ParseToken(x.Session), false, netip.Addr{}, "") })
		ended("sign-out everywhere", true, func(x SignedIn) error { return a.SignOut(itestCtx(t), ParseToken(x.Session), true, netip.Addr{}, "") })
		ended("disabled", true, func(SignedIn) error { return a.SetActive(itestCtx(t), system, ada.ID, false, "") })
		ended("reset", true, func(SignedIn) error {
			ada2, _ := a.UserByEmail(itestCtx(t), adaMail)
			if _, err := a.ResetPassword(itestCtx(t), system, ada2, ""); err != nil {
				return err
			}
			return nil
		})
		if err := a.SetPassword(itestCtx(t), system, ada, adaPass, ""); err != nil {
			t.Fatal(err)
		}
		ended("set-password", true, func(SignedIn) error { return a.SetPassword(itestCtx(t), system, ada, adaPass, "") })
		ended("idle", false, func(x SignedIn) error {
			h := ParseToken(x.Session).hash
			storetest.Exec(t, tdb.SuperURL, "UPDATE sessions SET idle_expires_at = now() WHERE sid_hash = $1", h[:])
			clock.add(2 * time.Second)
			return nil
		})
		ended("14 days", false, func(x SignedIn) error {
			h := ParseToken(x.Session).hash
			storetest.Exec(t, tdb.SuperURL, "UPDATE sessions SET absolute_expires_at = now() WHERE sid_hash = $1", h[:])
			clock.add(2 * time.Second)
			return nil
		})

		// A new role holds on the other server within 2 s; the session goes on.
		x := mustSignIn(t, a, benMail, benPass)
		role := func(s *Service) string {
			got, err := s.Session(itestCtx(t), ParseToken(x.Session))
			if err != nil {
				t.Fatal(err)
			}
			return got.Principal().Role
		}
		if role(a) != core.RoleAdmin || role(b) != core.RoleAdmin {
			t.Error("Ben isn't an administrator")
		}
		if err := a.SetRole(itestCtx(t), system, ben.ID, core.RoleViewer, ""); err != nil {
			t.Fatal(err)
		}
		if role(a) != core.RoleViewer {
			t.Error("this server still has the old role")
		}
		clock.add(2 * time.Second)
		if role(b) != core.RoleViewer {
			t.Error("the other server still has the old role after 2 s")
		}
		wantErr(t, "an empty cookie", func() error { _, err := a.Session(itestCtx(t), ParseToken("")); return err }(), ErrNoSession)
	})
}

// Both expiries as they are set, and the idle one moved by use, at most to the absolute one.
func TestSessionExpiries(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		x := mustSignIn(t, s, adaMail, adaPass)
		h := ParseToken(x.Session).hash
		left := func() string {
			return storetest.QueryString(t, tdb.SuperURL, `SELECT round(extract(epoch FROM idle_expires_at - now()) / 3600) || ' ' ||
				round(extract(epoch FROM absolute_expires_at - now()) / 3600) FROM sessions WHERE sid_hash = $1`, h[:])
		}
		if got := left(); got != "72 336" {
			t.Errorf("a new session has %s hours, want 72 336", got)
		}
		look := func() {
			s.sessions.drop([32]byte{})
			s.sessions.m = map[[32]byte]remembered[knownSession]{}
			if _, err := s.Session(itestCtx(t), ParseToken(x.Session)); err != nil {
				t.Fatal(err)
			}
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE sessions SET idle_expires_at = now() + interval '1 hour'")
		look()
		if got := left(); got != "72 336" {
			t.Errorf("used an hour before the end it has %s hours, want 72 336", got)
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE sessions SET idle_expires_at = now() + interval '1 hour', absolute_expires_at = now() + interval '2 hours'")
		look()
		if got := left(); got != "2 2" {
			t.Errorf("used 2 hours before the absolute end it has %s hours, want 2 2", got)
		}
	})
}

// No session under an id the browser brought: a new random one, and the old one ends (fixation). A device's cookie
// is kept only when this server gave it.
func TestSessionFixation(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		planted, _, err := newToken()
		if err != nil {
			t.Fatal(err)
		}
		in := SignIn{Email: adaMail, Password: adaPass, Address: home, Session: ParseToken(planted), Device: ParseDevice(planted)}
		first, err := s.SignIn(itestCtx(t), in)
		if err != nil {
			t.Fatal(err)
		}
		if first.Session == planted || first.Device == planted || first.Device == "" {
			t.Error("a planted id was used")
		}
		_, err = s.Session(itestCtx(t), ParseToken(planted))
		wantErr(t, "the planted id", err, ErrNoSession)
		in.Session, in.Device = ParseToken(first.Session), ParseDevice(first.Device)
		if _, err := s.Session(itestCtx(t), in.Session); err != nil {
			t.Fatal(err)
		}
		second, err := s.SignIn(itestCtx(t), in)
		if err != nil {
			t.Fatal(err)
		}
		if second.Session == first.Session || second.Device != first.Device {
			t.Error("the second sign-in reuses the session, or replaces the device's cookie")
		}
		_, err = s.Session(itestCtx(t), ParseToken(first.Session))
		wantErr(t, "the session before", err, ErrNoSession)
		// Ids are stored as hashes only.
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sessions WHERE sid_hash::text LIKE '%' || encode(convert_to($1, 'UTF8'), 'hex') || '%'", second.Session); n != 0 {
			t.Error("a session's id is stored")
		}
	})
}

// 50 rounds each: the user is disabled, or the password changed, between the check of the password and the
// opening of the session. Whichever comes first, no session of the old password is left. The change starts a
// little later each round, so that both orders come up.
func TestSessionRace(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		live := func() int64 {
			return storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sessions WHERE user_id = $1", ada.ID)
		}
		fresh := func() {
			t.Helper()
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET active = true")
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM sign_in_failures")
			if err := s.SetPassword(itestCtx(t), system, ada, adaPass, ""); err != nil {
				t.Fatal(err)
			}
		}
		for name, change := range map[string]func() error{
			"disabled":         func() error { return s.SetActive(itestCtx(t), system, ada.ID, false, "") },
			"another password": func() error { return s.SetPassword(itestCtx(t), system, ada, nextPass, "") },
		} {
			// In order: the change lands exactly between the two.
			fresh()
			a, err := s.begin(itestCtx(t), adaMail, home, Device{})
			if err != nil {
				t.Fatal(err)
			}
			if ok, err := s.check(itestCtx(t), a, adaPass); err != nil || !ok {
				t.Fatalf("%s: the check: %v, %v", name, ok, err)
			}
			if err := change(); err != nil {
				t.Fatal(err)
			}
			if _, err := s.signIn(itestCtx(t), a, SignIn{Email: adaMail, Password: adaPass, Address: home}); !errors.Is(err, errChanged) || live() != 0 {
				t.Errorf("%s between the check and the session: %v, %d sessions", name, err, live())
			}
			fresh()
			begun := time.Now()
			mustSignIn(t, s, adaMail, adaPass)
			step := time.Since(begun) / 25
			opened := 0
			for i := range 50 {
				fresh()
				var wg sync.WaitGroup
				wg.Go(func() {
					_, err := s.SignIn(itestCtx(t), SignIn{Email: adaMail, Password: adaPass, Address: home})
					if err == nil {
						opened++
					} else if !errors.Is(err, ErrSignIn) {
						t.Errorf("%s at the same time: %v", name, err)
					}
				})
				wg.Go(func() {
					time.Sleep(time.Duration(i) * step)
					if err := change(); err != nil {
						t.Errorf("%s: %v", name, err)
					}
				})
				wg.Wait()
				if n := live(); n != 0 {
					t.Fatalf("%s: %d sessions are left", name, n)
				}
			}
			if opened == 0 || opened == 50 {
				t.Errorf("%s: the sign-in came first in %d of 50 rounds; both orders are wanted", name, opened)
			}
		}
	})
}

// A disabling that has written but not committed yet: the opening waits for it, and then opens nothing.
func TestOpenWaitsForDisabling(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		commit := storetest.InTx(t, tdb.SuperURL, "UPDATE users SET active = false WHERE id = $1", ada.ID)
		opened := make(chan bool, 1)
		go func() {
			var ok bool
			err := s.o.DB.Tx(itestCtx(t), s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				ok, err = tx.OpenSession(ctx, store.NewSession{User: ada.ID, PasswordVersion: 1, SIDHash: [32]byte{1}})
				return err
			})
			if err != nil {
				t.Errorf("open: %v", err)
			}
			opened <- ok
		}()
		for deadline := time.Now().Add(20 * time.Second); storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'") == 0; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the opening doesn't wait")
			}
		}
		commit()
		if <-opened {
			t.Error("a session for a user who was just disabled")
		}
	})
}

// A user who is enabled again has no session from before.
func TestEnabledAgain(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		x := mustSignIn(t, s, adaMail, adaPass)
		for _, active := range []bool{false, true} {
			if err := s.SetActive(itestCtx(t), system, ada.ID, active, ""); err != nil {
				t.Fatal(err)
			}
		}
		_, err := s.Session(itestCtx(t), ParseToken(x.Session))
		wantErr(t, "the session from before", err, ErrNoSession)
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM known_devices WHERE user_id = $1", ada.ID); n != 0 {
			t.Errorf("%d devices are still known", n)
		}
	})
}

// A rehash or a change by the user between the check and the session is tried once more, not refused.
func TestSignInRetriesOnce(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		var once sync.Once
		s.gate.wait = time.Minute
		// The clock is read inside begin; the version moves after it, before the session opens.
		s.o.Now = func() time.Time {
			once.Do(func() {
				storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET version = version + 1 WHERE user_id = $1", ada.ID)
			})
			return time.Now()
		}
		mustSignIn(t, s, adaMail, adaPass)
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sign_in_failures"); n != 0 {
			t.Errorf("%d counters are left", n)
		}
	})
}

// itest:session-db-away (#60 §2): without the database a session known to be good is served for 60 s, then nobody
// knows (503); never that there is none (401). The switch never falls back to off.
func TestSessionDBAway(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		setSwitch(t, tdb, true)
		url, stop := storetest.NewProxy(t, tdb.AppURL)
		clock := newClock()
		s := node(t, url, Options{Elapsed: clock.now, On: true})
		x, y := mustSignIn(t, s, adaMail, adaPass), mustSignIn(t, s, benMail, benPass)
		if _, err := s.Session(itestCtx(t), ParseToken(x.Session)); err != nil {
			t.Fatal(err)
		}
		stop()
		for _, d := range []time.Duration{0, freshFor, 30 * time.Second, 60*time.Second - freshFor - 30*time.Second - time.Millisecond} {
			clock.add(d)
			if _, err := s.Session(itestCtx(t), ParseToken(x.Session)); err != nil {
				t.Errorf("within 60 s: %v", err)
			}
			if s.readSwitch(itestCtx(t)); !s.On() {
				t.Error("sign-in is taken for off")
			}
		}
		_, err := s.Session(itestCtx(t), ParseToken(y.Session))
		wantErr(t, "a session this server hasn't seen", err, ErrUnavailable)
		for range 2 {
			clock.add(time.Millisecond)
			_, err = s.Session(itestCtx(t), ParseToken(x.Session))
			wantErr(t, "after 60 s", err, ErrUnavailable)
			if s.readSwitch(itestCtx(t)); !s.On() {
				t.Error("sign-in is taken for off after 60 s")
			}
			clock.add(time.Hour)
		}
		_, err = s.SignIn(itestCtx(t), SignIn{Email: adaMail, Password: adaPass, Address: home})
		if err == nil || errors.Is(err, ErrSignIn) {
			t.Errorf("a sign-in without the database: %v", err)
		}
	})
}

// The switch holds within 2 s, also where nobody asks. A question the database leaves open delays no request.
func TestSwitch(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		ctx, stop := context.WithCancel(itestCtx(t))
		ended := make(chan struct{})
		go func() {
			defer close(ended)
			s.Watch(ctx)
		}()
		quick := func() bool {
			t.Helper()
			begun := time.Now()
			on := s.On()
			if d := time.Since(begun); d > 100*time.Millisecond {
				t.Errorf("the question took %v", d)
			}
			return on
		}
		follows := func(want bool, within time.Duration) {
			t.Helper()
			for deadline := time.Now().Add(within); quick() != want; time.Sleep(20 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatalf("the switch isn't %v after %v", want, within)
				}
			}
		}
		for _, on := range []bool{true, false, true} {
			setSwitch(t, tdb, on)
			follows(on, 2*time.Second)
		}
		// The database hangs: what was known stays, at once.
		commit := storetest.InTx(t, tdb.SuperURL, "LOCK TABLE install_state IN ACCESS EXCLUSIVE MODE")
		for range 30 {
			if !quick() {
				t.Fatal("sign-in is taken for off")
			}
			time.Sleep(100 * time.Millisecond)
		}
		commit()
		setSwitch(t, tdb, false)
		follows(false, 5*time.Second)
		stop()
		<-ended
	})
}

// Strangers can't take the pool that boards and alert rules use: with every sign-in and every look-up of a session
// stuck in the database, a quarter of the pool each is the most they hold, and the evaluator's transactions
// go on at once. Who finds no place is refused, and nothing is left behind.
func TestPoolShare(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := nodeOf(t, tdb.AppURL, Options{}, 8)
		if _, err := signIn(t, s, adaMail, wrong, home, ""); !errors.Is(err, ErrSignIn) {
			t.Fatal(err)
		}
		commit := storetest.InTx(t, tdb.SuperURL, "LOCK TABLE sign_in_failures, sessions IN ACCESS EXCLUSIVE MODE")
		var wg sync.WaitGroup
		var busy atomic.Int64
		for i := range 200 {
			wg.Go(func() {
				_, err := signIn(t, s, adaMail, wrong, addr(i), "")
				var throttled *ThrottledError
				switch {
				case errors.Is(err, ErrBusy):
					busy.Add(1)
				case !errors.Is(err, ErrSignIn) && !errors.As(err, &throttled):
					t.Errorf("a sign-in: %v", err)
				}
			})
			wg.Go(func() {
				v, _, err := newToken()
				if err == nil {
					_, err = s.Session(itestCtx(t), ParseToken(v))
				}
				if !errors.Is(err, ErrUnavailable) && !errors.Is(err, ErrNoSession) {
					t.Errorf("a look-up: %v", err)
				}
			})
		}
		const stuck = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
		for deadline := time.Now().Add(10 * time.Second); storetest.QueryInt(t, tdb.SuperURL, stuck) < 3; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the three places aren't taken")
			}
		}
		for range 20 { // the evaluator's share: four transactions side by side, again and again
			var ev sync.WaitGroup
			for range 4 {
				ev.Go(func() {
					ctx, cancel := context.WithTimeout(itestCtx(t), time.Second)
					defer cancel()
					err := s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
						_, err := tx.AuthClock(ctx)
						return err
					})
					if err != nil {
						t.Errorf("a transaction beside them: %v", err)
					}
				})
			}
			ev.Wait()
			if n := storetest.QueryInt(t, tdb.SuperURL, stuck); n > 3 {
				t.Fatalf("they hold %d of 8 connections, want 3 at most: two for sign-ins, one for look-ups, and one is kept for known sessions", n)
			}
			time.Sleep(20 * time.Millisecond)
		}
		if busy.Load() < 200-2-64 {
			t.Errorf("%d sign-ins are refused at once, want at least 134", busy.Load())
		}
		commit()
		wg.Wait()
		mustSignIn(t, s, benMail, benPass)
		if s.attempts.waiting.Load() != 0 || len(s.attempts.c) != 0 || len(s.lookups.c) != 0 {
			t.Error("a place isn't free again")
		}
	})
}

// A look-up that was under way when the session ended doesn't bring it back.
func TestLookupBehindSignOut(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		x := ParseToken(mustSignIn(t, s, adaMail, adaPass).Session)
		s.sessions.mu.Lock()
		gen := s.sessions.gen
		s.sessions.mu.Unlock()
		if err := s.SignOut(itestCtx(t), x, false, netip.Addr{}, ""); err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, tdb.SuperURL, `INSERT INTO sessions (sid_hash, org_id, user_id, method, auth_time, idle_expires_at, absolute_expires_at)
			SELECT $1, org_id, id, 'password', now(), now() + interval '1 day', now() + interval '1 day' FROM users WHERE email = $2`, x.hash[:], adaMail)
		if _, err := s.sessions.ask(itestCtx(t), x.hash, gen, true, nil); err != nil { // the answer of before
			t.Fatal(err)
		}
		storetest.Exec(t, tdb.SuperURL, "DELETE FROM sessions")
		_, err := s.Session(itestCtx(t), x)
		wantErr(t, "the ended session", err, ErrNoSession)
	})
}

// lateTurn: a question that got its place late, or none, says nothing of the database, so the old answer isn't used. Otherwise
// whoever sends enough made-up ids could keep an ended one alive for a minute. fresh gives something that works, and what ends it on
// another server.
func lateTurn[V any](t *testing.T, m *memory[V], clock *setClock, ended error, fresh func() (ask, end func() error)) {
	t.Helper()
	look := m.look
	// The database takes its time, well within the 2 s that a question has.
	m.look = func(ctx context.Context, h [32]byte) (V, time.Time, bool, error) {
		select {
		case <-time.After(400 * time.Millisecond):
			return look(ctx, h)
		case <-ctx.Done():
			var none V
			return none, time.Time{}, false, ctx.Err()
		}
	}
	// Every place is taken, for almost as long as a question may last, and then for longer than anybody waits.
	for _, hold := range []time.Duration{dbTimeout - 200*time.Millisecond, placeWait + 500*time.Millisecond} {
		ask, end := fresh()
		if err := ask(); err != nil {
			t.Fatal(err)
		}
		if err := end(); err != nil {
			t.Fatal(err)
		}
		clock.add(freshFor)
		var free []func()
		for _, p := range []*places{m.turns.first, m.turns.again} {
			for range cap(p.c) {
				p.c <- struct{}{}
				free = append(free, func() { <-p.c })
			}
		}
		done := make(chan error, 1)
		go func() { done <- ask() }()
		time.Sleep(hold)
		for _, f := range free {
			f()
		}
		if err := <-done; hold < placeWait && !errors.Is(err, ended) || hold > placeWait && !errors.Is(err, ErrBusy) && !errors.Is(err, ErrUnavailable) {
			t.Errorf("after a wait of %v: %v", hold, err)
		}
		if m.failed != (time.Time{}) {
			t.Error("the database is taken for away")
		}
	}
}

func TestLateTurnKeepsNoSession(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		clock := newClock()
		s := nodeOf(t, tdb.AppURL, Options{Elapsed: clock.now}, 8)
		lateTurn(t, s.sessions, clock, ErrNoSession, func() (ask, end func() error) {
			x := ParseToken(mustSignIn(t, s, adaMail, adaPass).Session)
			return func() error { _, err := s.Session(itestCtx(t), x); return err }, func() error {
				storetest.Exec(t, tdb.SuperURL, "DELETE FROM sessions")
				return nil
			}
		})
	})
}

// Made-up cookies take the places of first look-ups, and a session that is known is asked about all the same.
func TestKnownSessionHasATurn(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		clock := newClock()
		s := nodeOf(t, tdb.AppURL, Options{Elapsed: clock.now}, 8)
		x := ParseToken(mustSignIn(t, s, adaMail, adaPass).Session)
		if _, err := s.Session(itestCtx(t), x); err != nil {
			t.Fatal(err)
		}
		clock.add(freshFor)
		for range cap(s.sessions.turns.first.c) {
			s.sessions.turns.first.c <- struct{}{}
		}
		if _, err := s.Session(itestCtx(t), x); err != nil {
			t.Errorf("a known session behind a flood: %v", err)
		}
		storetest.Exec(t, tdb.SuperURL, "DELETE FROM sessions")
		clock.add(freshFor)
		_, err := s.Session(itestCtx(t), x)
		wantErr(t, "once it has ended", err, ErrNoSession)
	})
}

// Two administrators can't take each other out, and the last one with an own password stays (#60 §4).
func TestLastAdmin(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{})
		able := func() int64 {
			return storetest.QueryInt(t, tdb.SuperURL, `SELECT count(*) FROM users u JOIN user_passwords p ON p.user_id = u.id
				WHERE u.role = 'admin' AND u.active AND p.temporary_until IS NULL`)
		}
		for i := range 20 {
			errs := make([]error, 2)
			var wg sync.WaitGroup
			wg.Go(func() { errs[0] = s.SetRole(itestCtx(t), system, ada.ID, core.RoleViewer, "") })
			wg.Go(func() {
				if i%2 == 0 {
					errs[1] = b.SetActive(itestCtx(t), system, ben.ID, false, "")
				} else {
					_, errs[1] = b.ResetPassword(itestCtx(t), system, ben, "")
				}
			})
			wg.Wait()
			if refused := errors.Is(errs[0], core.ErrLastAdmin) != errors.Is(errs[1], core.ErrLastAdmin); !refused || able() != 1 {
				t.Fatalf("round %d: %v and %v, %d administrators left", i, errs[0], errs[1], able())
			}
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET role = 'admin', active = true")
			storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
		}
		if _, err := s.ResetPassword(itestCtx(t), system, ben, ""); err != nil {
			t.Fatal(err)
		}
		// Ben's temporary password doesn't count.
		wantErr(t, "the last administrator demoted", s.SetRole(itestCtx(t), system, ada.ID, core.RoleEditor, ""), core.ErrLastAdmin)
		wantErr(t, "the last administrator disabled", s.SetActive(itestCtx(t), system, ada.ID, false, ""), core.ErrLastAdmin)
		_, err := s.ResetPassword(itestCtx(t), system, ada, "")
		wantErr(t, "the last administrator reset", err, core.ErrLastAdmin)
		if err := s.SetPassword(itestCtx(t), system, ada, nextPass, ""); err != nil {
			t.Errorf("the last administrator's password set anew: %v", err)
		}
		if able() != 1 {
			t.Errorf("%d administrators left", able())
		}
	})
}

// The user's own change: the current password is needed, every session ends, and this browser gets a new one.
func TestChangePassword(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		x, other := mustSignIn(t, s, adaMail, adaPass), mustSignIn(t, s, adaMail, adaPass)
		sess, err := s.Session(itestCtx(t), ParseToken(x.Session))
		if err != nil {
			t.Fatal(err)
		}
		in := Change{Session: sess, Current: wrong, New: nextPass, Address: home}
		_, err = s.ChangePassword(itestCtx(t), in)
		wantErr(t, "a wrong current password", err, ErrWrongPassword)
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT max(failures) FROM sign_in_failures"); n != 1 {
			t.Errorf("it counts as %d failures, want 1", n)
		}
		in.Current = adaPass
		for own, rule := range map[string]string{adaPass: "same", "": "length", "ada": "length"} {
			var weak *WeakError
			in.New = own
			if _, err = s.ChangePassword(itestCtx(t), in); !errors.As(err, &weak) || weak.Rule != rule {
				t.Errorf("a new password against the rule %s: %v", rule, err)
			}
		}
		in.New = nextPass
		out, err := s.ChangePassword(itestCtx(t), in)
		if err != nil {
			t.Fatal(err)
		}
		for what, id := range map[string]string{"the session it was changed in": x.Session, "another session": other.Session} {
			_, err = s.Session(itestCtx(t), ParseToken(id))
			wantErr(t, what, err, ErrNoSession)
		}
		if _, err := s.Session(itestCtx(t), ParseToken(out.Session)); err != nil {
			t.Errorf("the new session: %v", err)
		}
		mustSignIn(t, s, adaMail, nextPass)
	})
}

// The audit log says who did what to whom, and holds no password, hash, id of a session or e-mail (#60).
func TestAuthAudit(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s := node(t, tdb.AppURL, Options{})
		x := mustSignIn(t, s, adaMail, adaPass)
		_, _ = signIn(t, s, adaMail, wrong, home, "")
		_, temporary, _, err := s.ResetUser(itestCtx(t), as(ada), own(ada, adaPass), ben.ID, viewOf(t, s, ada, ben.ID).Etag, "req-1")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.SignIn(itestCtx(t), SignIn{Email: benMail, Password: temporary, New: nextPass, Address: home}); err != nil {
			t.Fatal(err)
		}
		if err := s.SetRole(itestCtx(t), system, ben.ID, core.RoleEditor, ""); err != nil {
			t.Fatal(err)
		}
		if err := s.SignOut(itestCtx(t), ParseToken(x.Session), true, netip.Addr{}, ""); err != nil {
			t.Fatal(err)
		}
		if err := s.SignOut(itestCtx(t), ParseToken(x.Session), true, netip.Addr{}, ""); err != nil {
			t.Fatal(err)
		}
		got := storetest.QueryString(t, tdb.SuperURL, "SELECT string_agg(action || ' ' || actor_kind, ', ' ORDER BY at, id) FROM audit_events WHERE resource_kind = 'user'")
		if want := "user.create system, user.create system, session.open user, user.password_reset user, user.password_change user, session.open user, user.update system, session.close user"; got != want {
			t.Errorf("audit:\n%s\nwant\n%s", got, want)
		}
		all := storetest.QueryString(t, tdb.SuperURL, "SELECT string_agg(e::text, ' ') FROM audit_events e")
		for what, secret := range map[string]string{"a password": adaPass, "a new password": nextPass, "a temporary password": temporary, "a session's id": x.Session, "a device's id": x.Device,
			"a hash": "argon2id", "an e-mail": adaMail} {
			if strings.Contains(all, secret) {
				t.Errorf("the audit log holds %s", what)
			}
		}
	})
}

// Prune sweeps at once when it starts, and ends with its context.
func TestPruneRuns(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		mustSignIn(t, s, adaMail, adaPass)
		storetest.Exec(t, tdb.SuperURL, "UPDATE sessions SET idle_expires_at = now()")
		ctx, cancel := context.WithCancel(itestCtx(t))
		done := make(chan struct{})
		go func() { defer close(done); s.Prune(ctx, time.Hour) }()
		for deadline := time.Now().Add(30 * time.Second); storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sessions") != 0; time.Sleep(20 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the expired session is still there")
			}
		}
		cancel()
		<-done
	})
}

// A client that holds many connections takes some of the places, and never all: beside it a browser that the user
// has signed in on gets in, from another address, and from the same one unless the client makes up known browsers
// (row 1 of #884's second code review).
func TestOneClientLeavesPlaces(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		for i, x := range []struct {
			what  string
			made  bool // the client sends made-up cookies of known browsers
			froms []netip.Addr
			held  int64
		}{{"without cookies", false, []netip.Addr{home, addr(0)}, 2}, {"with made-up cookies", true, []netip.Addr{home}, 2}} {
			s, client := nodeOf(t, tdb.AppURL, Options{}, 32), addr(i)
			device := mustSignIn(t, s, adaMail, adaPass).Device
			if _, err := signIn(t, s, "x@example.org", wrong, client, ""); !errors.Is(err, ErrSignIn) {
				t.Fatal(err)
			}
			// The client's attempts stick in the database: they all want the row of its address.
			commit := storetest.InTx(t, tdb.SuperURL, "SELECT 1 FROM sign_in_failures WHERE account IS NULL FOR UPDATE")
			var wg sync.WaitGroup
			for range 90 {
				cookie := ""
				if x.made {
					cookie, _, _ = newToken()
				}
				wg.Go(func() {
					_, err := signIn(t, s, "x@example.org", wrong, client, cookie)
					var throttled *ThrottledError
					if !errors.Is(err, ErrBusy) && !errors.Is(err, ErrSignIn) && !errors.As(err, &throttled) {
						t.Errorf("the client: %v", err)
					}
				})
			}
			const stuck = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
			for deadline := time.Now().Add(10 * time.Second); storetest.QueryInt(t, tdb.SuperURL, stuck) < x.held; time.Sleep(5 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatal("the client's places aren't taken")
				}
			}
			for _, from := range x.froms {
				for range 5 {
					if _, err := signIn(t, s, adaMail, adaPass, from, device); err != nil {
						t.Errorf("%s: a known browser at %s: %v", x.what, from, err)
					}
				}
			}
			if n := storetest.QueryInt(t, tdb.SuperURL, stuck); n != x.held {
				t.Errorf("%s: one client holds %d of the 8 places, want %d", x.what, n, x.held)
			}
			commit()
			wg.Wait()
			if n := s.perAddress.size(); n != 0 {
				t.Errorf("%d addresses are still remembered", n)
			}
		}
	})
}

// A client with many addresses doesn't take the places either (row 1 of #887's review). What a counter refuses is
// refused from memory for a while and holds nothing; attempts that bring a cookie of a known browser, made up or not,
// share a quarter of the places. So a known browser gets in beside them.
func TestManyAddressesLeavePlaces(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s, clock := nodeOf(t, tdb.AppURL, Options{}, 32), newClock()
		s.refusals.now = clock.now
		device := mustSignIn(t, s, adaMail, adaPass).Device
		const froms = 25
		mail := func(i int) string { return fmt.Sprintf("x%d@example.org", i) }
		storetest.Exec(t, tdb.SuperURL, "DELETE FROM sign_in_failures")
		for i := range froms { // each has used up what it has for the account; none has used up its 30
			for range 5 {
				if _, err := signIn(t, s, mail(i), wrong, addr(i), ""); !errors.Is(err, ErrSignIn) {
					t.Fatal(err)
				}
			}
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE sign_in_failures SET next_at = now() + interval '5 minutes' WHERE account IS NOT NULL")
		var throttled *ThrottledError
		for i := range froms {
			if _, err := signIn(t, s, mail(i), wrong, addr(i), ""); !errors.As(err, &throttled) {
				t.Fatalf("address %d: %v", i, err)
			}
		}
		commit := storetest.InTx(t, tdb.SuperURL, "SELECT 1 FROM sign_in_failures FOR UPDATE")
		for i := range froms {
			start := time.Now()
			_, err := signIn(t, s, mail(i), wrong, addr(i), "")
			if !errors.As(err, &throttled) || throttled.RetryAfter < 4*time.Minute || time.Since(start) > time.Second {
				t.Fatalf("address %d again: %v after %v, want the rest of the 5 minutes at once", i, err, time.Since(start))
			}
		}
		var wg sync.WaitGroup
		for i := range 4 * froms {
			cookie, _, _ := newToken()
			wg.Go(func() {
				_, err := signIn(t, s, mail(i%froms), wrong, addr(i%froms), cookie)
				var th *ThrottledError
				if !errors.Is(err, ErrBusy) && !errors.As(err, &th) {
					t.Errorf("a made-up cookie: %v", err)
				}
			})
		}
		const stuck = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
		for deadline := time.Now().Add(10 * time.Second); storetest.QueryInt(t, tdb.SuperURL, stuck) < 2; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("the places for made-up cookies aren't taken")
			}
		}
		for range 5 {
			if _, err := signIn(t, s, adaMail, adaPass, home, device); err != nil {
				t.Errorf("a known browser beside them: %v", err)
			}
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, stuck); n != 2 {
			t.Errorf("they hold %d of the 8 places, want 2", n)
		}
		commit()
		wg.Wait()
		// After a moment the database is asked again: the count may have been cleared.
		storetest.Exec(t, tdb.SuperURL, "DELETE FROM sign_in_failures")
		clock.add(askAgain)
		if _, err := signIn(t, s, mail(0), wrong, addr(0), ""); !errors.Is(err, ErrSignIn) {
			t.Errorf("once the counters are cleared: %v", err)
		}
	})
}

// Somebody who wants to keep one person out can't (row 1 of #894's review): Ada's account is used up, and many
// addresses go on with made-up cookies, with and without made-up tags, for her e-mail. Her own browser gets in every time.
func TestTargetedAttackLeavesOwner(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		for round, froms := range []int{40, 60} {
			s := nodeOf(t, tdb.AppURL, Options{}, 32)
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM sign_in_failures")
			device := mustSignIn(t, s, adaMail, adaPass).Device
			for i := range 100 {
				if _, err := signIn(t, s, adaMail, wrong, addr(500+i/5), ""); !errors.Is(err, ErrSignIn) {
					t.Fatalf("failure %d: %v", i, err)
				}
			}
			ctx, stop := context.WithCancel(itestCtx(t))
			var wg sync.WaitGroup
			var tried atomic.Int64
			for i := range 4 * froms {
				wg.Go(func() {
					for ctx.Err() == nil {
						cookie, _, _ := newToken()
						if i%2 == 0 {
							cookie += ParseDevice(device).tagSuffix()
						}
						_, err := s.SignIn(ctx, SignIn{Email: adaMail, Password: wrong, Address: addr(i % froms), Device: ParseDevice(cookie)})
						var th *ThrottledError
						if ctx.Err() == nil && !errors.Is(err, ErrBusy) && !errors.As(err, &th) {
							t.Errorf("the attacker: %v", err)
						}
						tried.Add(1)
					}
				})
			}
			time.Sleep(200 * time.Millisecond)
			in, worst := 0, time.Duration(0)
			for end := time.Now().Add(3 * time.Second); time.Now().Before(end); in++ {
				start := time.Now()
				if _, err := signIn(t, s, adaMail, adaPass, home, device); err != nil {
					t.Fatalf("%d addresses: Ada's browser, after %d times: %v", froms, in, err)
				}
				worst = max(worst, time.Since(start))
			}
			stop()
			wg.Wait()
			t.Logf("round %d, %d addresses, %d attempts: Ada got in %d times, %v at most", round, froms, tried.Load(), in, worst)
			if in < 5 || worst > 2*time.Second {
				t.Errorf("%d addresses: %d times, %v at most", froms, in, worst)
			}
			if s.perDevice.size()+s.perAddress.size()+len(s.vouched.c)+len(s.attempts.c)+len(s.doubtful.c) != 0 {
				t.Error("a place isn't free again")
			}
			// A session isn't what the tag gives: a browser that was forgotten is held to the counters again.
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM known_devices WHERE user_id = $1", ada.ID)
			var th *ThrottledError
			if _, err := signIn(t, s, adaMail, adaPass, home, device); !errors.As(err, &th) {
				t.Errorf("a true tag on a forgotten browser: %v, want the wait of strangers", err)
			}
		}
	})
}

// A true cookie in many hands has one place, and leaves the rest of those for known browsers.
func TestStolenCookieHasOnePlace(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := nodeOf(t, tdb.AppURL, Options{}, 32)
		stolen, bens := mustSignIn(t, s, adaMail, adaPass).Device, mustSignIn(t, s, benMail, benPass).Device
		if _, err := signIn(t, s, adaMail, wrong, home, stolen); !errors.Is(err, ErrSignIn) {
			t.Fatal(err)
		}
		// Whoever has it wants the row of its counter.
		commit := storetest.InTx(t, tdb.SuperURL, "SELECT 1 FROM sign_in_failures WHERE failures > 0 FOR UPDATE")
		var wg sync.WaitGroup
		for i := range 60 {
			wg.Go(func() {
				_, _ = signIn(t, s, adaMail, wrong, addr(i), stolen)
			})
		}
		for deadline := time.Now().Add(10 * time.Second); len(s.vouched.c) < 1; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("its place isn't taken")
			}
		}
		for range 5 {
			if _, err := signIn(t, s, benMail, benPass, addr(900), bens); err != nil {
				t.Errorf("Ben's browser beside it: %v", err)
			}
		}
		if n, m := len(s.vouched.c), len(s.attempts.c); n != 1 || m != 0 {
			t.Errorf("the stolen cookie has %d places, and %d of the others', want 1 and 0", n, m)
		}
		commit()
		wg.Wait()
		// Its counter lets nothing pass by now, and is remembered: it takes no place any more.
		var th *ThrottledError
		for i := 0; !errors.As(func() error { _, err := signIn(t, s, adaMail, wrong, home, stolen); return err }(), &th); i++ {
			if i > 20 {
				t.Fatal("the stolen cookie is never held back")
			}
		}
		if h := ParseDevice(stolen).hash; s.refusals.wait(countersOf(adaMail, home, &h)) == 0 {
			t.Error("its refusal isn't remembered")
		}
	})
}

// One insider can get as many tagged cookies as they like by signing in again. With 100 of them in use at once, right
// password or wrong, somebody else's known browser still gets in every time (row 2 of #894's second review).
func TestInsiderLeavesOthers(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := nodeOf(t, tdb.AppURL, Options{}, 32)
		adas := mustSignIn(t, s, adaMail, adaPass).Device
		cookies := make([]string, 100)
		for i := range cookies {
			cookies[i] = mustSignIn(t, s, benMail, benPass).Device
		}
		for _, password := range []string{benPass, wrong} {
			ctx, stop := context.WithCancel(itestCtx(t))
			var wg sync.WaitGroup
			for _, c := range cookies {
				wg.Go(func() {
					for ctx.Err() == nil {
						_, _ = s.SignIn(ctx, SignIn{Email: benMail, Password: password, Address: addr(1), Device: ParseDevice(c)})
					}
				})
			}
			time.Sleep(200 * time.Millisecond)
			in, worst := 0, time.Duration(0)
			for end := time.Now().Add(3 * time.Second); time.Now().Before(end); in++ {
				start := time.Now()
				if _, err := signIn(t, s, adaMail, adaPass, home, adas); err != nil {
					t.Errorf("Ada beside him, after %d times: %v", in, err)
					break
				}
				worst = max(worst, time.Since(start))
			}
			stop()
			wg.Wait()
			t.Logf("Ada got in %d times, %v at most", in, worst)
			if n := s.perDevice.size() + s.perAccount.size(); n != 0 {
				t.Errorf("%d lanes are left", n)
			}
		}
	})
}

// Two people share a browser, and so its cookie (review r3 of #894). One of them who copied it goes on signing in with it
// from elsewhere, with their own right password or a wrong one: the other still gets in there every time.
func TestSharedBrowserLeavesTheOther(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
		s := nodeOf(t, tdb.AppURL, Options{}, 32)
		out, err := signIn(t, s, benMail, benPass, home, mustSignIn(t, s, adaMail, adaPass).Device)
		if err != nil {
			t.Fatal(err)
		}
		shared := ParseDevice(out.Device)
		for _, m := range []string{adaMail, benMail} {
			if !shared.vouched(s.o.DeviceKeys, s.o.Org, m) {
				t.Fatalf("the shared browser has no tag for %s", m)
			}
		}
		for _, password := range []string{benPass, wrong} {
			ctx, stop := context.WithCancel(itestCtx(t))
			var wg sync.WaitGroup
			for range 20 {
				wg.Go(func() {
					for ctx.Err() == nil {
						_, _ = s.SignIn(ctx, SignIn{Email: benMail, Password: password, Address: addr(1), Device: shared})
					}
				})
			}
			time.Sleep(200 * time.Millisecond)
			in, worst := 0, time.Duration(0)
			for end := time.Now().Add(3 * time.Second); time.Now().Before(end); in++ {
				start := time.Now()
				if _, err := signIn(t, s, adaMail, adaPass, home, out.Device); err != nil {
					t.Errorf("Ada on the shared browser, after %d times: %v", in, err)
					break
				}
				worst = max(worst, time.Since(start))
			}
			stop()
			wg.Wait()
			t.Logf("Ada got in %d times, %v at most", in, worst)
			if n := s.perDevice.size() + s.perAccount.size(); n != 0 {
				t.Errorf("%d lanes are left", n)
			}
		}
	})
}

// tagSuffix is the cookie's tags as they stand behind its value.
func (d Device) tagSuffix() string {
	out := ""
	for _, t := range d.tags {
		out += "." + t
	}
	return out
}
