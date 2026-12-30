//go:build itest

package dispatch

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The inhibition itests (#635 §4.1, §4.2): sources versioned in inhibit_sources, read as of each
// deadline W with the rule heads in effect at W.

// inhR1 is R1 of §5.1: a critical source inhibits a warning target of the same cluster.
const inhR1 = `{"name":"R1","sourceMatchers":[{"name":"severity","op":"=","value":"critical"}],` +
	`"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]}`

// inhTree is a tree routing severity="warning" to cp-a (groupBy [severity], the route's settings
// extra), the rest to the default, with the inhibition rules.
func inhTree(extra string, rules ...string) string {
	if extra != "" {
		extra = "," + extra
	}
	return `{"groupBy":["severity"],"groupWait":"1s","groupInterval":"1m","repeatInterval":"1h","routes":[` +
		`{"name":"warn","matchers":[{"name":"severity","op":"=","value":"warning"}],"receiver":"cp-a"` + extra + `}],` +
		`"inhibitRules":[` + strings.Join(rules, ",") + `]}`
}

// inhibitedRows counts the organisation's inhibited decision rows.
func (e *henv) inhibitedRows(t *testing.T, org core.OrgID) int {
	t.Helper()
	return e.n(t, "SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND status = 'inhibited' AND attempt = 0", org)
}

// sourceRows counts rule's series lh's inhibit_sources versions.
func (e *henv) sourceRows(t *testing.T, org core.OrgID, rule uuid.UUID, lh byte) int {
	t.Helper()
	return e.n(t, "SELECT count(*) FROM inhibit_sources WHERE org_id = $1 AND alert_key = $2", org, append(rule[:], lhBytes(lh)...))
}

// deferAt makes the next pass's deadlines defer: an event of rule u (another series each time)
// committed after that pass's ingest, so the routed cutoff covers it. The pass first folds another
// event of u, so that its ingest commits (the hook's point).
func (e *henv) deferAt(t *testing.T, d *Dispatcher, org core.OrgID, u uuid.UUID, lh byte, at time.Time) {
	t.Helper()
	e.emitL(t, org, u, lh+100, "firing", at, map[string]string{"severity": "info"})
	once := false
	d.withHook(func(_ context.Context, p hookPoint, _ string) error {
		if p == hookIngestCommitted && !once {
			once = true
			e.emitL(t, org, u, lh, "firing", at, map[string]string{"severity": "info"})
		}
		return nil
	})
}

// failGroup makes every flush of the group with key gk fail in d.
func failGroup(d *Dispatcher, gk string) {
	d.withHook(func(_ context.Context, p hookPoint, reason string) error {
		if p == hookFlushBeforeSnapshot && reason == gk {
			return errCrash
		}
		return nil
	})
}

const (
	warnKey = `r1|cp-a|{severity="warning"}`
	critKey = `r1|@default|{severity="critical"}`
)

// TestInhibitionSuppresses (issue AC 2): a firing critical source in cluster a inhibits the
// warning target of cluster a at cp-a, not that of cluster b: b is paged, a is not, one inhibited
// decision row over three deadlines; once the source resolves, a is sent as new_alerts.
func TestInhibitionSuppresses(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, inhTree("", inhR1))
			e.emitL(t, e.org, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
			e.emitL(t, e.org, tg, 2, "firing", t0, map[string]string{"severity": "warning", "cluster": "b"})
			e.passTimes(t, d, w, t0, 0, time.Second, time.Minute+time.Second, 2*time.Minute+time.Second)
			js := to(e.sent(t, e.org), "cp-a")
			if got := summary(js); got != "first@cp-a["+fp(tg, 2)+"|]" {
				t.Fatalf("cp-a got %s, want first with b only", got)
			}
			if n := e.inhibitedRows(t, e.org); n != 1 {
				t.Errorf("%d inhibited decision rows over three deadlines, want 1", n)
			}
			e.emitL(t, e.org, s, 1, "resolved", t0.Add(2*time.Minute+2*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			e.passTimes(t, d, w, t0, 2*time.Minute+3*time.Second, 3*time.Minute+time.Second)
			js = to(e.sent(t, e.org), "cp-a")
			if len(js) != 2 || js[1].N.Reason != "new_alerts" || strings.Join(js[1].N.Firing, ",") != strings.Join(sortedFP(fp(tg, 1), fp(tg, 2)), ",") {
				t.Errorf("after the source resolved cp-a got %s, want new_alerts with a and b", summary(js))
			}
		})
	}
}

