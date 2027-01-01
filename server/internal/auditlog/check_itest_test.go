//go:build itest

package auditlog

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// write writes an entry; n says which fields it has, 0 none but what every release wrote.
func (e *gatherEnv) write(n int, at time.Time) time.Time {
	e.t.Helper()
	ev := core.AuditEvent{ID: uuid.New(), At: at, Actor: core.LocalActor(), Action: "test"}
	if n%3 > 0 {
		ev.Actor.Address, ev.Actor.Token, ev.ResourceKind, ev.ResourceID, ev.RequestID = netip.MustParseAddr("192.0.2.7"), uuid.New(), "board", "b", "r"
		ev.Diff = fmt.Appendf(nil, `[{"op":"replace","path":"/n","value":%d.50}]`, n)
	}
	if n%3 > 1 {
		ev.Subject, ev.Version = uuid.New(), int64(n)
	}
	if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) (err error) {
		ev, err = tx.AppendAudit(ctx, ev)
		return err
	}); err != nil {
		e.t.Fatal(err)
	}
	return ev.At
}

// checkAll checks the whole log in parts of so many entries.
func (e *gatherEnv) checkAll(part int) core.AuditCheck {
	e.t.Helper()
	s := New(e.db, nil)
	s.part.entries, s.part.chunk, s.part.time = part, max(2, part/10), time.Minute
	rc := &core.RequestCtx{Org: e.org}
	all, err := s.AuditCheck(context.Background(), rc, time.Time{})
	for err == nil && !all.Next.IsZero() {
		var c core.AuditCheck
		c, err = s.AuditCheck(context.Background(), rc, all.Next)
		if c.Checked > part || c.Start != "" {
			e.t.Errorf("a part of %d: %+v", part, c)
		}
		all.Checked += c.Checked
		all.Next, all.Broken = c.Next, c.Broken
	}
	if err != nil {
		e.t.Fatal(err)
	}
	// All parts put together are the same.
	if c, err := s.AuditCheckAll(context.Background(), rc); err != nil || c.Checked != all.Checked || c.Start != all.Start || !c.Next.IsZero() || !reflect.DeepEqual(c.Broken, all.Broken) || c.Checked > 0 && (c.Hash == nil || !c.From.Equal(all.From) || c.To.Before(c.From)) {
		e.t.Errorf("all parts: %+v, %v, want %+v", c, err, all)
	}
	return all
}

