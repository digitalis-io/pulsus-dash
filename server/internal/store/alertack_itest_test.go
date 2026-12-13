//go:build itest

package store

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// upsertOne is a leader batch that writes one instance of rule in state with value v at at.
func upsertOne(rule uuid.UUID, lh [8]byte, state string, v float64, at time.Time) core.EvalBatch {
	return core.EvalBatch{Fencing: 7, Marks: []core.EvalMark{{Rule: rule, At: at, Status: "ok"}},
		Upserts: []core.InstanceRow{{Rule: rule, LabelsHash: lh, Labels: []byte(`{"job":"a"}`),
			SeriesLabels: []byte(`{"job":"a"}`), State: state, StateSince: at, LastEvalAt: &at, LastValue: &v, EvalState: []byte(`{}`),
			HistorySince: at}}}
}

func writeAckBatch(t *testing.T, d *Db, org core.OrgID, b core.EvalBatch) []core.InstanceKey {
	t.Helper()
	var keys []core.InstanceKey
	err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
		var err error
		keys, _, _, err = tx.WriteEvalBatch(ctx, b)
		return err
	})
	if err != nil {
		t.Fatalf("eval batch: %v", err)
	}
	return keys
}

// TestEpisodeTrigger (#640 §3.4): a leader upsert that keeps the state keeps the episode, one that
// changes it starts the next; an ack's write never moves it; a deleted and re-inserted instance
// starts again at 0 without an ack episode.
func TestEpisodeTrigger(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := bootstrapOrg(t, db)
			rule := insertRule(t, db, org, "episode")
			d := openApp(t, db)
			lh := [8]byte{1, 2, 3, 4, 5, 6, 7, 8}
			at := time.Now().UTC().Truncate(time.Millisecond)
			episode := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT episode || ' ' || coalesce(acked_episode::text, 'NULL') FROM alert_instances WHERE rule_id = $1", rule)
			}
			writeAckBatch(t, d, org, upsertOne(rule, lh, "firing", 1, at))
			if got := episode(); got != "0 NULL" {
				t.Fatalf("inserted: %s, want 0 NULL", got)
			}
			writeAckBatch(t, d, org, upsertOne(rule, lh, "firing", 2, at.Add(time.Minute)))
			if got := episode(); got != "0 NULL" {
				t.Errorf("firing → firing (value): %s, want 0 NULL", got)
			}
			writeAckBatch(t, d, org, upsertOne(rule, lh, "error", 2, at.Add(2*time.Minute)))
			if got := episode(); got != "1 NULL" {
				t.Errorf("firing → error: %s, want 1 NULL", got)
			}
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				return tx.SetAck(ctx, rule, lh, &AckSet{By: core.LocalPrincipalID, At: at.Add(3 * time.Minute), Episode: 1})
			})
			if err != nil {
				t.Fatalf("set ack: %v", err)
			}
			if got := episode(); got != "1 1" {
				t.Errorf("acked: %s, want 1 1", got)
			}
			if f := storetest.QueryString(t, db.SuperURL, "SELECT flags::text || ' ' || state FROM alert_instances WHERE rule_id = $1", rule); f != "1 error" {
				t.Errorf("acked: flags and state %s, want 1 error", f)
			}
			writeAckBatch(t, d, org, upsertOne(rule, lh, "normal", 0, at.Add(4*time.Minute)))
			if got := episode(); got != "2 1" {
				t.Errorf("error → normal: %s, want 2 1", got)
			}
			b := core.EvalBatch{Fencing: 7, Marks: []core.EvalMark{{Rule: rule, At: at.Add(4*time.Minute + time.Second), Status: "ok"}},
				Deletes: []core.InstanceKey{{Rule: rule, LabelsHash: lh}}}
			if keys := writeAckBatch(t, d, org, b); len(keys) != 1 {
				t.Fatalf("delete of a Normal row with a stale ack bit: %d keys, want 1", len(keys))
			}
			writeAckBatch(t, d, org, upsertOne(rule, lh, "firing", 1, at.Add(5*time.Minute)))
			if got := episode(); got != "0 NULL" {
				t.Errorf("re-inserted: %s, want 0 NULL", got)
			}
		})
	}
}