// TestInhibitSourceCleanedBeforeDeferred (plan review r1 #1): the source ended at t5 and its
// group cleaned its episodes while the target's deadline W = t3 was deferred; the takeover
// decides W from the source's version: inhibited. The retention keeps the version until the
// floor F passes t5.
func TestInhibitSourceCleanedBeforeDeferred(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			s, tg, u := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T"), e.ruleT(t, e.org, "u", "U")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, inhTree(`"groupWait":"3s"`, inhR1))
			crit := map[string]string{"severity": "critical", "cluster": "a"}
			e.emitL(t, e.org, s, 1, "firing", t0, crit)
			e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
			e.emitL(t, e.org, s, 1, "resolved", t0.Add(5*time.Second), crit)
			e.passTimes(t, d, w, t0, 0, time.Second)
			e.deferAt(t, d, e.org, u, 1, t0.Add(3*time.Second))
			e.passAt(t, d, w, t0.Add(3*time.Second))
			if s := e.q(`SELECT coalesce(to_char(cutoff_deadline AT TIME ZONE 'UTC', 'HH24:MI:SS.MS'), '-') FROM notify_groups WHERE org_id = $1 AND group_key = $2`,
				e.org, warnKey); s == "-" {
				t.Fatal("the target's deadline W was not deferred")
			}
			failGroup(d, warnKey)
			e.passAt(t, d, w, t0.Add(61*time.Second)) // the source's group resolves and is cleaned
			if n := e.n(t, "SELECT count(*) FROM notify_alerts WHERE org_id = $1 AND rule_id = $2", e.org, s); n != 0 {
				t.Fatalf("the source's episodes were not cleaned (%d)", n)
			}
			if n := e.sourceRows(t, e.org, s, 1); n != 1 {
				t.Fatalf("%d source versions after the cleanup, want 1", n)
			}
			if _, err := d.Prune(itestCtx(t), t0.Add(62*time.Second)); err != nil {
				t.Fatal(err)
			}
			if n := e.sourceRows(t, e.org, s, 1); n != 1 {
				t.Fatalf("the retention removed the source version while W = t3 is undecided (%d left)", n)
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(62*time.Second))
			if js := to(e.sent(t, e.org), "cp-a"); len(js) != 0 {
				t.Fatalf("the target was paged at W (%s), want inhibited by the ended source", summary(js))
			}
			// The target resolves and its group goes: the floor passes t5 and the version is pruned.
			e.emitL(t, e.org, tg, 1, "resolved", t0.Add(63*time.Second), map[string]string{"severity": "warning", "cluster": "a"})
			e.passTimes(t, d2, w2, t0, 64*time.Second, 2*time.Minute+4*time.Second)
			if _, err := d2.Prune(itestCtx(t), t0.Add(3*time.Minute)); err != nil {
				t.Fatal(err)
			}
			if n := e.sourceRows(t, e.org, s, 1); n != 0 {
				t.Errorf("%d source versions once the floor passed t5, want 0", n)
			}
		})
	}
}