// itest:audit-check (T11-017): whatever is changed, removed, put in or moved, anywhere, is found and named, in one part or in many; what nobody touched never is.
func TestAuditCheck(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		if c := e.checkAll(5); c.Broken != nil || c.Checked != 0 || c.Hash != nil {
			t.Errorf("nothing was written: %+v", c)
		}
		var at []time.Time
		for n := range 9 {
			at = append(at, e.write(n, time.Now()))
		}
		exec := func(sql string, args ...any) { storetest.Exec(t, e.tdb.SuperURL, sql, args...) }
		exec("CREATE TABLE kept AS SELECT * FROM audit_events")
		exec("CREATE TABLE kept_heads AS SELECT * FROM audit_chain_heads")
		all := []int{100, 9, 8, 4, 1}
		for _, part := range all {
			if c := e.checkAll(part); c.Broken != nil || c.Checked != 9 || c.Start != core.AuditFirst || !c.From.Equal(at[0]) {
				t.Errorf("untouched, in parts of %d: %+v", part, c)
			}
		}
		const set, one, forged = "UPDATE audit_events SET ", " WHERE at = $1", `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, prev_hash, hash) SELECT org_id, 13, $2, $3, 'local', 'test', hash, $4 FROM audit_events WHERE at = $1`
		type fault struct {
			what string
			do   func()
			core.AuditBreak
		}
		changed, gap, end := core.AuditChanged, core.AuditGap, core.AuditEnd
		var faults []fault
		for _, i := range []int{0, 5, 8} { // at the beginning, in the middle, at the end
			for _, col := range []string{"id = gen_random_uuid()", "actor_kind = 'user'", "actor_id = gen_random_uuid()", "token_id = gen_random_uuid()", "action = 'test.b'", "resource_kind = 'x'", "resource_id = 'x'", "request_id = 'x'", "diff = '{}'",
				"subject_id = gen_random_uuid()", "subject_version = 77", "ip = '192.0.2.8'", "ip = '192.0.2.7/24'", "reason = '{}'", "on_behalf_of = gen_random_uuid()", "hash = sha256('x')", "prev_hash = sha256('x')"} {
				b := core.AuditBreak{Why: changed, At: at[i]}
				if i > 0 {
					b.After = at[i-1]
				}
				faults = append(faults, fault{fmt.Sprintf("%s of %d", col, i), func() { exec(set+col+one, at[i]) }, b})
			}
		}
		remove := func(from, to int) func() {
			return func() { exec("DELETE FROM audit_events WHERE at BETWEEN $1 AND $2", at[from], at[to]) }
		}
		// Put in with a hash of its own that is right, and following on from the one before.
		put := func(after int, by time.Duration) func() {
			return func() {
				id, when := uuid.New(), at[after].Add(by)
				prev := storetest.QueryString(t, e.tdb.SuperURL, "SELECT encode(hash, 'hex') FROM audit_events WHERE at = $1", at[after])
				var raw []byte
				if _, err := fmt.Sscanf(prev, "%x", &raw); err != nil {
					t.Fatal(err)
				}
				hash, err := store.AuditHash(raw, e.org, core.AuditEvent{ID: id, At: when, Actor: core.Actor{Kind: core.ActorLocal}, Action: "test"})
				if err != nil {
					t.Fatal(err)
				}
				exec(forged, at[after], when, id, hash[:])
			}
		}
		faults = append(faults,
			fault{"the first is gone", remove(0, 0), core.AuditBreak{Why: gap, At: at[1]}},
			fault{"the first five are gone", remove(0, 4), core.AuditBreak{Why: gap, At: at[5]}},
			fault{"one is gone", remove(4, 4), core.AuditBreak{Why: gap, At: at[5], After: at[3]}},
			fault{"the last is gone", remove(8, 8), core.AuditBreak{Why: end, At: at[7]}},
			fault{"all but the first are gone", remove(1, 8), core.AuditBreak{Why: end, At: at[0]}},
			fault{"all are gone", remove(0, 8), core.AuditBreak{Why: end}},
			fault{"one is put in", put(3, time.Microsecond), core.AuditBreak{Why: gap, At: at[4], After: at[3].Add(time.Microsecond)}},
			fault{"one is put in at the end", put(8, time.Second), core.AuditBreak{Why: end, At: at[8].Add(time.Second)}},
			fault{"one is put in before the first", func() {
				exec(`INSERT INTO audit_events SELECT (jsonb_populate_record(e, jsonb_build_object('at', at - interval '1 second', 'id', gen_random_uuid()))).* FROM audit_events e WHERE at = $1`, at[0])
			}, core.AuditBreak{Why: changed, At: at[0].Add(-time.Second)}},
			fault{"one is moved", func() { exec(set+"at = $2"+one, at[2], at[6].Add(time.Microsecond)) }, core.AuditBreak{Why: gap, At: at[3], After: at[1]}},
			fault{"the head is set back", func() {
				exec("UPDATE audit_chain_heads h SET last_hash = e.hash, last_at = e.at FROM audit_events e WHERE e.at = $1", at[7])
			}, core.AuditBreak{Why: end, At: at[8]}},
			fault{"the head is gone", func() { exec("DELETE FROM audit_chain_heads") }, core.AuditBreak{Why: end, At: at[8]}},
			fault{"a cut that isn't", func() {
				exec("INSERT INTO audit_chain_cuts (org_id, at, hash) SELECT org_id, at - interval '1 day', sha256('x') FROM audit_events WHERE at = $1", at[0])
			}, core.AuditBreak{Why: gap, At: at[0]}},
		)
		for _, f := range faults {
			exec("DELETE FROM audit_events")
			exec("DELETE FROM audit_chain_heads")
			exec("DELETE FROM audit_chain_cuts")
			exec("INSERT INTO audit_events SELECT * FROM kept")
			exec("INSERT INTO audit_chain_heads SELECT * FROM kept_heads")
			if f.do(); t.Failed() {
				return
			}
			for _, part := range all {
				if c := e.checkAll(part); c.Broken == nil || c.Broken.Why != f.Why || !c.Broken.At.Equal(f.At) || !c.Broken.After.Equal(f.After) || !c.Next.IsZero() {
					t.Errorf("%s, in parts of %d: %+v, want %+v", f.what, part, c.Broken, f.AuditBreak)
				}
			}
		}
	})
}