// ackLog writes alert_ack_seq (seq high) and one log row per seq at the given ages (superuser SQL).
func ackLog(t *testing.T, db *storetest.TestDB, org core.OrgID, rule uuid.UUID, ages map[int64]time.Duration, high int64) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_ack_seq (org_id, seq) VALUES ($1, $2)
		ON CONFLICT (org_id) DO UPDATE SET seq = EXCLUDED.seq`, uuid.UUID(org), high)
	for seq, age := range ages {
		var lh [8]byte
		binary.BigEndian.PutUint64(lh[:], uint64(seq)) //nolint:gosec // a small test number
		storetest.Exec(t, db.SuperURL, `INSERT INTO alert_ack_log (org_id, seq, at, rule_id, labels_hash, acked, actor_kind, actor_id)
			VALUES ($1, $2, now() - $3::interval, $4, $5, true, 'local', $6)`, uuid.UUID(org), seq, strconv.FormatInt(int64(age/time.Second), 10)+" seconds",
			rule, lh[:], core.LocalPrincipalID)
	}
}

// TestAckLogPrune (#640 §3.3): the prune removes only the contiguous prefix older than the cutoff
// (a row 8 days old above one 1 day old stays), moves pruned_through, and every page read returns
// the watermark, also an empty one and one with no seq row.
func TestAckLogPrune(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := bootstrapOrg(t, db)
			rule := insertRule(t, db, org, "prune")
			d := openApp(t, db)
			var pt int64
			var rows []AckLogRow
			page := func(after, high int64) {
				t.Helper()
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					var err error
					pt, rows, err = tx.AckLogPage(ctx, after, high, 1000)
					return err
				})
				if err != nil {
					t.Fatalf("page: %v", err)
				}
			}
			page(0, 10)
			if pt != 0 || len(rows) != 0 {
				t.Fatalf("no seq row: pruned_through %d, %d rows; want 0, 0", pt, len(rows))
			}
			old, young := 8*24*time.Hour, 24*time.Hour
			ackLog(t, db, org, rule, map[int64]time.Duration{1: old, 2: old, 3: old, 4: young, 5: old}, 5)
			var n int64
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				n, err = tx.PruneAckLog(ctx, time.Now().Add(-7*24*time.Hour))
				return err
			})
			if err != nil {
				t.Fatalf("prune: %v", err)
			}
			if n != 3 {
				t.Errorf("pruned %d rows, want 3 (seqs 1-3)", n)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT string_agg(seq::text, ',' ORDER BY seq) FROM alert_ack_log"); got != "4,5" {
				t.Errorf("log after the prune: %s, want 4,5 (the 8-day row above a 1-day row stays)", got)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT seq || ' ' || pruned_through FROM alert_ack_seq"); got != "5 3" {
				t.Errorf("seq row %s, want 5 3", got)
			}
			page(0, 5)
			if pt != 3 || len(rows) != 2 || rows[0].Seq != 4 || rows[1].Seq != 5 || rows[0].RuleUID != "prune" || !rows[0].Acked ||
				rows[0].Actor != core.LocalActor() {
				t.Errorf("page (0, 5]: pruned_through %d, rows %+v; want 3 and seqs 4, 5 of rule prune by the local actor", pt, rows)
			}
			page(5, 5)
			if pt != 3 || len(rows) != 0 {
				t.Errorf("empty page: pruned_through %d, %d rows; want 3, 0", pt, len(rows))
			}
		})
	}
}

// TestFeedTriggerCost (bench, #640 §8): a 5,000-row leader chunk, inserted and then changed, with
// the feed and episode triggers on every row, stays within the 2 s fenced budget.
func TestFeedTriggerCost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := bootstrapOrg(t, db)
			rule := insertRule(t, db, org, "cost")
			d := openApp(t, db)
			at := time.Now().UTC().Truncate(time.Millisecond)
			chunk := func(state string, v float64, at time.Time) core.EvalBatch {
				b := core.EvalBatch{Fencing: 7, Marks: []core.EvalMark{{Rule: rule, At: at, Status: "ok"}}}
				for i := range 5000 {
					var lh [8]byte
					binary.BigEndian.PutUint64(lh[:], uint64(i)) //nolint:gosec // a small test number
					b.Upserts = append(b.Upserts, upsertOne(rule, lh, state, v, at).Upserts[0])
				}
				return b
			}
			for i, b := range []core.EvalBatch{chunk("firing", 1, at), chunk("resolved", 0, at.Add(time.Minute))} {
				start := time.Now()
				writeAckBatch(t, d, org, b)
				took := time.Since(start)
				t.Logf("chunk %d: 5000 rows in %v", i+1, took)
				if took > 2*time.Second {
					t.Errorf("chunk %d took %v, over the 2 s fenced budget", i+1, took)
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_instances WHERE episode = 1"); n != 5000 {
				t.Errorf("%d rows in episode 1, want 5000", n)
			}
		})
	}
}

// insertRuleID inserts a live rule head with the given id (so the test knows the rules' order).
func insertRuleID(t *testing.T, db *storetest.TestDB, org core.OrgID, id uuid.UUID, uid string) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO folders (org_id, id, uid, title, path) SELECT $1, gen_random_uuid(), 'root', 'root', '/'
		WHERE NOT EXISTS (SELECT 1 FROM folders WHERE org_id = $1)`, uuid.UUID(org))
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
		SELECT $1, $2, $3, f.id, $2, $3, 'threshold', 1, 1, 7 FROM folders f WHERE f.org_id = $1 LIMIT 1`, uuid.UUID(org), id, uid)
}

// insertInstances writes rule's instances with labels_hash from .. to (big-endian) in state, as the
// superuser.
func insertInstances(t *testing.T, db *storetest.TestDB, rule uuid.UUID, from, to int, state string) {
	t.Helper()
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		last_eval_at, last_value, fencing, eval_state, history_since)
		SELECT r.org_id, r.id, int8send(k), jsonb_build_object('job', 'j' || k), '{}', $4, now(), now(), k, 1, '{}'::jsonb, now()
		FROM alert_rules r, generate_series($2::int, $3::int) AS k WHERE r.id = $1`, rule, from, to, state)
}

