//go:build itest

package auth

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func as(u core.User) core.Actor { return core.Actor{Kind: core.ActorUser, ID: u.ID, Name: u.Name} }

// own is what a user gives beside a change: their password.
func own(u core.User, password string) *OwnPassword {
	return &OwnPassword{Session: &Session{User: u.ID, Name: u.Name, Email: u.Email, Role: u.Role}, Password: password, Address: home}
}

// tooLate reports the refusal of a password whose owner lost their access while it was being looked at.
func tooLate(err error) bool { return errors.Is(err, ErrWrongPassword) || errors.Is(err, ErrNoSession) }

func ptr[T any](v T) *T { return &v }

// viewOf is the user as by sees them now.
func viewOf(t *testing.T, s *Service, by core.User, id uuid.UUID) core.UserView {
	t.Helper()
	us, err := s.UserViews(itestCtx(t), as(by))
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range us {
		if u.ID == id {
			return u
		}
	}
	t.Fatal("the user isn't in the list")
	return core.UserView{}
}

// A new user gets a temporary password; whose password it is follows them (#60 §7).
func TestInviteUser(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		s := node(t, tdb.AppURL, Options{})
		for _, n := range []NewUser{{"cleo", "Cleo", core.RoleViewer, ""}, {"c@example.org", " ", core.RoleViewer, ""}, {"c@example.org", "Cleo", "owner", ""}} {
			if _, _, err := s.InviteUser(itestCtx(t), as(ada), own(ada, adaPass), n, ""); !errors.Is(err, ErrEmail) && !errors.Is(err, ErrName) && !errors.Is(err, ErrRole) {
				t.Errorf("%+v: %v", n, err)
			}
		}
		_, _, err := s.InviteUser(itestCtx(t), as(ada), own(ada, adaPass), NewUser{Email: " ADA@example.org", Name: "Ada again", Role: core.RoleViewer}, "")
		wantErr(t, "an e-mail that is taken", err, core.ErrUserExists)
		cleo, password, err := s.InviteUser(itestCtx(t), as(ada), own(ada, adaPass), NewUser{Email: " Cleo@Example.org ", Name: " Cleo Marsh ", Role: core.RoleEditor}, "req-9")
		if err != nil {
			t.Fatal(err)
		}
		if cleo.Email != "cleo@example.org" || cleo.Name != "Cleo Marsh" || !cleo.Active || cleo.Password != core.PasswordTemporary || len(password) != 20 ||
			cleo.TemporaryUntil == nil || time.Until(*cleo.TemporaryUntil).Round(time.Hour) != 72*time.Hour || cleo.LastSignInAt != nil || cleo.Kept != "" {
			t.Errorf("the new user: %+v", cleo)
		}
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT actor_id::text || ' ' || request_id || ' ' || (diff->>'role') FROM audit_events WHERE action = 'user.create' AND resource_id = $1", cleo.ID.String()); got != ada.ID.String()+" req-9 editor" {
			t.Errorf("audit: %s", got)
		}
		storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = now() - interval '1 second' WHERE user_id = $1", cleo.ID)
		if v := viewOf(t, s, ada, cleo.ID); v.Password != core.PasswordExpired {
			t.Errorf("after 72 h: %s", v.Password)
		}
		v, password, _, err := s.ResetUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, cleo.Etag, "")
		if err != nil || v.Etag == cleo.Etag {
			t.Fatalf("a new one: etag %d, %v", v.Etag, err)
		}
		if _, err := s.SignIn(itestCtx(t), SignIn{Email: cleo.Email, Password: password, New: nextPass, Address: home}); err != nil {
			t.Fatal(err)
		}
		// The list Ada has open still says "temporary": her next click must not take away the password Cleo has chosen.
		var changed *core.UserChangedError
		if _, _, _, err := s.ResetUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, v.Etag, ""); !errors.As(err, &changed) || changed.Current.Password != core.PasswordOwn || changed.Current.LastSignInAt == nil {
			t.Errorf("a reset of somebody who has just signed in: %v", err)
		}
		mustSignIn(t, s, cleo.Email, nextPass)
	})
}

