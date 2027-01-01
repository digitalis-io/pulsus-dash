//go:build itest

package auditlog

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

type said struct {
	Count, From, To int64
	Reasons         map[string]int64
	Addresses       []topAddress
	MoreAddresses   bool
	Others          int
}

type gatherEnv struct {
	t   *testing.T
	tdb *storetest.TestDB
	db  *store.Db
	org core.OrgID
}

func gatherClusters(t *testing.T, f func(t *testing.T, e *gatherEnv)) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := &gatherEnv{t: t, tdb: storetest.NewDB(t, c)}
			ctx := context.Background()
			if _, err := store.Migrate(ctx, e.tdb.OwnerURL, store.MigrateOptions{Seed: func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default", Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}}); err != nil {
				t.Fatal(err)
			}
			var err error
			if e.db, err = store.Open(ctx, e.tdb.AppURL, 8); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(e.db.Close)
			install, err := e.db.InstallState(ctx)
			if err != nil {
				t.Fatal(err)
			}
			e.org = install.BootstrapOrg
			f(t, e)
		})
	}
}

func (e *gatherEnv) gatherer() *Gatherer {
	return NewGatherer(e.db, e.org, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

// entries is the log as it is stored, and what each entry says; the chain must hold.
func (e *gatherEnv) entries() ([]storetest.AuditEntry, []said) {
	e.t.Helper()
	if n := storetest.BrokenAudit(e.t, e.tdb.SuperURL, e.org, store.AuditHash); n != 0 {
		e.t.Errorf("%d entries don't verify", n)
	}
	all := storetest.AuditEntries(e.t, e.tdb.SuperURL, e.org)
	out := make([]said, len(all))
	for i, x := range all {
		if err := json.Unmarshal(x.Diff, &out[i]); err != nil {
			e.t.Fatal(err)
		}
	}
	return all, out
}

func write(t *testing.T, g *Gatherer) {
	t.Helper()
	if err := g.Write(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func person(n int) uuid.UUID { return uuid.UUID{0: 1, 14: byte(n >> 8), 15: byte(n)} } // #nosec G115 -- small numbers

func refused(who uuid.UUID, a netip.Addr) core.Refusal {
	return core.Refusal{Action: "sign_in.refused", Reason: "failed", Subject: who, Address: a}
}

// itest:audit-gather-target (T11-017): who is really after one person can't hide them behind failures of others.
func TestGatherNamesTheTarget(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		g, attacker := e.gatherer(), netip.MustParseAddr("203.0.113.9")
		for i := range 10 {
			g.Note(refused(person(i), addr4(i)))
		}
		for range 5000 {
			g.Note(refused(person(99), attacker))
		}
		write(t, g)
		all, says := e.entries()
		if len(all) != 11 {
			t.Fatalf("%d entries", len(all))
		}
		x, s := all[0], says[0]
		if x.ResourceKind != "user" || x.ResourceID != person(99).String() || x.Actor.Kind != core.ActorNobody || x.Actor.ID != uuid.Nil || x.Actor.Address != attacker ||
			s.Count != 5000 || s.Reasons["failed"] != 5000 || len(s.Addresses) != 1 || s.Addresses[0] != (topAddress{"203.0.113.9", 5000}) || s.MoreAddresses || s.Others != 0 || s.From == 0 || s.To < s.From {
			t.Errorf("the first entry: %+v %+v", x.AuditEvent, s)
		}
		if last := says[10]; last.Others != 1 || last.Count != 1 || all[10].ResourceID != "" {
			t.Errorf("the others: %+v %+v", all[10].AuditEvent, last)
		}
		write(t, g)
		if all, _ := e.entries(); len(all) != 11 {
			t.Errorf("nothing was refused since, and there are %d entries", len(all))
		}
	})
}

// Attempts that come too soon are refused from memory, so anybody can send as many as they like: they don't hide who was tried with wrong passwords, nor a token that was used.
func TestGatherThrottledHideNobody(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		g := e.gatherer()
		for _, x := range []struct{ action, tried, throttled string }{{"sign_in.refused", "failed", "throttled"}, {"token.refused", "token.revoked", "token.throttled"}} {
			for i := range 15 {
				g.Note(core.Refusal{Action: x.action, Reason: x.tried, Subject: person(i), Address: addr4(i)})
				for range 200 {
					g.Note(core.Refusal{Action: x.action, Reason: x.throttled, Subject: person(i), Address: addr4(i)})
				}
			}
			for range 50 {
				g.Note(core.Refusal{Action: x.action, Reason: x.tried, Subject: person(99), Address: addr4(99)})
			}
		}
		write(t, g)
		all, says := e.entries()
		if len(all) != 22 {
			t.Fatalf("%d entries", len(all))
		}
		for _, i := range []int{0, 11} {
			if all[i].ResourceID != person(99).String() || says[i].Count != 50 {
				t.Errorf("%s: the first is %s with %d, want the one that was really tried", all[i].Action, all[i].ResourceID, says[i].Count)
			}
		}
	})
}

