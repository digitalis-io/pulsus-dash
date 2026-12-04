//go:build itest

package history_test

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// secondOrg writes another organisation with one rule (uid uid) and one firing instance, through
// the superuser (its rows are another tenant's).
func (e *henv) secondOrg(t *testing.T, uid string) {
	t.Helper()
	org, folder, rule := uuid.New(), uuid.New(), uuid.New()
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{"INSERT INTO orgs (id, slug, name) VALUES ($1, 'second', 'Second')", []any{org}},
		{"INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, $2, 'root', 'root', '/')", []any{org, folder}},
		{`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
			VALUES ($1, $2, $3, $4, gen_random_uuid(), 'other', 'threshold', 1, 1, 0)`, []any{org, rule, uid, folder}},
		{`INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
			VALUES ($1, $2, 1, '{"severity":"SEV1"}', 1, sha256('x'::bytea), 'local', 'api')`, []any{org, rule}},
		{`INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing, eval_state, history_since)
			VALUES ($1, $2, '\x0000000000000001', '{"job":"other-org"}', '{}', 'firing', now(), 1, '{}', now())`, []any{org, rule}},
	} {
		storetest.Exec(t, e.tdb.SuperURL, q.sql, q.args...)
	}
}

// TestInstancesList (T16-023, T11-003): R1 live, R2 paused (its instances as the last tick left
// them), R3 deleted; 30 instances over the seven states. The default omits normal and R3; the rule,
// state and label filters are exact; pages cover every instance once, short pages under a sparse
// label filter included; a restricted scope is refused; another organisation's rule is invisible.
func TestInstancesList(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			r1, u1 := e.createRule(t, spec("live"))
			r2, u2 := e.createRule(t, spec("paused"))
			r3, u3 := e.createRule(t, spec("deleted"))
			type inst struct{ uid, job, state, env string }
			var all []inst
			n := 0
			for _, r := range []struct {
				id    uuid.UUID
				uid   string
				count int
			}{{r1, u1, 12}, {r2, u2, 10}, {r3, u3, 8}} {
				for range r.count {
					n++
					st := core.InstanceStates[n%len(core.InstanceStates)]
					env := []string{"prod", "dev"}[n%2]
					job := fmt.Sprintf("j%02d", n)
					e.insertInstance(t, instanceRow{rule: r.id, hash: lh(uint64(1000 + n)), labels: map[string]string{"job": job, "env": env}, state: st})
					all = append(all, inst{r.uid, job, st, env})
				}
			}
			e.setPaused(t, u2, core.PauseOn)
			e.deleteRule(t, u3)
			e.secondOrg(t, "other-rule")
			key := func(it map[string]any) string {
				l, _ := it["labels"].(map[string]any)
				return fmt.Sprint(it["rule"], "/", l["job"])
			}
			want := func(keep func(inst) bool) []string {
				var out []string
				for _, i := range all {
					if i.uid != u3 && keep(i) {
						out = append(out, i.uid+"/"+i.job)
					}
				}
				sort.Strings(out)
				return out
			}
			check := func(name, path string, keep func(inst) bool) {
				t.Helper()
				var got []string
				for _, it := range pages(t, e.h, path) {
					got = append(got, key(it))
				}
				sort.Strings(got)
				if w := want(keep); strings.Join(got, ",") != strings.Join(w, ",") {
					t.Errorf("%s:\n got %v\nwant %v", name, got, w)
				}
			}
			notNormal := func(i inst) bool { return i.state != core.StateNormal }
			check("default", instancesRoute+"?limit=5", notNormal)
			check("rule", instancesRoute+"?rule="+u2+"&limit=3", func(i inst) bool { return i.uid == u2 && notNormal(i) })
			check("state", instancesRoute+"?state=firing,normal&limit=4", func(i inst) bool { return i.state == "firing" || i.state == "normal" })
			check("label =", instancesRoute+"?labels=env%3Dprod&limit=2", func(i inst) bool { return i.env == "prod" && notNormal(i) })
			check("label !=", instancesRoute+"?labels=env!%3Dprod&limit=2", func(i inst) bool { return i.env != "prod" && notNormal(i) })
			check("all states", instancesRoute+"?state="+strings.Join(core.InstanceStates, ",")+"&limit=7", func(inst) bool { return true })
			// A sparse filter at limit 1 scans at most 10 rows a page: short pages carry a cursor. The
			// target is the last live row in key order (the greatest rule id, its greatest hash).
			lastUID := u1
			if bytes.Compare(r2[:], r1[:]) > 0 {
				lastUID = u2
			}
			target := ""
			for _, i := range all {
				if i.uid == lastUID {
					target = i.job
				}
			}
			sparse := instancesRoute + "?labels=job%3D" + target + "&state=" + strings.Join(core.InstanceStates, ",") + "&limit=1"
			first := get(t, e.h, sparse)
			if first.status != http.StatusOK || len(first.items()) != 0 || first.next() == "" {
				t.Errorf("a sparse filter's first page: %d %s, want a short page with a cursor", first.status, first.raw)
			}
			check("sparse", sparse, func(i inst) bool { return i.job == target })
			for _, it := range pages(t, e.h, instancesRoute+"?rule="+u2) {
				if it["state"] == "" || it["rule"] != u2 {
					t.Errorf("paused rule's instance %v", it)
				}
			}
			if n := len(get(t, e.h, instancesRoute+"?rule=other-rule&state="+strings.Join(core.InstanceStates, ",")).items()); n != 0 {
				t.Errorf("another organisation's rule shows %d instances, want 0", n)
			}
			if r := get(t, e.h, rulesRoute+"/other-rule/instances/"+strings.Repeat("0", 32)); r.status != http.StatusNotFound {
				t.Errorf("another organisation's rule: %d, want 404", r.status)
			}
			rc := e.rc()
			rc.Scope = core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
			if _, err := e.svc.Instances(itestCtx(t), rc, core.InstanceQuery{Limit: 10}); !errors.Is(err, core.ErrScopeDenied) {
				t.Errorf("a restricted scope: %v, want ErrScopeDenied", err)
			}
		})
	}
}

// TestNonFiniteValue (#576 review r5 #3): the evaluator stores a non-finite sample as NULL, and
// the instance's value is then omitted; a finite one is its shortest decimal text.
func TestNonFiniteValue(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			// Above 0.5: NaN is not above it, +Inf fires, 0.125 resolves. Each step changes the
			// instance, so each is written with its value.
			s := spec("values")
			half := 0.5
			s.Condition.Value = &half
			id, uid := e.createRule(t, s)
			var v atomic.Value
			v.Store(math.NaN())
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				return answer(v.Load().(float64), "a"), nil
			}}
			e.startEval(t, src)
			path := instancesRoute + "?rule=" + uid + "&state=" + strings.Join(core.InstanceStates, ",")
			for k, x := range []float64{math.NaN(), math.Inf(1), 0.125} {
				v.Store(x)
				e.stepTo(t, k, id)
				items := get(t, e.h, path).items()
				if len(items) != 1 {
					t.Fatalf("step %d: %d instances", k, len(items))
				}
				got, has := items[0]["value"]
				switch {
				case k < 2 && has:
					t.Errorf("value %v for %v, want it omitted", got, x)
				case k == 2 && got != "0.125":
					t.Errorf("value %v, want \"0.125\"", got)
				}
			}
		})
	}
}