// span is one key range of a snapshot: (from, to], to nil for the open final span.
type span struct {
	from FeedKey
	to   *FeedKey
}

// feedWalk splits rules' live keys as a snapshot does (bounds every page rows, skip page − 1) and
// reads every span page by page; it returns the spans and the records read, span after span.
func feedWalk(t *testing.T, d *Db, org core.OrgID, rules []uuid.UUID, page int) ([]span, []InstanceRecord) {
	t.Helper()
	var spans []span
	prev := FeedKey{}
	var prevHash []byte // nil: before every key
	for {
		var b FeedKey
		var ok bool
		err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
			var err error
			b, ok, err = tx.FeedRangeBound(ctx, rules, prev.Rule, prevHash, page-1)
			return err
		})
		if err != nil {
			t.Fatalf("bound after %v: %v", prev, err)
		}
		if !ok {
			spans = append(spans, span{from: prev})
			break
		}
		spans = append(spans, span{from: prev, to: &b})
		prev, prevHash = b, b.LabelsHash[:]
		if len(spans) > 10000 {
			t.Fatal("the bounds do not end")
		}
	}
	var out []InstanceRecord
	for i, s := range spans {
		after, afterHash := s.from.Rule, []byte(nil)
		if i > 0 {
			afterHash = s.from.LabelsHash[:]
		}
		for {
			var recs []InstanceRecord
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				recs, err = tx.FeedLiveRange(ctx, rules, after, afterHash, s.to, page)
				return err
			})
			if err != nil {
				t.Fatalf("span %d: %v", i, err)
			}
			out = append(out, recs...)
			if len(recs) < page {
				break
			}
			last := recs[len(recs)-1]
			if s.to != nil && last.Rule == s.to.Rule && last.LabelsHash == s.to.LabelsHash {
				break
			}
			after, afterHash = last.Rule, append([]byte(nil), last.LabelsHash[:]...)
		}
	}
	return spans, out
}