// TestInhibitSourceRelabel (plan reviews r2 #7, r3 #1): the source moves from cluster a to b at t4
// after the target's deadline W = t3 was deferred: the takeover decides t3 as inhibited (the
// version in effect at t3), the deadline t6 as not; a retention run and a later switch keep the
// history and add no backfill; an overlapping version is refused.
func TestInhibitSourceRelabel(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			s, tg, u := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T"), e.ruleT(t, e.org, "u", "U")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			tree := inhTree(`"groupWait":"3s","groupInterval":"3s"`, inhR1)
			e.route(t, d, w, e.org, tree)
			e.emitL(t, e.org, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
			e.passTimes(t, d, w, t0, 0, time.Second)
			e.deferAt(t, d, e.org, u, 1, t0.Add(3*time.Second))
			e.passAt(t, d, w, t0.Add(3*time.Second))
			e.emitL(t, e.org, s, 1, "firing", t0.Add(4*time.Second), map[string]string{"severity": "critical", "cluster": "b"})
			failGroup(d, warnKey)
			e.passAt(t, d, w, t0.Add(4*time.Second)) // folds the relabel; the target's flush fails
			if n := e.sourceRows(t, e.org, s, 1); n != 2 {
				t.Fatalf("%d source versions after the relabel, want 2", n)
			}
			if _, err := d.Prune(itestCtx(t), t0.Add(5*time.Second)); err != nil {
				t.Fatal(err)
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(5*time.Second)) // W = t3
			if js := to(e.sent(t, e.org), "cp-a"); len(js) != 0 {
				t.Fatalf("t3 paged %s, want inhibited (the source was in cluster a at t3)", summary(js))
			}
			before := e.n(t, "SELECT count(*) FROM inhibit_sources WHERE org_id = $1", e.org)
			e.put(t, e.org, strings.Replace(tree, `"name":"warn"`, `"name":"warn2"`, 1))
			e.passAt(t, d2, w2, t0.Add(5500*time.Millisecond)) // the switch
			if e.routedVersion(e.org) != 2 {
				t.Fatalf("not switched (routed %d)", e.routedVersion(e.org))
			}
			if after := e.n(t, "SELECT count(*) FROM inhibit_sources WHERE org_id = $1", e.org); after != before {
				t.Errorf("the switch changed the sources (%d → %d): no backfill once ready", before, after)
			}
			e.passAt(t, d2, w2, t0.Add(6*time.Second)) // t6
			if js := to(e.sent(t, e.org), "cp-a"); len(js) != 1 || js[0].N.Reason != "first" {
				t.Errorf("t6 sent %s, want first (the source is in cluster b)", summary(js))
			}
			// A version overlapping the open one is refused, and rolls back.
			err := e.db.FencedTx(itestCtx(t), e.org, w2.fence, func(ctx context.Context, tx *store.OrgTx) error {
				if err := tx.MarkDispatcher(ctx); err != nil {
					return err
				}
				var k [24]byte
				copy(k[:16], s[:])
				copy(k[16:], lhBytes(1))
				return tx.WriteInhibitSources(ctx, store.SourceWrites{Open: []store.SourceVersion{{Key: k, Start: t0.Add(7 * time.Second),
					From: t0.Add(7 * time.Second), Rule: s, State: "firing", Labels: []byte(`{}`)}}})
			})
			if !errors.Is(err, store.ErrSourceOverlap) {
				t.Errorf("an overlapping version: %v, want ErrSourceOverlap", err)
			}
		})
	}
}

// TestInhibitLegacyGroupCutoff (plan review r3 #2): a legacy group of the target's rule, retained
// at the switch, is due at W while the source's open and end events are unconsumed: with an
// inhibition rule it takes the organisation-wide cutoff, waits for the fold, and decides as of W.
func TestInhibitLegacyGroupCutoff(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
			d, _ := e.dispatcher(t, Timing{GroupWait: 5 * time.Second, GroupInterval: time.Minute, RepeatInterval: time.Hour})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
			e.passAt(t, d, w, t0) // the legacy group of T, due at t0 + 5 s
			e.route(t, d, w, e.org, `{"groupBy":["pulsus_rule_uid"],"routes":[],"inhibitRules":[`+inhR1+`]}`)
			u := e.ruleT(t, e.org, "u", "U")
			e.emitL(t, e.org, u, 1, "firing", t0.Add(4*time.Second), map[string]string{"severity": "info"}) // the pass's ingest commits
			once := false
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookIngestCommitted && !once {
					once = true
					e.emitL(t, e.org, s, 1, "firing", t0.Add(time.Second), map[string]string{"severity": "critical", "cluster": "a"})
					e.emitL(t, e.org, s, 1, "resolved", t0.Add(8*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(5*time.Second))
			if got := e.sent(t, e.org); len(got) != 0 {
				t.Fatalf("the legacy group decided before the source's events were folded: %s", summary(got))
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(6*time.Second))
			if got := e.sent(t, e.org); len(got) != 0 {
				t.Errorf("W sent %s, want inhibited (the source ran at W)", summary(got))
			}
			if n := e.n(t, "SELECT count(*) FROM notify_groups WHERE org_id = $1 AND group_key = $2", e.org, GroupKey(tg)); n != 1 {
				t.Errorf("the legacy group is gone (%d)", n)
			}
		})
	}
}

