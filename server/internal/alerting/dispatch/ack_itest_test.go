//go:build itest

package dispatch

import (
	"crypto/rand"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestAckEventNotFolded (#640 §4.5, ADR-0076 §3): an ack's outbox event X, uncommitted while a
// leader event X+1 of another instance commits and the deadline is decided with cutoff X+1, is
// consumed at the next pass without being folded: the decision's jobs stay as they were, no nflog
// row or job is added, and the episodes are byte-equal.
func TestAckEventNotFolded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0)
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)

			// The ack of instance 1, as the API writes it, uncommitted.
			body, _ := json.Marshal(map[string]any{"v": 1, "rule": "r", "ruleId": r.String(), "version": 1, "placeholder": false,
				"labels": map[string]string{"series": "s1"}, "from": "firing", "to": "firing", "flags": []string{}, "data": "ok",
				"t": t0.Add(time.Second).UTC().Format("2006-01-02T15:04:05.000Z"), "value": 1, "severity": "SEV2",
				"actor": map[string]any{"kind": "local", "id": core.LocalPrincipalID.String()}, "ack": true})
			idem := make([]byte, 32)
			_, _ = rand.Read(idem)
			commitAck := storetest.InTx(t, e.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
				VALUES ($1, $2, $3, 'flag', $4, NULL, $5::jsonb, $6)`, uuid.UUID(e.org), r, lhBytes(1), idem, string(body), t0.Add(time.Second))
			x1 := e.emit(t, e.org, r, 2, "firing", t0.Add(2*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(2*time.Second))
			e.passAt(t, d, w, t0.Add(2*time.Second+ms2(1200)))
			e.rc.Wait(t, 2, 15*time.Second)
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE id = $1 AND consumed_at IS NOT NULL", x1); n != 1 {
				t.Fatalf("event X+1 not consumed by the decision")
			}
			episodes := func() string {
				return e.q("SELECT string_agg(row_to_json(a)::text, '|' ORDER BY a.alert_key, a.starts_at) FROM notify_alerts a")
			}
			beforeEps, beforeLog, beforeJobs := episodes(), fmtRows(e.nflog(t, e.org)), jobReasons(e.jobs(t, e.org))
			commitAck()
			e.passAt(t, d, w, t0.Add(2*time.Second+ms2(1300)))
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE kind = 'flag' AND consumed_at IS NULL"); n != 0 {
				t.Errorf("%d ack events unconsumed after the next pass, want 0", n)
			}
			if got := episodes(); got != beforeEps {
				t.Errorf("episodes changed by the ack event:\nbefore %s\nafter  %s", beforeEps, got)
			}
			if got := fmtRows(e.nflog(t, e.org)); got != beforeLog {
				t.Errorf("nflog changed:\nbefore %s\nafter  %s", beforeLog, got)
			}
			if got := jobReasons(e.jobs(t, e.org)); got != beforeJobs {
				t.Errorf("jobs changed: before %s, after %s", beforeJobs, got)
			}
		})
	}
}