// liveKeys is one unbounded keyset read of rules' live instances, page after page.
func liveKeys(t *testing.T, d *Db, org core.OrgID, rules []uuid.UUID) []FeedKey {
	t.Helper()
	var out []FeedKey
	var after uuid.UUID
	var afterHash []byte
	for {
		var recs []InstanceRecord
		err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
			var err error
			recs, err = tx.FeedLiveInstances(ctx, rules, after, afterHash, 1000)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range recs {
			out = append(out, FeedKey{Rule: r.Rule, LabelsHash: r.LabelsHash})
		}
		if len(recs) < 1000 {
			return out
		}
		after, afterHash = recs[len(recs)-1].Rule, append([]byte(nil), recs[len(recs)-1].LabelsHash[:]...)
	}
}

func keyLess(a, b FeedKey) bool {
	if c := bytes.Compare(a.Rule[:], b.Rule[:]); c != 0 {
		return c < 0
	}
	return bytes.Compare(a.LabelsHash[:], b.LabelsHash[:]) < 0
}

// checkWalk asserts the span sequence (the first starts at the start, each next one at the
// previous upper bound, bounds strictly increasing, the last open) and that the records read are
// the unbounded keyset read: no gap, no overlap, in key order.
func checkWalk(t *testing.T, spans []span, got []InstanceRecord, want []FeedKey) {
	t.Helper()
	if len(spans) == 0 || spans[0].from != (FeedKey{}) || spans[len(spans)-1].to != nil {
		t.Fatalf("spans %v: want the first from the start and the last open", spans)
	}
	for i := 1; i < len(spans); i++ {
		prev := spans[i-1]
		if prev.to == nil || spans[i].from != *prev.to {
			t.Fatalf("span %d starts at %v, not at span %d's upper bound %v", i, spans[i].from, i-1, prev.to)
		}
		if i > 1 && !keyLess(*spans[i-2].to, *prev.to) {
			t.Fatalf("bound %d (%v) is not above bound %d (%v)", i-1, *prev.to, i-2, *spans[i-2].to)
		}
	}
	if len(got) != len(want) {
		t.Fatalf("%d records over the spans, %d in one keyset read", len(got), len(want))
	}
	for i, r := range got {
		if k := (FeedKey{Rule: r.Rule, LabelsHash: r.LabelsHash}); k != want[i] {
			t.Fatalf("record %d is %v, want %v", i, k, want[i])
		}
	}
}