// TestInhibitSourceRuleDeleted (plan review r4 R3-3): a source of a rule deleted before W, or
// deleted at t1 and restored at t4 after W = t3, is not a source at W: the target is paged.
func TestInhibitSourceRuleDeleted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, restored := range []bool{false, true} {
			t.Run(c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-d", true)
				e.cp(t, e.org, "cp-a", false)
				s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				// The source's group waits longer than the target's: the target is decided first.
				e.route(t, d, w, e.org, strings.Replace(inhTree(`"groupWait":"3s"`, inhR1), `"groupWait":"1s"`, `"groupWait":"30s"`, 1))
				e.emitL(t, e.org, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
				e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
				e.passAt(t, d, w, t0)
				if restored {
					storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO alert_rule_deletions (org_id, rule_id, deleted_at, restored_at) VALUES ($1, $2, $3, $4)",
						uuid.UUID(e.org), s, t0.Add(time.Second), t0.Add(4*time.Second))
				} else {
					storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", s, t0.Add(2*time.Second))
				}
				d2, _ := e.dispatcher(t, tt)
				w2 := e.leader(t)
				e.passAt(t, d2, w2, t0.Add(5*time.Second)) // W = t3, before the source's group
				if js := to(e.sent(t, e.org), "cp-a"); len(js) != 1 || js[0].N.Reason != "first" {
					t.Errorf("restored %v: the target got %s, want first (no source at W)", restored, summary(js))
				}
			})
		}
	}
}

// TestInhibitSourceSameTick (plan review r5 #2): a source opened in cluster a and restated nodata
// in cluster b at the same tick has one version, nodata in b, which W sees; an episode opened and
// ended at the same tick t2 has no version; replaying the events changes nothing.
func TestInhibitSourceSameTick(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			nodata := `{"name":"ND","sourceMatchers":[{"name":"severity","op":"=","value":"critical"},{"name":"pulsus_state","op":"=","value":"nodata"}],` +
				`"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":["cluster"]}`
			e.route(t, d, w, e.org, inhTree(`"groupWait":"3s"`, nodata))
			e.emitL(t, e.org, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, e.org, s, 1, "nodata", t0, map[string]string{"severity": "critical", "cluster": "b"})
			e.emitL(t, e.org, s, 2, "firing", t0.Add(2*time.Second), map[string]string{"severity": "critical", "cluster": "z"})
			e.emitL(t, e.org, s, 2, "resolved", t0.Add(2*time.Second), map[string]string{"severity": "critical", "cluster": "z"})
			e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "b"})
			e.passAt(t, d, w, t0)
			got := e.q(`SELECT string_agg(state || ':' || (labels->>'cluster') || ':' || (effective_to IS NULL)::text, ',') FROM inhibit_sources
				WHERE org_id = $1 AND alert_key = $2`, e.org, append(s[:], lhBytes(1)...))
			if got != "nodata:b:true" {
				t.Errorf("the same-tick source's versions %q, want one open nodata in b", got)
			}
			if n := e.sourceRows(t, e.org, s, 2); n != 0 {
				t.Errorf("the zero-length episode has %d versions, want none", n)
			}
			// A replay of the same events folds nothing new.
			before := e.q(`SELECT string_agg(encode(alert_key, 'hex') || state || labels::text || coalesce(effective_to::text, '-'), ',' ORDER BY alert_key, effective_from)
				FROM inhibit_sources WHERE org_id = $1`, e.org)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_events SET consumed_at = NULL WHERE org_id = $1 AND rule_id = $2", uuid.UUID(e.org), s)
			e.passAt(t, d, w, t0.Add(time.Second))
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", e.org); n != 0 {
				t.Fatalf("the replay was not consumed (%d pending): ingest stopped", n)
			}
			after := e.q(`SELECT string_agg(encode(alert_key, 'hex') || state || labels::text || coalesce(effective_to::text, '-'), ',' ORDER BY alert_key, effective_from)
				FROM inhibit_sources WHERE org_id = $1`, e.org)
			if after != before {
				t.Errorf("the replay changed the sources:\n%s\n%s", before, after)
			}
			e.passAt(t, d, w, t0.Add(3*time.Second))
			if js := to(e.sent(t, e.org), "cp-a"); len(js) != 0 {
				t.Errorf("the target in cluster b was paged (%s), want inhibited by the nodata source", summary(js))
			}
		})
	}
}

