//go:build itest

package watchdog

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:watchdog-audit-copy (ENT-019, T19-011): a copy that has waited for more than an hour is told to the fallback contact point and is in the status, without an address or a text of the source, and so
// is its end. Nothing is said without the option, before the copy's first look, or of a copy that waits for less.
func TestWatchdogAuditCopy(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			rc := newRecv(t)
			e.fallback(t, "b", rc)
			e.startWorker(t)
			w := e.watchdog(t)
			round := func(alerts int64) {
				t.Helper()
				e.pass(t, w)
				e.settledMeta(t)
				e.pass(t, w) // settles the delivery
				if n := e.n(t, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'audit_copy_behind' AND state = 'firing'"); n != alerts {
					t.Fatalf("%d warnings, want %d", n, alerts)
				}
				e.exec(t, "UPDATE pipeline_lanes SET last_sent_at = last_sent_at - interval '6 minutes'")
			}
			w.o.AuditCopy = true
			round(0)
			e.exec(t, "INSERT INTO audit_export_cursors (org_id, sink, last_at) SELECT bootstrap_org_id, 'pulsusdb', '-infinity' FROM install_state")
			at := time.Now().Add(-50 * time.Minute).Truncate(time.Second)
			e.exec(t, "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT bootstrap_org_id, 13, $1, gen_random_uuid(), 'local', 'test', sha256('x') FROM install_state", at)
			e.exec(t, "UPDATE audit_export_cursors SET failing_since = $1, last_error = 'the source answers 403'", at.Add(time.Minute))
			round(0)
			since := at.Add(-20 * time.Minute)
			e.exec(t, "UPDATE audit_events SET at = $1 WHERE action = 'test'", since)
			w.o.AuditCopy = false
			round(0)
			w.o.AuditCopy = true
			round(1)
			st, err := e.db.AlertingStatus(itestCtx(t), e.org)
			if err != nil {
				t.Fatal(err)
			}
			if as := st.Pipeline.Alerts; len(as) != 1 || as[0].Kind != core.PipelineAuditCopyBehind || as[0].Delivered["hook"] != StateFiring {
				t.Errorf("the status has %+v", as)
			}
			e.exec(t, "UPDATE audit_export_cursors SET last_at = now(), failing_since = NULL, last_error = NULL")
			round(0)
			got := rc.ok()
			if len(got) != 2 || got[0].status != http.StatusOK || got[0].body.Status != StateFiring || got[1].body.Status != StateResolved {
				t.Fatalf("%d notifications: %+v", len(got), got)
			}
			a := got[0].body.Alerts[0]
			said, _ := json.Marshal(a.Annotations)
			if want := `{"reason":"denied","since":"` + since.UTC().Format(time.RFC3339) + `","summary":"the copy of the audit log isn't sent"}`; a.Labels["pulsus_meta"] != "audit_copy_behind" || string(said) != want {
				t.Errorf("it says %v %s, want %s", a.Labels, said, want)
			}
		})
	}
}