// TestFeedRangeReads (#670 §3.4): the bounds split the live keys into spans whose reads are, in
// order, one unbounded keyset read: for every rule or one, a page above the row count, an empty
// organisation, a closed span on a deleted rule's keys only, and a page dividing the rows exactly.
func TestFeedRangeReads(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := bootstrapOrg(t, db)
			a, b := uuid.MustParse("10000000-0000-4000-8000-000000000000"), uuid.MustParse("20000000-0000-4000-8000-000000000000")
			del, cr := uuid.MustParse("25000000-0000-4000-8000-000000000000"), uuid.MustParse("30000000-0000-4000-8000-000000000000")
			for _, r := range []struct {
				id  uuid.UUID
				uid string
			}{{a, "range-a"}, {b, "range-b"}, {del, "range-d"}, {cr, "range-c"}} {
				insertRuleID(t, db, org, r.id, r.uid)
			}
			insertInstances(t, db, a, 1, 30, "firing")
			insertInstances(t, db, a, 31, 35, "normal")
			insertInstances(t, db, b, 1, 30, "firing")
			insertInstances(t, db, del, 1, 10, "firing")
			insertInstances(t, db, cr, 1, 30, "firing")
			storetest.Exec(t, db.SuperURL, "UPDATE alert_rules SET deleted_at = now() WHERE id = $1", del)
			d := openApp(t, db)
			all := liveKeys(t, d, org, nil)
			if len(all) != 90 {
				t.Fatalf("%d live keys, want 90", len(all))
			}

			// The first bound from the start (a nil afterHash) is the 7th key.
			var first FeedKey
			var ok bool
			err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				var err error
				first, ok, err = tx.FeedRangeBound(ctx, nil, uuid.UUID{}, nil, 6)
				return err
			})
			if err != nil || !ok || first != all[6] {
				t.Fatalf("first bound %v, %v, %v; want %v", first, ok, err, all[6])
			}

			spans, got := feedWalk(t, d, org, nil, 7)
			checkWalk(t, spans, got, all)
			last := spans[len(spans)-1]
			var tail []InstanceRecord
			for _, r := range got {
				if keyLess(last.from, FeedKey{Rule: r.Rule, LabelsHash: r.LabelsHash}) {
					tail = append(tail, r)
				}
			}
			if len(tail) == 0 || len(tail) >= 7 {
				t.Errorf("the open final span holds %d rows, want 1…6", len(tail))
			}

			spans, got = feedWalk(t, d, org, []uuid.UUID{b}, 7)
			checkWalk(t, spans, got, liveKeys(t, d, org, []uuid.UUID{b}))
			if len(got) != 30 {
				t.Errorf("rule b alone: %d rows, want 30", len(got))
			}

			// 100 keys count for the bounds (the deleted rule's 10 too): a page of 101 has none.
			spans, got = feedWalk(t, d, org, nil, 101)
			checkWalk(t, spans, got, all)
			if len(spans) != 1 {
				t.Errorf("page 101: %d spans, want one open span", len(spans))
			}

			empty := newOrg(t, db, "range-empty")
			spans, got = feedWalk(t, d, empty, nil, 7)
			checkWalk(t, spans, got, nil)
			if len(spans) != 1 || len(got) != 0 {
				t.Errorf("empty organisation: %d spans, %d rows; want one open span, 0 rows", len(spans), len(got))
			}

			// Page 5: the keys 61…70 are the deleted rule's, two closed spans hold only them.
			spans, got = feedWalk(t, d, org, nil, 5)
			checkWalk(t, spans, got, all)
			onlyDeleted := 0
			for _, s := range spans {
				if s.to != nil && s.to.Rule == del && (s.from.Rule == del) {
					onlyDeleted++
				}
			}
			if onlyDeleted == 0 {
				t.Errorf("page 5: no closed span on the deleted rule's keys only; spans %v", spans)
			}

			spans, got = feedWalk(t, d, org, []uuid.UUID{a}, 10)
			checkWalk(t, spans, got, liveKeys(t, d, org, []uuid.UUID{a}))
			if len(spans) != 4 || len(got) != 30 {
				t.Errorf("rule a, page 10: %d spans, %d rows; want 3 bounds (4 spans), 30 rows", len(spans), len(got))
			}
		})
	}
}

// planRecorder is a dbgen connection that records the statement and arguments it is given and
// runs nothing.
type planRecorder struct {
	sql  string
	args []any
}

var errRecorded = errors.New("recorded")

func (r *planRecorder) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	r.sql, r.args = sql, args
	return pgconn.CommandTag{}, errRecorded
}

func (r *planRecorder) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	r.sql, r.args = sql, args
	return nil, errRecorded
}

func (r *planRecorder) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	r.sql, r.args = sql, args
	return recordedRow{}
}

func (r *planRecorder) SendBatch(context.Context, *pgx.Batch) pgx.BatchResults { return nil }

type recordedRow struct{}

func (recordedRow) Scan(...any) error { return errRecorded }