// renameRule writes the rule's next version with title (and severity) as a save does: one
// transaction inserting the version and moving the head; started is closed once the version
// insert holds the rule row's lock; the transaction commits when release is closed.
func (e *henv) renameRule(t *testing.T, rule uuid.UUID, version int, title string, started, release chan struct{}) error {
	spec := `{"title":"` + title + `","severity":""}`
	commit := storetest.InTx(t, e.tdb.SuperURL, `WITH v AS (INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
		SELECT org_id, id, $2, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui' FROM alert_rules WHERE id = $1 RETURNING rule_id)
		UPDATE alert_rules SET head_version = $2, title = $4 WHERE id = (SELECT rule_id FROM v)`, rule, version, spec, title)
	close(started)
	<-release
	commit()
	return nil
}

// TestInhibitRuleSaveRace (plan review r5 #3, r6 #2): the source's rule is renamed A → B (the
// source matcher is alertname="B") racing the target's decision at W: (a) the save holds the row
// first and is stamped before W, so W sees B: suppressed; (b) the decision holds the row first, so
// the save waits and is stamped after W: paged at W, suppressed at the next deadline.
func TestInhibitRuleSaveRace(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, saveFirst := range []bool{true, false} {
			t.Run(c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-d", true)
				e.cp(t, e.org, "cp-a", false)
				// (b) runs W in the past of the database clock, the next deadline in its future.
				t0 := e.clock.Now()
				if !saveFirst {
					t0 = t0.Add(-time.Hour)
					e.clock.Set(t0)
				}
				s, tg := e.ruleT(t, e.org, "s", "A"), e.ruleT(t, e.org, "t", "T")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				byB := `{"name":"B","sourceMatchers":[{"name":"alertname","op":"=","value":"B"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":[]}`
				e.route(t, d, w, e.org, inhTree(`"groupWait":"30s","groupInterval":"2h","repeatInterval":"2h"`, byB))
				e.emitL(t, e.org, s, 1, "firing", t0, map[string]string{"severity": "critical"})
				e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning"})
				e.passAt(t, d, w, t0)
				started, release := make(chan struct{}), make(chan struct{})
				saved := make(chan error, 1)
				var once sync.Once
				if saveFirst {
					go func() { saved <- e.renameRule(t, s, 2, "B", started, release) }()
					<-started
					go func() { time.Sleep(300 * time.Millisecond); close(release) }()
				} else {
					d.withHook(func(_ context.Context, p hookPoint, _ string) error {
						if p == hookInhibitLocked {
							once.Do(func() {
								go func() { saved <- e.renameRule(t, s, 2, "B", started, release) }()
								close(release)
								time.Sleep(300 * time.Millisecond) // the save now waits for this row lock
							})
						}
						return nil
					})
				}
				e.passAt(t, d, w, t0.Add(30*time.Second)) // W
				if err := <-saved; err != nil {
					t.Fatalf("the save: %v", err)
				}
				js := to(e.sent(t, e.org), "cp-a")
				if saveFirst {
					if len(js) != 0 {
						t.Errorf("(a) W sent %s, want suppressed (B in effect at W)", summary(js))
					}
					return
				}
				if len(js) != 1 || js[0].N.Reason != "first" {
					t.Fatalf("(b) W sent %s, want first (A in effect at W)", summary(js))
				}
				if n := e.n(t, "SELECT count(*) FROM alert_rule_versions WHERE rule_id = $1 AND version = 2 AND effective_at > $2", s, t0.Add(30*time.Second)); n != 1 {
					t.Fatalf("(b) the save was not stamped after W")
				}
				// The next deadline, after the stamp: suppressed (carried, no repeat).
				e.passAt(t, d, w, time.Now().Add(3*time.Hour))
				if js := to(e.sent(t, e.org), "cp-a"); len(js) != 1 {
					t.Errorf("(b) the next deadline sent %s, want nothing more (suppressed)", summary(js))
				}
				if n := e.n(t, `SELECT jsonb_array_length(carried) FROM nflog WHERE org_id = $1 AND group_key = $2 ORDER BY sent_at DESC, seq DESC LIMIT 1`,
					e.org, warnKey); n != 0 {
					t.Logf("latest row carried %d", n)
				}
			})
		}
	}
}