// itest:audit-check-old (T11-008, T11-017): hidden entries and those that were dropped are no fault, nor that none is left that is new enough; what is missing beside them is.
func TestAuditCheckOld(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		ctx, s := context.Background(), New(e.db, nil)
		for _, k := range []int{-30, -20} {
			storetest.CreateLeaf(t, e.tdb.OwnerURL, k)
		}
		month := func(k int) time.Time {
			now := time.Now().UTC()
			return time.Date(now.Year(), now.Month()+time.Month(k), 2, 0, 0, 0, 0, time.UTC)
		}
		is := func(what string, start core.AuditStart, n int, why core.AuditFault) {
			t.Helper()
			c := e.checkAll(2)
			if c.Start != start || c.Checked != n || (c.Broken == nil) != (why == "") || c.Broken != nil && c.Broken.Why != why || why == "" && c.Hash == nil {
				t.Errorf("%s: %+v %+v", what, c, c.Broken)
			}
		}
		e.write(1, month(-30))
		old := e.write(2, month(-20))
		is("all are hidden", "", 0, "")
		drop := func(want int) {
			t.Helper()
			if r, err := e.db.MaintainAuditPartitions(ctx, 3); err != nil || r.Dropped != want {
				t.Fatalf("dropped %+v, %v", r, err)
			}
		}
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'audit', 25, now())", uuid.UUID(e.org))
		drop(1)
		is("one month is gone, one seen", core.AuditContinues, 1, "")
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM retention_policies")
		for n := range 3 {
			e.write(n, time.Now())
		}
		is("one is hidden", core.AuditContinues, 3, "")
		// It was checked up to there, and is too old by now: the rest is checked from its beginning.
		if c, err := s.AuditCheck(ctx, &core.RequestCtx{Org: e.org}, old); err != nil || c.Checked != 3 || c.Start != core.AuditContinues || c.Broken != nil {
			t.Errorf("after one that is hidden now: %+v, %v", c, err)
		}
		drop(1)
		is("all old ones are gone", core.AuditContinues, 3, "")
		for what, after := range map[string]time.Time{"nobody's": time.Now().Add(-time.Hour), "a later one": time.Now().Add(time.Hour)} {
			if c, err := s.AuditCheck(ctx, &core.RequestCtx{Org: e.org}, after); !errors.Is(err, core.ErrAuditAfter) {
				t.Errorf("after %s: %+v, %v", what, c, err)
			}
		}
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM audit_chain_cuts")
		is("the cut is gone", "", 0, core.AuditGap)
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM audit_events")
		is("all are gone", "", 0, core.AuditEnd)
	})
}