// itest:audit-gather-bounds (T11-017): however much is refused, a few entries say so and their counts add up; nothing is lost when writing fails, and nothing is there
// twice when it worked and the answer got lost.
func TestGatherBounds(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		g, away := e.gatherer(), errors.New("the database is away")
		note := func(n int) {
			for i := range n {
				g.Note(refused(person(i%500), addr4(i%5000)))
			}
		}
		add := func(from int, want int, total int64, what string) int {
			t.Helper()
			all, says := e.entries()
			var sum int64
			for _, s := range says[from:] {
				sum += s.Count
			}
			if len(all)-from != want || sum != total {
				t.Errorf("%s: %d entries more with %d refusals, want %d with %d", what, len(all)-from, sum, want, total)
			}
			return len(all)
		}
		note(100_000)
		write(t, g)
		n := add(0, 11, 100_000, "at once")
		if _, says := e.entries(); says[10].Others != 490 || !says[10].MoreAddresses || len(says[10].Addresses) != shownAddresses {
			t.Errorf("the others: %+v", says[10])
		}
		good := g.tx
		failing := func(what string, tx func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error) {
			t.Helper()
			g.tx = tx
			if err := g.Write(context.Background()); !errors.Is(err, away) {
				t.Fatalf("%s: %v", what, err)
			}
			g.tx = good
		}
		// Before anything is written, twice; then with all entries written and rolled back.
		note(1000)
		for range 2 {
			failing("no connection", func(context.Context, func(context.Context, *store.OrgTx) error) error { return away })
		}
		note(1000)
		failing("rolled back", func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error {
			return good(ctx, func(ctx context.Context, tx *store.OrgTx) error { return errors.Join(fn(ctx, tx), away) })
		})
		n = add(n, 0, 0, "after failed writes")
		note(1000)
		write(t, g)
		n = add(n, 11, 3000, "the next one")
		// The entries are there, and nobody said so.
		note(1000)
		lost := func(ctx context.Context, fn func(context.Context, *store.OrgTx) error) error {
			return errors.Join(good(ctx, fn), away)
		}
		failing("the answer is lost", lost)
		n = add(n, 11, 1000, "written, without an answer")
		note(500)
		failing("away when it looks", func(context.Context, func(context.Context, *store.OrgTx) error) error { return away })
		n = add(n, 0, 0, "away when it looks")
		write(t, g)
		n = add(n, 11, 500, "the rest alone")
		note(500)
		failing("the answer is lost again", lost)
		write(t, g)
		add(n, 11, 500, "not twice, also without anything new")
	})
}

// Each action has its entries, by person with their token too; what is known of nobody is one. Two servers write into one chain.
func TestGatherKinds(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		token := uuid.New()
		vic := core.Actor{Kind: core.ActorUser, ID: person(1), Name: "Vic", Address: addr4(1)}
		program := vic
		program.Token, program.TokenName = token, "ci"
		var wg sync.WaitGroup
		for range 2 {
			g := e.gatherer()
			for i := range 1000 {
				g.Note(core.Refusal{Action: "token.refused", Reason: "token.invalid", Address: addr4(i)})
			}
			for range 2 {
				g.Note(core.Refusal{Action: "token.refused", Reason: "token.revoked", Subject: token})
				g.Note(core.Refusal{Action: "access.refused", Reason: "board.write", Actor: vic, Address: vic.Address})
				g.Note(core.Refusal{Action: "access.refused", Reason: "user.manage", Actor: program, Address: vic.Address})
			}
			wg.Go(func() {
				if err := g.Write(context.Background()); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		all, says := e.entries()
		got := map[string]int{}
		for i, x := range all {
			if x.Action == "access.refused" && (x.ResourceKind != "organisation" || x.ResourceID != e.org.String() || x.Actor.Kind != core.ActorUser || x.Actor.ID != vic.ID || x.Actor.Address != vic.Address) ||
				x.Action == "token.refused" && (x.ResourceKind != "token" || x.Actor.Kind != core.ActorNobody || x.Actor.Token != uuid.Nil || x.Actor.Address.IsValid()) {
				t.Errorf("%+v", x.AuditEvent)
			}
			for why, n := range says[i].Reasons {
				got[x.Action+" "+why+" "+x.Actor.Token.String()[:4]+" "+x.ResourceID] += int(n)
			}
		}
		for k, n := range map[string]int{"token.refused token.invalid 0000 ": 2000, "token.refused token.revoked 0000 " + token.String(): 4,
			"access.refused board.write 0000 " + e.org.String(): 4, "access.refused user.manage " + token.String()[:4] + " " + e.org.String(): 4} {
			if got[k] != n {
				t.Errorf("%q: %d, want %d of %v", k, got[k], n, got)
			}
		}
		if len(all) != 8 {
			t.Errorf("%d entries", len(all))
		}
	})
}

// A request never waits for a write, and a write waits for a change no longer than it is given. Run writes now and then.
func TestGatherRun(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		g := e.gatherer()
		g.every = 20 * time.Millisecond
		held, free := make(chan struct{}), make(chan struct{})
		var wg sync.WaitGroup
		wg.Go(func() {
			if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				err := tx.LockAudit(ctx)
				close(held)
				<-free
				return err
			}); err != nil {
				t.Error(err)
			}
		})
		<-held
		g.Note(refused(person(1), addr4(1)))
		short, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		if err := g.Write(short); err == nil {
			t.Error("it was written while another held the lock")
		}
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		wg.Go(func() { g.Run(ctx) })
		time.Sleep(100 * time.Millisecond) // a write waits by now
		began := time.Now()
		for range 10_000 {
			g.Note(refused(person(1), addr4(1)))
		}
		if took := time.Since(began); took > time.Second {
			t.Errorf("10,000 refusals took %v beside a write that waits", took)
		}
		close(free)
		var sum int64
		for deadline := time.Now().Add(10 * time.Second); sum != 10_001 && time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
			sum = 0
			_, says := e.entries()
			for _, s := range says {
				sum += s.Count
			}
		}
		if sum != 10_001 {
			t.Errorf("%d refusals are written", sum)
		}
		stop()
		wg.Wait()
	})
}