// TestInhibitSourceRuleEdits (plan review r4 #1): the source rule's title (or default severity)
// changes at t4 without an event, after the target's deadline W = t3 was deferred and before the
// source's open is folded (t5): W = t3 uses the head in effect at t3 (inhibited), t6 the new one
// (not).
func TestInhibitSourceRuleEdits(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, bySeverity := range []bool{false, true} {
			t.Run(c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-d", true)
				e.cp(t, e.org, "cp-a", false)
				var s uuid.UUID
				rule := `{"name":"A","sourceMatchers":[{"name":"alertname","op":"=","value":"A"}],"targetMatchers":[{"name":"severity","op":"=","value":"warning"}],"equal":[]}`
				if bySeverity {
					s = e.rule(t, e.org, "s", map[string]any{"title": "S", "severity": "critical"})
					rule = inhR1
				} else {
					s = e.ruleT(t, e.org, "s", "A")
				}
				tg, u := e.ruleT(t, e.org, "t", "T"), e.ruleT(t, e.org, "u", "U")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				e.route(t, d, w, e.org, inhTree(`"groupWait":"3s","groupInterval":"3s"`, rule))
				e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
				e.passAt(t, d, w, t0)
				e.emitL(t, e.org, u, 2, "firing", t0.Add(2*time.Second), map[string]string{"severity": "info"}) // the pass's ingest commits
				d.withHook(func(_ context.Context, p hookPoint, _ string) error {
					if p == hookIngestCommitted {
						d.hooks.at = nil
						e.emitL(t, e.org, s, 1, "firing", t0.Add(time.Second), map[string]string{"cluster": "a"})
						e.emitL(t, e.org, u, 1, "firing", t0.Add(time.Second), map[string]string{"severity": "info"})
					}
					return nil
				})
				e.passAt(t, d, w, t0.Add(3*time.Second)) // W = t3 deferred
				spec := `{"title":"B","severity":""}`
				if bySeverity {
					spec = `{"title":"S","severity":"warning"}`
				}
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, effective_at)
					VALUES ($1, $2, 2, $3::text::jsonb, 1, sha256(convert_to($3::text, 'UTF8')), 'local', 'ui', $4)`, uuid.UUID(e.org), s, spec, t0.Add(4*time.Second))
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET head_version = 2 WHERE id = $1", s)
				d2, _ := e.dispatcher(t, tt)
				w2 := e.leader(t)
				e.passAt(t, d2, w2, t0.Add(5*time.Second)) // folds the source's open, decides t3
				// The target, not the source: the source opened after its edit is placed by its new head
				// (with severity warning, in the target's group).
				target := fp(tg, 1)
				pagedTarget := func() string {
					for _, j := range to(e.sent(t, e.org), "cp-a") {
						for _, f := range j.N.Firing {
							if f == target {
								return j.N.Reason
							}
						}
					}
					return ""
				}
				if r := pagedTarget(); r != "" {
					t.Fatalf("severity %v: the target was paged at t3 (%s), want inhibited", bySeverity, r)
				}
				e.passAt(t, d2, w2, t0.Add(6*time.Second))
				if r := pagedTarget(); r == "" {
					t.Errorf("severity %v: the target was not paged at t6 (%s), want it sent", bySeverity, summary(to(e.sent(t, e.org), "cp-a")))
				}
			})
		}
	}
}

// TestCarriedResolve (plan review r1 #2): A and B are sent; A is then inhibited (carried); B
// resolves: some_resolved lists B resolved; A resolves later: all_resolved with A's fingerprint
// and its end.
func TestCarriedResolve(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			s, tg := e.ruleT(t, e.org, "s", "S"), e.ruleT(t, e.org, "t", "T")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, inhTree("", inhR1))
			a, b := map[string]string{"severity": "warning", "cluster": "a"}, map[string]string{"severity": "warning", "cluster": "b"}
			e.emitL(t, e.org, tg, 1, "firing", t0, a)
			e.emitL(t, e.org, tg, 2, "firing", t0, b)
			e.passTimes(t, d, w, t0, 0, time.Second)
			e.emitL(t, e.org, s, 1, "firing", t0.Add(10*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, e.org, tg, 2, "resolved", t0.Add(20*time.Second), b)
			e.passAt(t, d, w, t0.Add(61*time.Second))
			end := t0.Add(80 * time.Second)
			e.emitL(t, e.org, tg, 1, "resolved", end, a)
			e.passAt(t, d, w, t0.Add(121*time.Second))
			js := to(e.sent(t, e.org), "cp-a")
			want := "first@cp-a[" + strings.Join(sortedFP(fp(tg, 1), fp(tg, 2)), ",") + "|] some_resolved@cp-a[|" + fp(tg, 2) + "] all_resolved@cp-a[|" + fp(tg, 1) + "]"
			if got := summary(js); got != want {
				t.Fatalf("cp-a got %s\nwant %s", got, want)
			}
			if js[1].N.Status != "resolved" {
				t.Errorf("some_resolved status %s, want resolved (no firing member)", js[1].N.Status)
			}
			if got := js[2].N.EndsAt[fp(tg, 1)]; !got.Equal(end) {
				t.Errorf("A's endsAt %v, want %v", got, end)
			}
			if r := replay(js); len(r.open) != 0 || len(r.unmatched) != 0 {
				t.Errorf("the receiver is left with %v open, %v unmatched", r.open, r.unmatched)
			}
		})
	}
}

// TestClockBehindKeepsIngest: an alert fires, ends and is forgotten before its first deadline; then a leader whose clock is 30 s
// behind sees it fire at a time before that end. The event is folded and the alert told, and so are the others: the ended source
// version gives way.
func TestClockBehindKeepsIngest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
			e.route(t, d, w, e.org, `{"groupBy":["alertname"],"groupWait":"5s","groupInterval":"5s","routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", at(60), nil)
			e.passAt(t, d, w, at(60))
			e.emitL(t, e.org, a, 1, "resolved", at(62), nil)
			e.passTimes(t, d, w, t0, 62*time.Second, 66*time.Second)
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.emitL(t, e.org, a, 1, "firing", at(40), nil)
			e.emitL(t, e.org, b, 1, "firing", at(41), nil)
			e.passTimes(t, d2, w2, t0, 41*time.Second, 50*time.Second)
			if js := e.sent(t, e.org); len(js) != 2 || js[0].N.Reason != "first" || js[1].N.Reason != "first" {
				t.Errorf("sent %s, want a first of each alert", summary(js))
			}
		})
	}
}