// itest:audit-check-beside (T11-017): entries that are written while it runs, by many at once, are no fault.
func TestAuditCheckBeside(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		e.write(1, time.Now())
		done := make(chan error, 4)
		for range 4 {
			go func() {
				for range 300 {
					if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
						_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "test"})
						return err
					}); err != nil {
						done <- err
						return
					}
				}
				done <- nil
			}()
		}
		for left := 4; left > 0; {
			if c := e.checkAll(200); c.Broken != nil {
				t.Fatalf("a fault that isn't: %+v", c.Broken)
			}
			select {
			case err := <-done:
				if left--; err != nil {
					t.Error(err)
				}
			default:
			}
		}
		if c := e.checkAll(200); c.Checked != 1201 || c.Broken != nil {
			t.Errorf("in the end: %+v", c)
		}
	})
}

// itest:audit-check-many (T11-017): a long log is checked in parts that are bounded in entries, time and memory. DASH_AUDIT_ROWS sets how many entries.
func TestAuditCheckMany(t *testing.T) {
	n := 45_000
	if v := os.Getenv("DASH_AUDIT_ROWS"); v != "" {
		n, _ = strconv.Atoi(v)
	}
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		ctx := context.Background()
		at, prev, large := time.Now().UTC().Truncate(time.Microsecond).Add(-time.Duration(n)*time.Microsecond), []byte(nil), strings.Repeat("x", 2_000_000)
		for i := 0; i < n; {
			var ats []time.Time
			var ids, diffs []string
			var prevs, hashes [][]byte
			for ; len(ids) < 5_000 && i < n; i++ {
				ev := core.AuditEvent{ID: uuid.New(), At: at.Add(time.Duration(i) * time.Microsecond), Actor: core.Actor{Kind: core.ActorLocal}, Action: "test", Diff: fmt.Appendf(nil, `{"n": %d, "title": "Checkout"}`, i)}
				if i%(n/40) == 0 {
					ev.Diff = []byte(`{"text": "` + large + `"}`)
				}
				hash, err := store.AuditHash(prev, e.org, ev)
				if err != nil {
					t.Fatal(err)
				}
				ats, ids, diffs, prevs, hashes = append(ats, ev.At), append(ids, ev.ID.String()), append(diffs, string(ev.Diff)), append(prevs, prev), append(hashes, hash[:])
				prev = hash[:]
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, diff, prev_hash, hash) SELECT $1, 13, x.at, x.id::uuid, 'local', 'test', x.diff::jsonb, x.prev, x.hash
				FROM unnest($2::timestamptz[], $3::text[], $4::text[], $5::bytea[], $6::bytea[]) x (at, id, diff, prev, hash)`, uuid.UUID(e.org), ats, ids, diffs, prevs, hashes)
		}
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO audit_chain_heads (org_id, last_at, last_id, last_hash) VALUES ($1, $2, gen_random_uuid(), $3)", uuid.UUID(e.org), at, prev)
		runtime.GC()
		var before, now runtime.MemStats
		runtime.ReadMemStats(&before)
		s, rc, after, checked, parts, slowest, most := New(e.db, nil), &core.RequestCtx{Org: e.org}, time.Time{}, 0, 0, time.Duration(0), uint64(0)
		for {
			begin := time.Now()
			c, err := s.AuditCheck(ctx, rc, after)
			if err != nil || c.Broken != nil || c.Checked > 20_000 {
				t.Fatalf("%+v, %v", c, err)
			}
			slowest, checked, parts = max(slowest, time.Since(begin)), checked+c.Checked, parts+1
			runtime.ReadMemStats(&now)
			most = max(most, now.HeapAlloc-min(now.HeapAlloc, before.HeapAlloc))
			if after = c.Next; after.IsZero() {
				break
			}
		}
		t.Logf("%d entries in %d parts, the slowest %v, at most %d MB more", checked, parts, slowest, most>>20)
		if checked != n || parts < n/20_000 || slowest > 5*time.Second || most > 60<<20 {
			t.Errorf("%d entries in %d parts, the slowest %v, %d MB more", checked, parts, slowest, most>>20)
		}
	})
}
