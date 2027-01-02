//go:build itest

package auth

import (
	"errors"
	"fmt"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// setClock is a clock that tests move.
type setClock struct{ at atomic.Int64 }

func newClock() *setClock {
	c := &setClock{}
	c.at.Store(time.Now().UnixNano())
	return c
}
func (c *setClock) now() time.Time      { return time.Unix(0, c.at.Load()) }
func (c *setClock) add(d time.Duration) { c.at.Add(int64(d)) }

// addr is the ith of many addresses.
func addr(i int) netip.Addr { return netip.MustParseAddr(fmt.Sprintf("198.51.%d.%d", i/250, i%250)) }

// itest:sign-in-throttle (#60 §3, row 1 of the second plan review), over two servers that share the counters.
func TestSignInThrottle(t *testing.T) {
	sub := func(name string, f func(t *testing.T, tdb *storetest.TestDB, a, b *Service, clock *setClock)) {
		t.Run(name, func(t *testing.T) {
			each(t, func(t *testing.T, tdb *storetest.TestDB, _, _ core.User) {
				clock := newClock()
				f(t, tdb, node(t, tdb.AppURL, Options{Now: clock.now}), node(t, tdb.AppURL, Options{Now: clock.now}), clock)
			})
		})
	}
	fail := func(t *testing.T, s *Service, what, email string, from netip.Addr, device string) {
		t.Helper()
		_, err := signIn(t, s, email, wrong, from, device)
		wantErr(t, what, err, ErrSignIn)
	}

	sub("account and address", func(t *testing.T, _ *storetest.TestDB, a, b *Service, clock *setClock) {
		const nobody = "nobody@example.org"
		three := func(t *testing.T, email string, from netip.Addr) {
			t.Helper()
			for i := range 3 {
				fail(t, []*Service{a, b}[i%2], fmt.Sprintf("wrong password %d", i+1), email, from, "")
			}
		}
		held := func(what string, left time.Duration) {
			t.Helper()
			for _, s := range []*Service{a, b, b} { // from the database, and then from memory
				for what, x := range map[string][2]string{what: {adaMail, wrong}, what + ", the right password": {adaMail, adaPass}, what + ", another spelling": {" ADA@Example.org", adaPass}, what + ", nobody's e-mail": {nobody, wrong}} {
					_, err := signIn(t, s, x[0], x[1], home, "")
					wantWait(t, what, err, left)
				}
			}
		}
		three(t, adaMail, home)
		three(t, nobody, home) // nothing tells that there is no such account
		held("after the third", 15*time.Minute)
		// Another address and another account go on.
		mustSignIn(t, b, benMail, benPass)
		if _, err := signIn(t, b, adaMail, adaPass, addr(1), ""); err != nil {
			t.Errorf("the account from another address: %v", err)
		}
		// Attempts meanwhile make it no longer.
		clock.add(5 * time.Minute)
		held("5 minutes later", 10*time.Minute)
		clock.add(10*time.Minute - time.Millisecond)
		held("1 ms early", time.Millisecond)
		clock.add(time.Millisecond)
		// Then there are three again, and a success clears them.
		for range 2 {
			fail(t, a, "when it is over", adaMail, home, "")
		}
		mustSignIn(t, b, adaMail, adaPass)
		three(t, adaMail, home)
		_, err := signIn(t, a, adaMail, adaPass, home, "")
		wantWait(t, "three after a success", err, 15*time.Minute)
	})

	sub("account and address, spread out", func(t *testing.T, _ *storetest.TestDB, a, b *Service, clock *setClock) {
		for range 2 {
			fail(t, a, "one of two", adaMail, home, "")
		}
		clock.add(15 * time.Minute) // after the last one they are forgotten
		for range 2 {
			fail(t, b, "one of two more", adaMail, home, "")
		}
		clock.add(15*time.Minute - time.Second)
		fail(t, a, "the third", adaMail, home, "")
		_, err := signIn(t, b, adaMail, adaPass, home, "")
		wantWait(t, "from the third on", err, 15*time.Minute)
	})

	sub("account and address, IPv6", func(t *testing.T, _ *storetest.TestDB, a, _ *Service, _ *setClock) {
		for i := range 3 {
			fail(t, a, "failure", adaMail, netip.MustParseAddr(fmt.Sprintf("2001:db8:0:1::%x", i+1)), "")
		}
		_, err := signIn(t, a, adaMail, adaPass, netip.MustParseAddr("2001:db8:0:1:ffff::9"), "")
		wantWait(t, "another address of the /64", err, 15*time.Minute)
		if _, err := signIn(t, a, adaMail, adaPass, netip.MustParseAddr("2001:db8:0:2::1"), ""); err != nil {
			t.Errorf("from the next /64: %v", err)
		}
	})

	sub("address", func(t *testing.T, _ *storetest.TestDB, a, b *Service, clock *setClock) {
		six := func(i int) netip.Addr { return netip.MustParseAddr(fmt.Sprintf("2001:db8:0:1::%x", i)) }
		for i := range 30 {
			fail(t, []*Service{a, b}[i%2], "free failure", fmt.Sprintf("u%d@example.org", i), six(i), "")
		}
		clock.add(time.Minute)
		_, err := signIn(t, a, adaMail, adaPass, six(99), "")
		wantWait(t, "another account from the same /64", err, 14*time.Minute)
		if _, err := signIn(t, a, adaMail, adaPass, netip.MustParseAddr("2001:db8:0:2::1"), ""); err != nil {
			t.Errorf("from the next /64: %v", err)
		}
		clock.add(14 * time.Minute)
		if _, err := signIn(t, a, adaMail, adaPass, six(99), ""); err != nil {
			t.Errorf("15 min after the first failure: %v", err)
		}
	})

	sub("account", func(t *testing.T, _ *storetest.TestDB, a, b *Service, clock *setClock) {
		device := mustSignIn(t, a, adaMail, adaPass).Device
		foreign := mustSignIn(t, a, benMail, benPass).Device
		for i := range 100 {
			fail(t, []*Service{a, b}[i%2], "free failure", adaMail, addr(i), "")
		}
		for what, d := range map[string]string{"no device": "", "a device of Ben's": foreign, "a made-up device": benMail} {
			_, err := signIn(t, b, adaMail, adaPass, addr(1000), d)
			wantWait(t, "from an unused address, "+what, err, time.Hour)
		}
		// Ada's own browser is held to none of the three, whatever the address.
		for i := range 10 {
			fail(t, a, fmt.Sprintf("free failure %d on the known device", i+1), adaMail, home, device)
		}
		_, err := signIn(t, b, adaMail, adaPass, addr(1000), device)
		wantWait(t, "after ten failures on the known device", err, time.Second)
		clock.add(time.Second)
		if _, err := signIn(t, b, adaMail, adaPass, addr(1000), device); err != nil {
			t.Errorf("the known device: %v", err)
		}
		for range 10 {
			fail(t, a, "free failure after a success on the known device", adaMail, home, device)
		}
		_, err = signIn(t, b, adaMail, adaPass, addr(1000), "")
		wantWait(t, "a stranger, still", err, time.Hour-time.Second)
	})

	sub("at the same time", func(t *testing.T, tdb *storetest.TestDB, a, b *Service, _ *setClock) {
		attempts := func(email string, from func(i int) netip.Addr) (counted, refused int64) {
			var wg sync.WaitGroup
			var c, r atomic.Int64
			for i := range 50 {
				wg.Go(func() {
					var th *ThrottledError
					switch _, err := []*Service{a, b}[i%2].begin(itestCtx(t), email, from(i), Device{}); {
					case err == nil:
						c.Add(1)
					case errors.As(err, &th):
						r.Add(1)
					default:
						t.Errorf("begin: %v", err)
					}
				})
			}
			wg.Wait()
			return c.Load(), r.Load()
		}
		if c, r := attempts(adaMail, func(int) netip.Addr { return home }); c != 3 || r != 47 {
			t.Errorf("50 guesses at once from one address: %d pass, %d are refused; want 3 and 47", c, r)
		}
		if c, _ := attempts(benMail, addr); c != 50 {
			t.Errorf("50 guesses from 50 addresses: %d pass", c)
		}
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT max(failures) FROM sign_in_failures"); n != 50 {
			t.Errorf("they count as %d, want 50", n)
		}
	})

	sub("taken back", func(t *testing.T, tdb *storetest.TestDB, a, _ *Service, _ *setClock) {
		counters := func() string {
			return storetest.QueryString(t, tdb.SuperURL, "SELECT coalesce(string_agg(failures::text, ',' ORDER BY failures), 'none') FROM sign_in_failures")
		}
		for range 2 {
			fail(t, a, "failure", adaMail, home, "")
		}
		if got := counters(); got != "2,2,2,2" {
			t.Errorf("after two failures: %s", got)
		}
		// Both slots taken and the wait over: no password was looked at.
		a.gate.wait = time.Millisecond
		a.gate.open <- struct{}{}
		_, err := signIn(t, a, adaMail, adaPass, home, "")
		wantErr(t, "a full gate", err, ErrBusy)
		<-a.gate.open
		if got := counters(); got != "2,2,2,2" {
			t.Errorf("after a refusal for want of a slot: %s, want 2,2,2,2", got)
		}
		// A success clears its account and address, and takes back only itself from the totals.
		mustSignIn(t, a, adaMail, adaPass)
		if got := counters(); got != "2,2" {
			t.Errorf("after a success: %s, want 2,2", got)
		}
	})

	// Three at the same moment, one of which isn't decided: the two others don't hold the pair.
	sub("the third taken back", func(t *testing.T, _ *storetest.TestDB, a, b *Service, clock *setClock) {
		for undecided := range 3 {
			from := addr(undecided)
			var as []*attempt
			for range 3 {
				x, err := a.begin(itestCtx(t), adaMail, from, Device{})
				if err != nil {
					t.Fatal(err)
				}
				as = append(as, x)
			}
			a.takeBack(itestCtx(t), as[undecided], false)
			for i, x := range as {
				if i != undecided {
					a.failed(itestCtx(t), x)
				}
			}
			fail(t, b, fmt.Sprintf("one more when attempt %d was taken back", undecided+1), adaMail, from, "")
			_, err := signIn(t, b, adaMail, adaPass, from, "")
			wantWait(t, "then", err, 15*time.Minute)
		}
		// Two are forgotten 15 minutes after they came, also when the third had set its wait already.
		var as []*attempt
		for range 3 {
			x, err := a.begin(itestCtx(t), benMail, home, Device{})
			if err != nil {
				t.Fatal(err)
			}
			as = append(as, x)
		}
		a.takeBack(itestCtx(t), as[0], false)
		clock.add(15 * time.Minute)
		for range 2 {
			fail(t, b, "15 minutes later", benMail, home, "")
		}
		if _, err := signIn(t, b, benMail, benPass, home, ""); err != nil {
			t.Errorf("after two: %v", err)
		}
	})

	// Three that are still being looked at aren't three failures: they may all be right.
	sub("undecided", func(t *testing.T, _ *storetest.TestDB, a, b *Service, clock *setClock) {
		three := func(email string) (as []*attempt) {
			t.Helper()
			for range 3 {
				x, err := a.begin(itestCtx(t), email, home, Device{})
				if err != nil {
					t.Fatal(err)
				}
				as = append(as, x)
			}
			return as
		}
		refused := func(what, email string, wait time.Duration) {
			t.Helper()
			for _, s := range []*Service{a, a, b, b} { // from memory, too
				_, err := s.begin(itestCtx(t), email, home, Device{})
				wantWait(t, what, err, wait)
			}
		}
		as := three(adaMail)
		refused("three undecided", adaMail, time.Second)
		a.takeBack(itestCtx(t), as[2], true)
		clock.add(time.Second)
		if _, err := signIn(t, a, adaMail, adaPass, home, ""); err != nil {
			t.Errorf("one of them was right: %v", err)
		}
		const nobody = "nobody@example.org"
		for _, email := range []string{benMail, nobody} {
			as = three(email)
			a.failed(itestCtx(t), as[2])
			a.failed(itestCtx(t), as[0])
			refused("two failures and one undecided", email, time.Second)
			a.failed(itestCtx(t), as[1])
			clock.add(time.Second)
			refused("three failures", email, 15*time.Minute-time.Second)
		}
		// One that is never decided, since its server was killed, counts as a failure.
		three(adaMail)
		clock.add(10*time.Second - time.Millisecond)
		refused("undecided for nearly 10 s", adaMail, time.Second)
		clock.add(time.Second)
		refused("never decided", adaMail, 15*time.Minute-11*time.Second+time.Millisecond)
	})

	sub("unlock", func(t *testing.T, tdb *storetest.TestDB, a, b *Service, clock *setClock) {
		for _, email := range []string{adaMail, benMail} {
			for range 3 {
				fail(t, a, "failure", email, home, "")
			}
			_, err := signIn(t, a, email, wrong, home, "")
			wantWait(t, "held", err, 15*time.Minute)
		}
		ada, err := b.UserByEmail(itestCtx(t), adaMail)
		if err != nil {
			t.Fatal(err)
		}
		if err := b.Unlock(itestCtx(t), system, ada, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := signIn(t, b, adaMail, adaPass, home, ""); err != nil {
			t.Errorf("unlocked: %v", err)
		}
		clock.add(5 * time.Second) // what the node that refused remembers
		if _, err := signIn(t, a, adaMail, adaPass, home, ""); err != nil {
			t.Errorf("unlocked, on the node that refused: %v", err)
		}
		_, err = signIn(t, b, benMail, benPass, home, "")
		wantWait(t, "somebody else", err, 15*time.Minute-5*time.Second)
		if got := storetest.QueryString(t, tdb.SuperURL, "SELECT string_agg(actor_kind || ' ' || resource_kind || ' ' || resource_id, ',') FROM audit_events WHERE action = 'user.unlock'"); got != "system user "+ada.ID.String() {
			t.Errorf("audit: %s", got)
		}
	})

	sub("a new password", func(t *testing.T, tdb *storetest.TestDB, a, b *Service, _ *setClock) {
		for i := range 100 {
			fail(t, a, "failure", adaMail, addr(i), "")
		}
		for range 3 {
			fail(t, a, "failure", benMail, home, "")
		}
		ada, err := b.UserByEmail(itestCtx(t), adaMail)
		if err != nil {
			t.Fatal(err)
		}
		if err := b.SetPassword(itestCtx(t), system, ada, nextPass, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := signIn(t, a, adaMail, nextPass, addr(1), ""); err != nil {
			t.Errorf("after set-password: %v", err)
		}
		_, err = signIn(t, a, benMail, benPass, home, "")
		wantWait(t, "somebody else", err, 15*time.Minute)
		// The counters hold no e-mail and nothing that was typed.
		if n := storetest.QueryInt(t, tdb.SuperURL, "SELECT count(*) FROM sign_in_failures WHERE octet_length(key) <> 32 OR octet_length(account) <> 32"); n != 0 {
			t.Errorf("%d counters whose key isn't a hash", n)
		}
	})
}

// itest:sign-in-at-once: many attempts for one account at the same moment, right and wrong ones, on two servers, from one address and from several, beside
// a command that clears the counters: each is decided or has to wait, and none ends in a deadlock.
func TestSignInAtOnce(t *testing.T) {
	each(t, func(t *testing.T, tdb *storetest.TestDB, ada, _ core.User) {
		a, b := node(t, tdb.AppURL, Options{}), node(t, tdb.AppURL, Options{})
		for round := range 40 {
			a.refusals.m, b.refusals.m = map[[32]byte]refusal{}, map[[32]byte]refusal{}
			var wg sync.WaitGroup
			for i := range 8 {
				wg.Go(func() {
					password, from := adaPass, home
					if i == 7 {
						password = wrong
					}
					if round%2 == 1 {
						from = addr(i % 3)
					}
					_, err := signIn(t, []*Service{a, b}[i%2], adaMail, password, from, "")
					var th *ThrottledError
					if err != nil && !errors.As(err, &th) && (i != 7 || !errors.Is(err, ErrSignIn)) {
						t.Errorf("round %d, attempt %d: %v", round, i, err)
					}
				})
			}
			if round%4 > 1 {
				wg.Go(func() {
					if err := b.Unlock(itestCtx(t), system, ada, ""); err != nil {
						t.Errorf("round %d, unlock: %v", round, err)
					}
				})
			}
			wg.Wait()
			if err := b.Unlock(itestCtx(t), system, ada, ""); err != nil {
				t.Fatal(err)
			}
		}
	})
}