// Two administrators who edit one user at once: the second is told, with the user as they are now.
func TestEditUserStale(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{})
		cleo := addUser(t, s, "cleo@example.org", "Cleo Marsh", core.RoleViewer, adaPass)
		for round := range 10 {
			at := viewOf(t, s, ada, cleo.ID)
			errs := make([]error, 3)
			var wg sync.WaitGroup
			wg.Go(func() {
				_, errs[0] = s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, at.Etag, UserEdit{Name: ptr(strings.Repeat("A", round+1))}, "")
			})
			wg.Go(func() {
				_, errs[1] = b.EditUser(itestCtx(t), as(ben), own(ben, benPass), cleo.ID, at.Etag, UserEdit{Name: ptr(strings.Repeat("B", round+1)), Role: ptr(core.Roles[round%3])}, "")
			})
			wg.Go(func() { _, _, _, errs[2] = b.ResetUser(itestCtx(t), as(ben), own(ben, benPass), cleo.ID, at.Etag, "") })
			wg.Wait()
			done := 0
			for _, err := range errs {
				var changed *core.UserChangedError
				switch {
				case err == nil:
					done++
				case !errors.As(err, &changed) || changed.Current.Etag != at.Etag+1:
					t.Fatalf("round %d: %v", round, err)
				}
			}
			if v := viewOf(t, s, ada, cleo.ID); done != 1 || v.Etag != at.Etag+1 {
				t.Fatalf("round %d: %d of 3 were written, etag %d after %d", round, done, v.Etag, at.Etag)
			}
		}
		at := viewOf(t, s, ada, cleo.ID)
		events := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM audit_events")
		same, err := s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, at.Etag, UserEdit{Name: &at.Name, Role: &at.Role, Active: ptr(true)}, "")
		if err != nil || same.Etag != at.Etag || storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM audit_events") != events {
			t.Errorf("an edit that changes nothing: etag %d after %d, %v", same.Etag, at.Etag, err)
		}
		_, err = s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), uuid.New(), 1, UserEdit{}, "")
		wantErr(t, "nobody", err, core.ErrUserNotFound)
	})
}

