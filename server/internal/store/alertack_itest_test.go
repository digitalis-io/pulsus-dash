//go:build itest

package store

import (
	"context"
	"encoding/binary"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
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
		keys, _, err = tx.WriteEvalBatch(ctx, b)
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
