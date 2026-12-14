//go:build itest

package main

import (
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// putEvalHealth90 sets the organisation's eval_health class to 90 days through addr; anything but
// 200 changed fails the test.
func putEvalHealth90(t *testing.T, addr string) {
	t.Helper()
	code, _, b := doAt(t, addr, "PUT", "/api/dash/v1/retention/eval_health", []byte(`{"class":90}`))
	if code != http.StatusOK {
		t.Fatalf("PUT eval_health 90 = %d %s, want 200", code, b)
	}
}

// ruleEvals is the sum of the evals of a rule's rule_eval_stats rows of one class.
func ruleEvals(t *testing.T, superURL, uid string, class int64) int64 {
	t.Helper()
	return storetest.QueryInt(t, superURL, `SELECT coalesce(sum(s.evals), 0) FROM rule_eval_stats s JOIN alert_rules r ON r.id = s.rule_id
		WHERE r.uid = $1 AND s.rclass = $2`, uid, class)
}

// classTotals sums the organisation's rule_eval_stats of one class over the status window (the
// current and the previous UTC hour), read directly (superuser, no row-level security): the
// counts the alerting status must answer for that class.
func classTotals(t *testing.T, superURL, org string, class int64) evalCounts {
	t.Helper()
	r := storetest.QueryRows(t, superURL, `SELECT coalesce(sum(evals), 0)::text, coalesce(sum(errors), 0)::text, coalesce(sum(late), 0)::text,
		coalesce(sum(missed), 0)::text FROM rule_eval_stats WHERE org_id = $1 AND rclass = $2
		AND hour >= pg_catalog.date_trunc('hour', now(), 'UTC') - interval '1 hour'`, org, class)
	var c evalCounts
	for i, dst := range []*int64{&c.Evals, &c.Errors, &c.Late, &c.Missed} {
		v, err := strconv.ParseInt(r[0][i], 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		*dst = v
	}
	return c
}

func (c evalCounts) plus(d evalCounts) evalCounts {
	return evalCounts{c.Evals + d.Evals, c.Errors + d.Errors, c.Late + d.Late, c.Missed + d.Missed}
}

// expectEval polls until the alerting status of a and b both equal the class-30 plus class-90
// totals read before and after them (no tick between), with class 90 ticked and, when need30,
// class 30 too: a release that drops either class's rows cannot pass.
func expectEval(t *testing.T, superURL, org, a, b string, need30 bool) {
	t.Helper()
	var x, y, d30, d90 evalCounts
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		d30, d90 = classTotals(t, superURL, org, 30), classTotals(t, superURL, org, 90)
		x, y = statusEval(t, a), statusEval(t, b)
		if d30 != classTotals(t, superURL, org, 30) || d90 != classTotals(t, superURL, org, 90) {
			continue
		}
		if want := d30.plus(d90); x == want && y == want && d90.Evals > 0 && (!need30 || d30.Evals > 0) {
			return
		}
	}
	t.Errorf("status: this release %+v, the previous %+v; want both class 30 %+v plus class 90 %+v (class 90 ticked, class 30 ticked: %v)",
		x, y, d30, d90, need30)
}

// itest:eval-health-90 (TestEvalHealth90, #667 acceptance 1, T11-009): PUT eval_health 90
// answers 200 and the evaluation stats written from then on are stamped class 90, none class 30;
// the alerting status counts them.
func TestEvalHealth90(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			p := newPipelineEnv(t, c, "")
			n := p.serve(t, firing())
			putEvalHealth90(t, n.addr)
			if got := storetest.QueryInt(t, p.db.SuperURL, "SELECT rclass FROM retention_policies WHERE org_id = $1 AND domain = 'eval_health'", p.org); got != 90 {
				t.Fatalf("policy class %d, want 90", got)
			}
			uid, _ := createRule(t, n.addr, "Eval health 90")
			waitUntil(t, 90*time.Second, "a class-90 tick", func() bool { return ruleEvals(t, p.db.SuperURL, uid, 90) > 0 })
			if k := ruleEvals(t, p.db.SuperURL, uid, 30); k != 0 {
				t.Errorf("%d evals stamped class 30 after the change, want 0", k)
			}
			if st := statusEval(t, n.addr); st.Evals == 0 {
				t.Errorf("status evaluation %+v, want the class-90 ticks counted", st)
			}
			n.stop(t)
		})
	}
}

// itest:eval-health-90-old-binary (TestEvalHealth90OldBinary, #667 acceptance 2, T16-039): the
// previous release (#641 or later: its status query has no class filter) leads and ticks at class
// 30; this release joins and sets eval_health to 90. The previous release's next ticks are
// stamped class 90 and both releases answer the class-30 plus class-90 totals read from the table
// (evaluations, errors, late, missed); once this release leads and the previous release is
// restarted beside it, they still do.
func TestEvalHealth90OldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) < retentionMigration {
		t.Skip("the previous release predates the retention classes (migration 25): its status query counts class 30 only")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			extra := "kek:\n  provider: file\n  key_ref: file:" + kek + "\negress:\n  allow_http: true\n  exceptions: [{org: " + org + ", cidr: 127.0.0.0/8}]\n"
			cfg, env := dbConfig(t, db, seedYAML+extra)
			p := &pipelineEnv{db: db, org: org, cfg: cfg, env: env}

			// The previous release leads; its ticks (the binding answers nothing: errors) are class 30.
			old, _, stopOld := startOldLogged(t, bin, p.db, extra)
			uid, _ := createRule(t, old, "Eval health 90 roll")
			waitUntil(t, 90*time.Second, "a class-30 tick of the previous release", func() bool { return ruleEvals(t, p.db.SuperURL, uid, 30) > 0 })

			// This release joins and changes the class; the previous release still leads.
			n := p.serve(t, firing())
			putEvalHealth90(t, n.addr)
			waitUntil(t, 90*time.Second, "a class-90 tick of the previous release", func() bool { return ruleEvals(t, p.db.SuperURL, uid, 90) > 0 })
			expectEval(t, p.db.SuperURL, p.org, n.addr, old, true)

			// This release leads; the previous release is restarted beside it.
			stopOld()
			before := ruleEvals(t, p.db.SuperURL, uid, 90)
			waitUntil(t, 90*time.Second, "a class-90 tick of this release", func() bool { return ruleEvals(t, p.db.SuperURL, uid, 90) > before })
			old, _, _ = startOldLogged(t, bin, p.db, extra)
			expectEval(t, p.db.SuperURL, p.org, n.addr, old, false)
			n.stop(t)
		})
	}
}