// Nobody locks everybody out: not the last administrator, not oneself, and not somebody whose access was just taken away.
func TestAdminsKeepAccess(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{})
		etag := func(id uuid.UUID) int64 {
			return storetest.QueryInt(t, tdb.SuperURL, "SELECT etag FROM users WHERE id = $1", id)
		}
		proves := func(by core.User) *OwnPassword { // Ada does; the others are refused before anything is asked of them
			if by.ID == ada.ID {
				return own(ada, adaPass)
			}
			return nil
		}
		try := func(by core.User, id uuid.UUID, e UserEdit) error {
			_, err := s.EditUser(itestCtx(t), as(by), proves(by), id, etag(id), e, "")
			return err
		}
		reset := func(by core.User, id uuid.UUID) error {
			_, _, _, err := s.ResetUser(itestCtx(t), as(by), proves(by), id, etag(id), "")
			return err
		}
		if a, x := viewOf(t, s, ada, ada.ID), viewOf(t, s, ada, ben.ID); a.Kept != core.KeptSelf || x.Kept != "" {
			t.Errorf("Ada sees %q and %q", a.Kept, x.Kept)
		}
		wantErr(t, "one's own role", try(ada, ada.ID, UserEdit{Role: ptr(core.RoleEditor)}), core.ErrOwnAccount)
		wantErr(t, "oneself disabled", try(ada, ada.ID, UserEdit{Active: ptr(false)}), core.ErrOwnAccount)
		wantErr(t, "one's own password reset", reset(ada, ada.ID), core.ErrOwnAccount)
		if err := try(ada, ada.ID, UserEdit{Name: ptr("Ada O.")}); err != nil {
			t.Errorf("one's own name: %v", err)
		}
		mustSignIn(t, s, adaMail, adaPass)

		// Ben is demoted on one node; what he still sends to the other changes nothing.
		if err := try(ada, ben.ID, UserEdit{Role: ptr(core.RoleEditor)}); err != nil {
			t.Fatal(err)
		}
		before := storetest.QueryString(t, tdb.SuperURL, "SELECT string_agg(u::text, ' ' ORDER BY id) || (SELECT count(*) FROM audit_events) FROM users u")
		_, _, err := b.InviteUser(itestCtx(t), as(ben), own(ben, benPass), NewUser{Email: "x@example.org", Name: "X", Role: core.RoleAdmin}, "")
		wantErr(t, "a new user by somebody who was demoted", err, core.ErrNotAdmin)
		wantErr(t, "a new role by them", try(ben, ben.ID, UserEdit{Role: ptr(core.RoleAdmin)}), core.ErrNotAdmin)
		_, err = b.UserViews(itestCtx(t), as(ben))
		wantErr(t, "the list for them", err, core.ErrNotAdmin)
		wantErr(t, "a reset by them", reset(ben, ada.ID), core.ErrNotAdmin)
		if after := storetest.QueryString(t, tdb.SuperURL, "SELECT string_agg(u::text, ' ' ORDER BY id) || (SELECT count(*) FROM audit_events) FROM users u"); after != before {
			t.Errorf("rows changed:\n%s\nbefore\n%s", after, before)
		}

		if v := viewOf(t, s, ada, ada.ID); v.Kept != core.KeptLastAdmin {
			t.Errorf("the last administrator: %q", v.Kept)
		}
		// An administrator who has only a temporary password doesn't count, and can do nothing: no session is open with one.
		dora, _, err := s.InviteUser(itestCtx(t), as(ada), own(ada, adaPass), NewUser{Email: "dora@example.org", Name: "Dora Lind", Role: core.RoleAdmin}, "")
		if err != nil {
			t.Fatal(err)
		}
		wantErr(t, "the last administrator demoted", try(ada, ada.ID, UserEdit{Role: ptr(core.RoleViewer)}), core.ErrLastAdmin)
		wantErr(t, "the last administrator disabled", try(ada, ada.ID, UserEdit{Active: ptr(false)}), core.ErrLastAdmin)
		wantErr(t, "the last administrator reset", reset(ada, ada.ID), core.ErrLastAdmin)
		wantErr(t, "somebody new by an administrator with a temporary password", try(dora.User, ben.ID, UserEdit{Role: ptr(core.RoleAdmin)}), core.ErrNotAdmin)
	})
}

// Two administrators who take each other out at once: one of them stays.
func TestAdminsAgainstEachOther(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{})
		for i := range 20 {
			ea, eb := viewOf(t, s, ada, ada.ID).Etag, viewOf(t, s, ada, ben.ID).Etag
			errs := make([]error, 2)
			var wg sync.WaitGroup
			wg.Go(func() {
				_, errs[0] = s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), ben.ID, eb, UserEdit{Active: ptr(false)}, "")
			})
			wg.Go(func() {
				if i%2 == 0 {
					_, errs[1] = b.EditUser(itestCtx(t), as(ben), own(ben, benPass), ada.ID, ea, UserEdit{Role: ptr(core.RoleViewer)}, "")
				} else {
					_, _, _, errs[1] = b.ResetUser(itestCtx(t), as(ben), own(ben, benPass), ada.ID, ea, "")
				}
			})
			wg.Wait()
			lost := errs[0]
			if lost == nil {
				lost = errs[1]
			}
			if (errs[0] == nil) == (errs[1] == nil) || !errors.Is(lost, core.ErrLastAdmin) && !errors.Is(lost, core.ErrNotAdmin) && !tooLate(lost) {
				t.Fatalf("round %d: %v and %v", i, errs[0], errs[1])
			}
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET role = 'admin', active = true")
			storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM sign_in_failures")
		}
	})
}

