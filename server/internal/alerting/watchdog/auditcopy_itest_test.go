//go:build itest

package watchdog

import (
	"cmp"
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
			e.exec(t, "INSERT INTO audit_export_cursors (org_id, sink, last_at, from_at) SELECT bootstrap_org_id, 'pulsusdb', '-infinity', '-infinity' FROM install_state")
			at := time.Now().Add(-50 * time.Minute).Truncate(time.Second)
			e.exec(t, "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT bootstrap_org_id, 13, $1, gen_random_uuid(), 'local', 'test', sha256('x') FROM install_state", at)
			e.exec(t, "UPDATE audit_export_cursors SET failing_since = $1, last_error = 'the source answers 403'", at.Add(time.Minute))
			round(0)
			since := at.Add(-20 * time.Minute)
			e.exec(t, "UPDATE audit_events SET at = $1 WHERE action = 'test'", since)
			w.o.AuditCopy = false
			round(0)
			w.o.AuditCopy = true
			w.o.AuditCopyStands = time.Nanosecond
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

// itest:watchdog-audit-copy-moves (ENT-019): old entries that wait aren't enough. A server that starts says nothing at its first looks, nor while the mark moves from look to look, however old what is left
// is; once the mark stands for long enough it does, another server that has just started, or comes back to its turn after long, leaves that as it is, and it is over as soon as the mark moves.
func TestWatchdogAuditCopyMoves(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			start := func(stands time.Duration) *Watchdog {
				w := e.watchdog(t)
				w.o.AuditCopy, w.o.AuditCopyStands = true, cmp.Or(stands, AuditCopyStands)
				return w
			}
			look := func(w *Watchdog, what string, want int64) {
				t.Helper()
				e.pass(t, w)
				if n := e.n(t, "SELECT count(*) FROM pipeline_alerts WHERE kind = 'audit_copy_behind' AND state = 'firing'"); n != want {
					t.Errorf("%s: %d warnings, want %d", what, n, want)
				}
			}
			old := time.Now().Add(-3 * time.Hour).Truncate(time.Second)
			e.exec(t, "INSERT INTO audit_export_cursors (org_id, sink, last_at, from_at, failing_since, last_error) SELECT bootstrap_org_id, 'pulsusdb', $1, $1, $1, 'the source answers 503' FROM install_state", old)
			e.exec(t, "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT bootstrap_org_id, 13, $1::timestamptz + i * interval '1 second', gen_random_uuid(), 'local', 'test', sha256('x') FROM install_state, generate_series(1, 9) i", old)
			move := func() { e.exec(t, "UPDATE audit_export_cursors SET last_at = last_at + interval '1 second'") }
			usual := start(0)
			look(usual, "the start", 0)
			look(usual, "again", 0)
			quick := start(time.Nanosecond)
			for range 3 {
				look(quick, "on its way", 0)
				move()
			}
			look(quick, "on its way", 0)
			back := start(0) // it has its turn while the mark is where it was, and then not for long
			look(back, "another server's turn", 0)
			move()
			look(quick, "on its way", 0)
			look(quick, "it stands", 1)
			look(start(0), "another server starts", 1)
			back.seen.at = back.seen.at.Add(-time.Hour)
			look(back, "the other server comes back", 1)
			look(back, "and looks again", 1)
			move()
			look(quick, "it moves", 0)
			e.exec(t, "UPDATE audit_export_cursors SET last_at = now()")
			look(quick, "all sent", 0)
			e.exec(t, "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) SELECT bootstrap_org_id, 13, now(), gen_random_uuid(), 'local', 'test', sha256('x') FROM install_state")
			look(quick, "a new entry", 0)
		})
	}
}
