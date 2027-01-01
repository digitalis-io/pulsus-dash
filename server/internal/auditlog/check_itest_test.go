//go:build itest

package auditlog

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"os"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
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

// checkAll checks the whole log in parts of so many entries, and at once, which must be the same: nobody may write meanwhile.
func (e *gatherEnv) checkAll(part int) core.AuditCheck {
	e.t.Helper()
	all := e.checkParts(part)
	s := New(e.db, nil)
	s.part.entries, s.part.time = part, time.Minute
	if c, err := s.AuditCheckAll(context.Background(), &core.RequestCtx{Org: e.org}, nil); err != nil || !c.Next.IsZero() || c.Checked != all.Checked || c.Start != all.Start || !reflect.DeepEqual(c.Broken, all.Broken) ||
		!c.From.Equal(all.From) || c.Unclear.Count != all.Unclear.Count || c.Late.Count < all.Late.Count || c.Checked > 0 && (c.Hash == nil || c.To.Before(c.From)) {
		e.t.Errorf("all parts: %+v, %v, want %+v", c, err, all)
	}
	return all
}

// checkParts checks the whole log in parts of so many entries.
func (e *gatherEnv) checkParts(part int) core.AuditCheck {
	e.t.Helper()
	s := New(e.db, nil)
	s.part.entries, s.part.chunk, s.part.time = part, max(2, part/10), time.Minute
	rc := &core.RequestCtx{Org: e.org}
	all, err := s.AuditCheck(context.Background(), rc, core.AuditCheckQuery{})
	for err == nil && !all.Next.IsZero() {
		var c core.AuditCheck
		c, err = s.AuditCheck(context.Background(), rc, core.AuditCheckQuery{After: all.Next})
		if c.Checked > part || c.Start != "" {
			e.t.Errorf("a part of %d: %+v", part, c)
		}
		all.Checked += c.Checked
		all.Next, all.Broken = c.Next, c.Broken
		for _, x := range [][2]*core.AuditSome{{&all.Unclear, &c.Unclear}, {&all.Late, &c.Late}} {
			x[0].Count += x[1].Count
			x[0].At = append(x[0].At, x[1].At...)
		}
	}
	if err != nil {
		e.t.Fatal(err)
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
				// With another hash, and a number, it could be of a release before; but what follows shows that it isn't.
				switch {
				case i == 5 && strings.HasPrefix(col, "hash"):
					b = core.AuditBreak{Why: gap, At: at[6], After: at[5]}
				case i == 8 && strings.HasPrefix(col, "hash"):
					b = core.AuditBreak{Why: end, At: at[8]}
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
			fault{"the first five are gone, and a cut is put in for them", func() {
				exec("INSERT INTO audit_chain_cuts (org_id, at, hash) SELECT org_id, at - interval '1 microsecond', prev_hash FROM audit_events WHERE at = $1", at[5])
				remove(0, 4)()
			}, core.AuditBreak{Why: gap, At: at[5]}},
			fault{"all are gone, and the head is put in as a cut", func() {
				exec("INSERT INTO audit_chain_cuts (org_id, at, hash) SELECT org_id, last_at, last_hash FROM audit_chain_heads")
				remove(0, 8)()
			}, core.AuditBreak{Why: end}},
			fault{"all are gone, and the head is an old cut", func() {
				exec("INSERT INTO audit_chain_cuts (org_id, at, hash) SELECT org_id, last_at - interval '3 years', last_hash FROM audit_chain_heads")
				remove(0, 8)()
			}, core.AuditBreak{Why: end}},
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
		log := storetest.AuditEntries(t, e.tdb.SuperURL, e.org)
		for i, want := range []time.Time{{}, old} { // of those that nobody sees only the last one is known
			if c, err := s.AuditCheck(ctx, &core.RequestCtx{Org: e.org}, core.AuditCheckQuery{Expect: log[i].Hash}); err != nil || c.Broken != nil || !c.Expected.Equal(want) {
				t.Errorf("the hash of hidden entry %d: %+v, %v", i, c, err)
			}
		}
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
		if c, err := s.AuditCheck(ctx, &core.RequestCtx{Org: e.org}, core.AuditCheckQuery{After: old}); err != nil || c.Checked != 3 || c.Start != core.AuditContinues || c.Broken != nil {
			t.Errorf("after one that is hidden now: %+v, %v", c, err)
		}
		drop(1)
		is("all old ones are gone", core.AuditContinues, 3, "")
		for what, after := range map[string]time.Time{"nobody's": time.Now().Add(-time.Hour), "a later one": time.Now().Add(time.Hour)} {
			if c, err := s.AuditCheck(ctx, &core.RequestCtx{Org: e.org}, core.AuditCheckQuery{After: after}); !errors.Is(err, core.ErrAuditAfter) {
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
			if c := e.checkParts(200); c.Broken != nil {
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
			c, err := s.AuditCheck(ctx, rc, core.AuditCheckQuery{After: after})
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

// writeOld appends an entry as the releases before migration 59 did: its hash is that of the diff as it was sent, and the head says nothing of the form.
func (e *gatherEnv) writeOld(diff string, at time.Time) time.Time {
	e.t.Helper()
	log, prev := storetest.AuditEntries(e.t, e.tdb.SuperURL, e.org), []byte(nil)
	at = at.UTC().Truncate(time.Microsecond)
	if len(log) > 0 {
		last := log[len(log)-1]
		if prev = last.Hash; !at.After(last.At) {
			at = last.At.Add(time.Microsecond)
		}
	}
	id, sent, stored := uuid.New(), any(nil), any(nil)
	if diff != "" {
		sent, stored = json.RawMessage(diff), diff
	}
	canon, err := spec.Canonical(map[string]any{"action": "test", "actor_id": nil, "actor_kind": "local", "at": at.Format("2006-01-02T15:04:05.000000Z"), "diff": sent, "id": id.String(), "org_id": e.org.String(),
		"request_id": nil, "resource_id": "", "resource_kind": ""})
	if err != nil {
		e.t.Fatal(err)
	}
	hash := sha256.Sum256(append(slices.Clone(prev), canon...))
	storetest.Exec(e.t, e.tdb.SuperURL, "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, diff, prev_hash, hash) VALUES ($1, 13, $2, $3, 'local', 'test', $4, $5, $6)", uuid.UUID(e.org), at, id, stored, prev, hash[:])
	storetest.Exec(e.t, e.tdb.SuperURL, `INSERT INTO audit_chain_heads (org_id, last_at, last_id, last_hash) VALUES ($1, $2, $3, $4)
		ON CONFLICT (org_id) DO UPDATE SET last_at = excluded.last_at, last_id = excluded.last_id, last_hash = excluded.last_hash`, uuid.UUID(e.org), at, id, hash[:])
	return at
}

// itest:audit-check-before (T11-017): entries of a release before hold, however the numbers in them were sent, if it can be found out; else it is said that nobody can tell, and the check goes on. An entry of
// this release never passes for one of those.
func TestAuditCheckBefore(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		exec := func(sql string, args ...any) { storetest.Exec(t, e.tdb.SuperURL, sql, args...) }
		op := func(values ...string) string {
			var ops []string
			for _, v := range values {
				ops = append(ops, `{"op":"replace","path":"/n","value":`+v+`}`)
			}
			return "[" + strings.Join(ops, ",") + "]"
		}
		fixture, err := os.ReadFile("../../../api/fixtures/board-spec/v2-threshold-bounds.json")
		if err != nil {
			t.Fatal(err)
		}
		sound := []string{"", "null", `{"role": "admin"}`, op("1", "2.50", "0"), op("1e-9"), op("-1.5e-07", "2e-05", "7"), op("1e+21", "1.5e+22"), op("1.0E-4", "1.25E7"), op("2.5e-6", "1e16"), op("1e3"), op("15e2", "3"), op("-0", "0"), op("0", "-0.0", "1e-7"),
			op("1e-9", "0.000000001", "3"), op("1e3", "1e-9", "4E6"), string(fixture)}
		for i := range 40 { // as Go writes them
			n, err := json.Marshal([]float64{math.Pow(10, float64(i-20)) * 1.25, float64(i), -math.Pow(7, float64(i-20))})
			if err != nil {
				t.Fatal(err)
			}
			sound = append(sound, op(string(n)))
		}
		for _, diff := range sound {
			e.writeOld(diff, time.Now())
		}
		odd := e.writeOld(op("1000e-12", "0.001e3", "3"), time.Now())
		e.write(1, time.Now())
		e.writeOld(op("1"), time.Now())
		e.write(2, time.Now())
		n := len(sound) + 4
		for _, part := range []int{1000, 7, 1} {
			if c := e.checkAll(part); c.Broken != nil || c.Checked != n || c.Late.Count != 0 || c.Unclear.Count != 1 || !c.Unclear.At[0].Equal(odd) {
				t.Errorf("in parts of %d: %+v %+v, want %s unclear", part, c, c.Broken, odd)
			}
		}
		log := storetest.AuditEntries(t, e.tdb.SuperURL, e.org)
		text, number, now, last := log[2], log[3], log[n-3], log[n-1]
		try := func(what string, why core.AuditFault, at time.Time, unclear int, sql string, args ...any) {
			t.Helper()
			exec("CREATE TABLE kept AS SELECT * FROM audit_events")
			exec(sql, args...)
			c := e.checkAll(1000)
			if (c.Broken == nil) != (why == "") || c.Broken != nil && (c.Broken.Why != why || !c.Broken.At.Equal(at)) || c.Unclear.Count != unclear {
				t.Errorf("%s: %+v %+v", what, c.Broken, c.Unclear)
			}
			exec("DELETE FROM audit_events")
			exec("INSERT INTO audit_events SELECT * FROM kept")
			exec("DROP TABLE kept")
		}
		const set = "UPDATE audit_events SET "
		try("an old one without numbers", core.AuditChanged, text.At, 0, set+`diff = '{"role": "viewer"}' WHERE at = $1`, text.At)
		try("an old one with a number", "", time.Time{}, 2, set+"action = 'x' WHERE at = $1", number.At)
		try("an old one with what nothing writes", core.AuditChanged, number.At, 0, set+"reason = '{}' WHERE at = $1", number.At)
		try("a new one with a number", core.AuditChanged, now.At, 1, set+"action = 'x' WHERE at = $1", now.At)
		try("a new one made an old one", core.AuditGap, log[n-2].At, 2, set+"action = 'x', hash = sha256('x') WHERE at = $1", now.At)
		try("the last one made an old one", core.AuditEnd, last.At, 2, set+"action = 'x', hash = sha256('x') WHERE at = $1", last.At)
	})
}

// itest:audit-check-late (T11-017): an old form long after the new one began is named, whether it holds or not: no server of this release writes it.
func TestAuditCheckLate(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		storetest.CreateLeaf(t, e.tdb.OwnerURL, -1)
		day := func(n int) time.Time { return time.Now().Add(time.Duration(n) * 24 * time.Hour) }
		e.writeOld("", day(-20))
		e.write(1, day(-19))
		e.writeOld("", day(-13)) // a roll, or a step back to the release before
		late := e.writeOld("", day(-11))
		e.write(1, day(-10))
		unclear := e.writeOld("[1000e-12]", day(-9))
		is := func(what string, part int) {
			t.Helper()
			if c := e.checkAll(part); c.Broken != nil || c.Checked != 6 || c.Late.Count != 2 || !c.Late.At[0].Equal(late) || !c.Late.At[1].Equal(unclear) || c.Unclear.Count != 1 {
				t.Errorf("%s, in parts of %d: %+v %+v", what, part, c, c.Broken)
			}
		}
		is("as written", 100)
		is("as written", 1)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_chain_heads SET new_since = NULL")
		is("the log has forgotten since when", 100)
		s := New(e.db, nil) // the parts tell each other
		s.part.entries = 1
		if c, err := s.AuditCheckAll(context.Background(), &core.RequestCtx{Org: e.org}, nil); err != nil || c.Late.Count != 2 || len(c.Late.At) != 2 || c.Unclear.Count != 1 {
			t.Errorf("all at once: %+v, %v", c, err)
		}
	})
}

// itest:audit-check-old, of what changes between its two reads: the oldest entry is dropped, or the first one is written.
func TestAuditCheckBetween(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		storetest.CreateLeaf(t, e.tdb.OwnerURL, -20)
		s := New(e.db, nil)
		check := func(what string, n int, start core.AuditStart, between func()) {
			t.Helper()
			s.between = func() { s.between = nil; between() }
			if c, err := s.AuditCheck(context.Background(), &core.RequestCtx{Org: e.org}, core.AuditCheckQuery{}); err != nil || c.Broken != nil || c.Checked != n || c.Start != start {
				t.Errorf("%s: %+v %+v, %v", what, c, c.Broken, err)
			}
		}
		now := time.Now().UTC()
		e.write(1, time.Date(now.Year(), now.Month()-20, 2, 0, 0, 0, 0, time.UTC))
		check("the first new one is written", 1, core.AuditContinues, func() { e.write(1, now) })
		e.write(1, time.Now())
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'audit', 25, now())", uuid.UUID(e.org))
		check("the oldest one is dropped", 2, core.AuditContinues, func() {
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM retention_policies")
			if r, err := e.db.MaintainAuditPartitions(context.Background(), 3); err != nil || r.Dropped != 1 {
				t.Errorf("dropped %+v, %v", r, err)
			}
		})
	})
}