// Many administrators who change each other at once wait for each other: every refusal is one of the rules, never the
// database's, and one who can sign in is left (row 3 of #902's review).
func TestAdminsNoDeadlock(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, ben core.User) {
		s, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{})
		all := []core.User{ada, ben, addUser(t, s, "cleo@example.org", "Cleo Marsh", core.RoleAdmin, adaPass), addUser(t, s, "dora@example.org", "Dora Lind", core.RoleAdmin, adaPass)}
		for round := range 20 {
			etags := map[uuid.UUID]int64{}
			for _, u := range all {
				etags[u.ID] = storetest.QueryInt(t, tdb.SuperURL, "SELECT etag FROM users WHERE id = $1", u.ID)
			}
			var wg sync.WaitGroup
			for i := range 12 {
				by, of, n := all[i%4], all[(i+1+i/4)%4], []*Service{s, b}[i%2]
				mine := own(by, map[bool]string{true: benPass, false: adaPass}[by.ID == ben.ID])
				wg.Go(func() {
					var err error
					switch i % 3 {
					case 0:
						_, err = n.EditUser(itestCtx(t), as(by), mine, of.ID, etags[of.ID], UserEdit{Active: ptr(false)}, "")
					case 1:
						_, err = n.EditUser(itestCtx(t), as(by), mine, of.ID, etags[of.ID], UserEdit{Role: ptr(core.RoleViewer)}, "")
					default:
						_, _, _, err = n.ResetUser(itestCtx(t), as(by), mine, of.ID, etags[of.ID], "")
					}
					var changed *core.UserChangedError
					if err != nil && !errors.As(err, &changed) && !errors.Is(err, core.ErrNotAdmin) && !errors.Is(err, core.ErrLastAdmin) && !tooLate(err) {
						t.Errorf("round %d: %v", round, err)
					}
				})
			}
			wg.Wait()
			if n := storetest.QueryInt(t, tdb.SuperURL, `SELECT count(*) FROM users u JOIN user_passwords p ON p.user_id = u.id
				WHERE u.role = 'admin' AND u.active AND p.temporary_until IS NULL`); n < 1 {
				t.Fatalf("round %d: nobody is left", round)
			}
			storetest.Exec(t, tdb.SuperURL, "UPDATE users SET role = 'admin', active = true")
			storetest.Exec(t, tdb.SuperURL, "UPDATE user_passwords SET temporary_until = NULL")
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM sign_in_failures")
		}
	})
}

// What an administrator changes holds for open sessions, at once here and within 2 s on another node (#60 §5).
func TestEditUserOpenSessions(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		clock := newClock()
		s, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{Elapsed: clock.now})
		cleo := addUser(t, s, "cleo@example.org", "Cleo Marsh", core.RoleViewer, adaPass)
		open := func(password string) Token { return ParseToken(mustSignIn(t, s, cleo.Email, password).Session) }
		role := func(n *Service, tk Token) string {
			x, err := n.Session(itestCtx(t), tk)
			if err != nil {
				return err.Error()
			}
			return x.Role
		}
		check := func(what string, tk Token, was, want string) {
			t.Helper()
			if got := role(s, tk); got != want {
				t.Errorf("%s, here: %s, want %s", what, got, want)
			}
			if got := role(b, tk); got != was {
				t.Errorf("%s, on the other node at once: %s, want %s from memory", what, got, was)
			}
			clock.add(2 * time.Second)
			if got := role(b, tk); got != want {
				t.Errorf("%s, on the other node after 2 s: %s, want %s", what, got, want)
			}
		}
		edit := func(e UserEdit) {
			t.Helper()
			if _, err := s.EditUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, viewOf(t, s, ada, cleo.ID).Etag, e, ""); err != nil {
				t.Fatal(err)
			}
		}
		tk, gone := open(adaPass), ErrNoSession.Error()
		role(b, tk)
		edit(UserEdit{Role: ptr(core.RoleEditor)})
		check("another role", tk, core.RoleViewer, core.RoleEditor)
		edit(UserEdit{Active: ptr(false)})
		check("disabled", tk, core.RoleEditor, gone)
		edit(UserEdit{Active: ptr(true)})
		if got := role(s, tk); got != gone {
			t.Errorf("the old session after enabling: %s", got)
		}
		tk = open(adaPass)
		role(b, tk)
		if _, _, _, err := s.ResetUser(itestCtx(t), as(ada), own(ada, adaPass), cleo.ID, viewOf(t, s, ada, cleo.ID).Etag, ""); err != nil {
			t.Fatal(err)
		}
		check("a new temporary password", tk, core.RoleEditor, gone)
		_, err := signIn(t, s, cleo.Email, adaPass, home, "")
		wantErr(t, "the password from before", err, ErrSignIn)
	})
}