// planNode is a node of EXPLAIN (FORMAT JSON).
type planNode struct {
	Type      string     `json:"Node Type"`
	Index     string     `json:"Index Name"`
	Relation  string     `json:"Relation Name"`
	IndexCond string     `json:"Index Cond"`
	Plans     []planNode `json:"Plans"`
}

func (n planNode) walk(fn func(planNode)) {
	fn(n)
	for _, c := range n.Plans {
		c.walk(fn)
	}
}

// TestFeedRangePlans (#670 §3.4): as pulsus_app in an organisation-bound transaction, the bound,
// the closed span and the open span each read alert_instances_active by an index scan with the
// row comparisons as index conditions, and never sort the instances.
func TestFeedRangePlans(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := bootstrapOrg(t, db)
			a, b := insertRule(t, db, org, "plan-a"), insertRule(t, db, org, "plan-b")
			insertInstances(t, db, a, 1, 5000, "firing")
			insertInstances(t, db, b, 1, 5000, "firing")
			storetest.Exec(t, db.SuperURL, "ANALYZE alert_instances")
			storetest.Exec(t, db.SuperURL, "ANALYZE alert_rules")
			d := openApp(t, db)
			// A page of 500 of 10 000 rows: the share of the table a 5 000-row page reads of 100 000.
			lo, hi := lh8(1000), lh8(1500)
			first := a
			if bytes.Compare(b[:], a[:]) < 0 {
				first = b
			}
			to := FeedKey{Rule: first, LabelsHash: hi}
			statements := map[string]func(tx *OrgTx) error{
				"FeedRangeBound": func(tx *OrgTx) error {
					_, _, err := tx.FeedRangeBound(itestCtx(t), nil, first, lo[:], 499)
					return err
				},
				"FeedLiveRange closed": func(tx *OrgTx) error {
					_, err := tx.FeedLiveRange(itestCtx(t), nil, first, lo[:], &to, 500)
					return err
				},
				"FeedLiveRange open": func(tx *OrgTx) error {
					_, err := tx.FeedLiveRange(itestCtx(t), nil, first, lo[:], nil, 500)
					return err
				},
				"FeedLiveInstances": func(tx *OrgTx) error {
					_, err := tx.FeedLiveInstances(itestCtx(t), nil, first, lo[:], 500)
					return err
				},
			}
			for name, run := range statements {
				rec := &planRecorder{}
				_ = run(&OrgTx{q: dbgen.New(rec), org: org})
				if rec.sql == "" {
					t.Errorf("%s: no statement", name)
					continue
				}
				var plan string
				err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
					return tx.tx.QueryRow(ctx, "EXPLAIN (FORMAT JSON) "+rec.sql, rec.args...).Scan(&plan)
				})
				if err != nil {
					t.Fatalf("%s: explain: %v", name, err)
				}
				var doc []struct {
					Plan planNode `json:"Plan"`
				}
				if err := json.Unmarshal([]byte(plan), &doc); err != nil || len(doc) != 1 {
					t.Fatalf("%s: plan %s: %v", name, plan, err)
				}
				scan, sorts := false, 0
				doc[0].Plan.walk(func(n planNode) {
					if (n.Type == "Index Scan" || n.Type == "Index Only Scan") && n.Index == "alert_instances_active" &&
						strings.Contains(n.IndexCond, "ROW(") && (name != "FeedLiveRange closed" || strings.Contains(n.IndexCond, "<=")) {
						scan = true
					}
					// A sort of the instances (the order must come from the index); the rule
					// table's few rows may be sorted for a merge join.
					if n.Type == "Sort" || n.Type == "Incremental Sort" {
						n.walk(func(m planNode) {
							if m.Relation == "alert_instances" {
								sorts++
							}
						})
					}
				})
				if !scan || sorts > 0 {
					t.Errorf("%s: index scan on alert_instances_active with the row comparison %v, %d sorts; plan %s", name, scan, sorts, plan)
				}
			}
		})
	}
}

func lh8(n uint64) [8]byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], n)
	return b
}