// A part that begins anew, as what was checked is too old by now, counts anew.
func TestAuditCheckAllAnew(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		storetest.CreateLeaf(t, e.tdb.OwnerURL, -20)
		now := time.Now().UTC()
		e.write(1, time.Date(now.Year(), now.Month()-20, 2, 0, 0, 0, 0, time.UTC))
		first := e.write(1, now)
		last := e.write(1, now)
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'audit', 25, now())", uuid.UUID(e.org))
		s := New(e.db, nil)
		s.part.entries = 1
		s.between = func() { storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM retention_policies") }
		hash := storetest.AuditEntries(t, e.tdb.SuperURL, e.org)[2].Hash
		if c, err := s.AuditCheckAll(context.Background(), &core.RequestCtx{Org: e.org}, hash); err != nil || c.Broken != nil || c.Checked != 2 || !c.From.Equal(first) || !c.To.Equal(last) || c.Start != core.AuditContinues || !c.Expected.Equal(last) {
			t.Errorf("%+v %+v, %v", c, c.Broken, err)
		}
	})
}

// itest:audit-check-expect (T11-017): whoever kept a hash finds the entry that has it, in whatever part that is; of a log that was written anew nobody does.
func TestAuditCheckExpect(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		for n := range 5 {
			e.write(n, time.Now())
		}
		s, rc := New(e.db, nil), &core.RequestCtx{Org: e.org}
		s.part.entries = 2
		for i, x := range storetest.AuditEntries(t, e.tdb.SuperURL, e.org) {
			q, found := core.AuditCheckQuery{Expect: x.Hash}, time.Time{}
			for part := 0; part == 0 || !q.After.IsZero(); part++ {
				c, err := s.AuditCheck(context.Background(), rc, q)
				if err != nil {
					t.Fatal(err)
				}
				if !c.Expected.IsZero() {
					if part != i/2 {
						t.Errorf("entry %d is in part %d", i, part)
					}
					found = c.Expected
				}
				q.After = c.Next
			}
			if !found.Equal(x.At) {
				t.Errorf("entry %d: %s, want %s", i, found, x.At)
			}
		}
		if c, err := s.AuditCheck(context.Background(), rc, core.AuditCheckQuery{Expect: make([]byte, 32)}); err != nil || !c.Expected.IsZero() {
			t.Errorf("nobody's: %+v, %v", c, err)
		}
	})
}
