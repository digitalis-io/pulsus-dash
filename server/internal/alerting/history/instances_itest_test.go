//go:build itest

package history_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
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

// TestRestrictedScopeHTTP (T16-023, #576 review r1 #1): the gateway builds the request's scope once
// from the principal and carries it unchanged: with a restricted scope every state and history
// route and the rule list answer 403 scope_denied with hint.reason scope.restricted and no data.
func TestRestrictedScopeHTTP(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("scoped"))
			e.insertInstance(t, instanceRow{rule: id, hash: lh(1), labels: map[string]string{"job": "a"}, state: "firing"})
			full := get(t, e.h, instancesRoute)
			if full.status != http.StatusOK || len(full.items()) != 1 {
				t.Fatalf("full scope: %d %s", full.status, full.raw)
			}
			inst := full.items()[0]["instance"].(string)
			h := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now,
				Scope: func(core.Principal) core.DataScope {
					return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
				}})
			for _, p := range []string{instancesRoute, rulesRoute + "/" + uid + "/instances/" + inst, rulesRoute + "/" + uid + "/history",
				rulesRoute + "/" + uid + "/notifications", "/api/dash/v1/alerting/jobs/" + uuid.NewString() + "/attempts", rulesRoute} {
				r := get(t, h, p)
				eb, _ := r.body["error"].(map[string]any)
				if r.status != http.StatusForbidden || eb["code"] != "scope_denied" || r.reason() != "scope.restricted" ||
					r.body["items"] != nil || strings.Contains(string(r.raw), `"job"`) {
					t.Errorf("%s with a restricted scope: %d %s, want 403 scope.restricted and no data", p, r.status, r.raw)
				}
			}
		})
	}
}

// TestSparseFilterBounded (#576 review r1 #4): a rule whose head carries 16 annotations of 16 KiB
// and 3 000 instances, one of which matches a label filter: a page at limit 500 scans keys and
// labels only, in batches, and reads the annotations once, for the matching row; the request
// allocates far less than the 3 000 rows × 256 KiB an eager read would (64 MiB, times 8 under the
// race detector), and the short page
// carries a cursor at the last row scanned.
func TestSparseFilterBounded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, _ := e.createRule(t, spec("sparse"))
			big := map[string]string{}
			for i := range 16 {
				big[fmt.Sprintf("note%02d", i)] = strings.Repeat("disk filling up ", 1024) // 16 KiB
			}
			ann, _ := json.Marshal(big)
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_versions v SET spec = jsonb_set(v.spec, '{annotations}', $2::jsonb)
				FROM alert_rules r WHERE r.id = $1 AND v.rule_id = r.id AND v.version = r.head_version`, id, string(ann))
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				fencing, eval_state, history_since)
				SELECT org_id, id, int8send(k), jsonb_build_object('job', 'j' || k), '{}', 'firing', now(), 1, '{}', now()
				FROM alert_rules, generate_series(1, 3000) AS k WHERE id = $1`, id)
			// Warm the key and the policy, then measure one page.
			get(t, e.h, instancesRoute+"?limit=1")
			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			r := get(t, e.h, instancesRoute+"?labels=job%3Dj2500&limit=500")
			runtime.ReadMemStats(&after)
			if r.status != http.StatusOK || len(r.items()) != 1 {
				t.Fatalf("%d %d items", r.status, len(r.items()))
			}
			if a, _ := r.items()[0]["annotations"].(map[string]any); len(a) != 16 {
				t.Errorf("the matching row has %d annotations, want 16", len(a))
			}
			alloc := after.TotalAlloc - before.TotalAlloc
			t.Logf("a sparse page allocated %d MiB", alloc>>20)
			if limit := uint64(64<<20) * allocFactor; alloc > limit {
				t.Errorf("a sparse page allocated %d MiB, want under %d MiB (an eager read of the annotations alone is 750 MiB)", alloc>>20, limit>>20)
			}
			// 3 000 rows < the 5 000 scan cap: the scan reached the end, so no cursor.
			if r.next() != "" {
				t.Errorf("a scan that reached the end carries a cursor")
			}
			short := get(t, e.h, instancesRoute+"?labels=job%3Dj2500&limit=100")
			if len(short.items()) != 0 || short.next() == "" {
				t.Errorf("limit 100 scans 1 000 rows before j2500 (in labels_hash order): %d items, cursor %q", len(short.items()), short.next())
			}
			n := 0
			for _, it := range pages(t, e.h, instancesRoute+"?labels=job%3Dj2500&limit=100") {
				n++
				_ = it
			}
			if n != 1 {
				t.Errorf("the short pages cover %d matches, want 1", n)
			}
		})
	}
}

// TestDensePageBudget (#576 review r2 R2-2): 500 matching instances of a rule whose head carries
// 16 annotations of 16 KiB. A page of 500 holds as many items as fit in the 4 MiB byte budget and
// carries a cursor at the last one; each item is encoded once (the page allocates a bounded
// amount); the ETag is stable and answers 304; the pages together hold every instance once.
func TestDensePageBudget(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("dense"))
			big := map[string]string{}
			for i := range 16 {
				big[fmt.Sprintf("note%02d", i)] = strings.Repeat("disk filling up ", 1024)
			}
			ann, _ := json.Marshal(big)
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_versions v SET spec = jsonb_set(v.spec, '{annotations}', $2::jsonb)
				FROM alert_rules r WHERE r.id = $1 AND v.rule_id = r.id AND v.version = r.head_version`, id, string(ann))
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				fencing, eval_state, history_since)
				SELECT org_id, id, int8send(k), jsonb_build_object('job', 'j' || k), '{}', 'firing', now(), 1, '{}', now()
				FROM alert_rules, generate_series(1, 500) AS k WHERE id = $1`, id)
			path := instancesRoute + "?rule=" + uid + "&limit=500"
			get(t, e.h, instancesRoute+"?limit=1")
			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			first := get(t, e.h, path)
			runtime.ReadMemStats(&after)
			n := len(first.items())
			if first.status != http.StatusOK || n < 2 || n >= 500 || first.next() == "" {
				t.Fatalf("first page: %d with %d items, cursor %q; want a budget-cut page with a cursor", first.status, n, first.next())
			}
			itemSize := len(first.raw) / n
			if len(first.raw) > 4<<20+itemSize+4096 {
				t.Errorf("the page is %d bytes, want at most the 4 MiB budget and one item", len(first.raw))
			}
			alloc := after.TotalAlloc - before.TotalAlloc
			t.Logf("a page of %d items (%d bytes) allocated %d MiB", n, len(first.raw), alloc>>20)
			if limit := uint64(96<<20) * allocFactor; alloc > limit {
				t.Errorf("a dense page allocated %d MiB, want under %d MiB (500 items encoded would be over 130 MiB, twice)", alloc>>20, limit>>20)
			}
			tag := first.header.Get("ETag")
			again := get(t, e.h, path)
			if again.header.Get("ETag") != tag || again.next() == first.next() {
				t.Errorf("repeat: ETag %q (want %q), the same cursor text %v", again.header.Get("ETag"), tag, again.next() == first.next())
			}
			if r := get(t, e.h, path, "If-None-Match", tag); r.status != http.StatusNotModified || r.header.Get("ETag") != tag || len(r.raw) != 0 {
				t.Errorf("If-None-Match: %d ETag %q, %d bytes; want 304 with the same tag and no body", r.status, r.header.Get("ETag"), len(r.raw))
			}
			seen := map[string]int{}
			for _, it := range pages(t, e.h, path) {
				l, _ := it["labels"].(map[string]any)
				seen[fmt.Sprint(l["job"])]++
			}
			if len(seen) != 500 {
				t.Errorf("the pages hold %d instances, want 500", len(seen))
			}
			for j, k := range seen {
				if k != 1 {
					t.Errorf("%s seen %d times", j, k)
				}
			}
		})
	}
}

// TestManyRulesPageBudget (#576 review r3 R3-1): 500 rules, one firing instance each, every head
// carrying 16 annotations of 16 KiB. A page reads and redacts the heads as it reaches them and
// stops at the byte budget, so the first page and a continuation each allocate a bounded amount
// (not the 500 heads, 125 MiB of values); the pages together hold every instance once.
func TestManyRulesPageBudget(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, _ := e.createRule(t, spec("many"))
			big := map[string]string{}
			for i := range 16 {
				big[fmt.Sprintf("note%02d", i)] = strings.Repeat("disk filling up ", 1024)
			}
			ann, _ := json.Marshal(big)
			super := e.tdb.SuperURL
			storetest.Exec(t, super, `UPDATE alert_rule_versions v SET spec = jsonb_set(v.spec, '{annotations}', $2::jsonb)
				FROM alert_rules r WHERE r.id = $1 AND v.rule_id = r.id AND v.version = r.head_version`, id, string(ann))
			storetest.Exec(t, super, `WITH src AS (SELECT * FROM alert_rules WHERE id = $1),
				n AS (INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				  SELECT s.org_id, gen_random_uuid(), 'many-' || k, s.folder_id, s.owner_sa_id, s.title || ' ' || k, s.kind, 1, 1, s.shard
				  FROM src s, generate_series(1, 499) AS k RETURNING org_id, id)
				INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, author_id, source)
				SELECT n.org_id, n.id, 1, v.spec, v.schema_version, v.content_hash, v.author_kind, v.author_id, v.source
				FROM n, alert_rule_versions v, src s WHERE v.rule_id = s.id AND v.version = s.head_version`, id)
			storetest.Exec(t, super, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				fencing, eval_state, history_since)
				SELECT org_id, id, int8send(1), jsonb_build_object('job', uid), '{}', 'firing', now(), 1, '{}', now() FROM alert_rules`)
			if n := storetest.QueryInt(t, super, "SELECT count(*) FROM alert_instances"); n != 500 {
				t.Fatalf("%d instances, want 500", n)
			}
			path := instancesRoute + "?limit=500"
			get(t, e.h, instancesRoute+"?limit=1")
			measure := func(p string) (resp, uint64) {
				runtime.GC()
				var before, after runtime.MemStats
				runtime.ReadMemStats(&before)
				r := get(t, e.h, p)
				runtime.ReadMemStats(&after)
				return r, after.TotalAlloc - before.TotalAlloc
			}
			limit := uint64(96<<20) * allocFactor
			first, alloc := measure(path)
			n := len(first.items())
			if first.status != http.StatusOK || n < 2 || n >= 500 || first.next() == "" {
				t.Fatalf("first page: %d with %d items, cursor %q; want a budget-cut page with a cursor", first.status, n, first.next())
			}
			t.Logf("first page: %d items, %d bytes, %d MiB allocated", n, len(first.raw), alloc>>20)
			if alloc > limit {
				t.Errorf("the first page allocated %d MiB, want under %d MiB", alloc>>20, limit>>20)
			}
			second, alloc := measure(path + "&cursor=" + first.next())
			t.Logf("continuation: %d items, %d MiB allocated", len(second.items()), alloc>>20)
			if second.status != http.StatusOK || len(second.items()) == 0 || alloc > limit {
				t.Errorf("continuation: %d with %d items, %d MiB allocated; want a bounded page", second.status, len(second.items()), alloc>>20)
			}
			seen := map[string]int{}
			for _, it := range pages(t, e.h, path) {
				seen[fmt.Sprint(it["rule"])]++
			}
			if len(seen) != 500 {
				t.Errorf("the pages hold instances of %d rules, want 500", len(seen))
			}
			for r, k := range seen {
				if k != 1 {
					t.Errorf("rule %s seen %d times", r, k)
				}
			}
		})
	}
}

// bigLabels is a label set of 32 distinct names of about 8 KiB each (the rule's labels copied
// into every row, review r4 R4-1), as a JSON object.
func bigLabels(job string) string {
	m := map[string]string{"job": job}
	for i := range 32 {
		m[fmt.Sprintf("k%02d_%s", i, strings.Repeat("abcdefgh", 1023))] = "v"
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// pageAlloc runs one GET and returns it with the bytes the process allocated meanwhile.
func pageAlloc(t *testing.T, e *henv, path string) (resp, uint64) {
	t.Helper()
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	r := get(t, e.h, path)
	runtime.ReadMemStats(&after)
	return r, after.TotalAlloc - before.TotalAlloc
}

// TestLargeLabelsPaging (#576 review r4 R4-1): 500 instances and 500 transitions of one rule whose
// rows carry 32 label names of 8 KiB each (256 KiB of keys a row, 125 MiB in all). The instance
// list and the history stream their pages: each batch of rows is matched, encoded and charged to
// the byte budget as it is read, so a page and a continuation allocate a bounded amount, and the
// pages hold every row once.
func TestLargeLabelsPaging(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("big-labels"))
			labels := bigLabels("x")
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				fencing, eval_state, history_since)
				SELECT org_id, id, int8send(k), jsonb_set($2::jsonb, '{job}', to_jsonb('j' || k)), '{}', 'firing', now(), 1, '{}', now()
				FROM alert_rules, generate_series(1, 500) AS k WHERE id = $1`, id, labels)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
				from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT org_id, 13, $3::timestamptz - make_interval(secs => k), gen_random_uuid(), id, 1, int8send(k), 'state', 'normal', 'firing',
				  $3::timestamptz, 0, 0, 'SEV2', (SELECT b.id FROM tenant_bindings b LIMIT 1), jsonb_set($2::jsonb, '{job}', to_jsonb('t' || k)), 1, 'ok'
				FROM alert_rules, generate_series(1, 500) AS k WHERE id = $1`, id, labels, base.Add(-time.Minute))
			limit := uint64(96<<20) * allocFactor
			for _, route := range []struct{ name, path string }{
				{"instances", instancesRoute + "?rule=" + uid + "&limit=500"},
				{"history", rulesRoute + "/" + uid + "/history?limit=1000&from=" + ms(base.Add(-time.Hour)) + "&to=" + ms(base)},
			} {
				get(t, e.h, route.path) // the key and the policy, warm
				first, alloc := pageAlloc(t, e, route.path)
				n := len(first.items())
				t.Logf("%s first page: %d items, %d bytes, %d MiB allocated", route.name, n, len(first.raw), alloc>>20)
				if first.status != http.StatusOK || n < 2 || n >= 500 || first.next() == "" {
					t.Fatalf("%s first page: %d with %d items, cursor %q; want a budget-cut page", route.name, first.status, n, first.next())
				}
				if alloc > limit {
					t.Errorf("%s: the first page allocated %d MiB, want under %d MiB", route.name, alloc>>20, limit>>20)
				}
				second, alloc := pageAlloc(t, e, route.path+"&cursor="+first.next())
				t.Logf("%s continuation: %d items, %d MiB allocated", route.name, len(second.items()), alloc>>20)
				if second.status != http.StatusOK || len(second.items()) == 0 || alloc > limit {
					t.Errorf("%s continuation: %d with %d items, %d MiB allocated", route.name, second.status, len(second.items()), alloc>>20)
				}
				seen := map[string]int{}
				for _, it := range pages(t, e.h, route.path) {
					l, _ := it["labels"].(map[string]any)
					seen[fmt.Sprint(l["job"])]++
				}
				if len(seen) != 500 {
					t.Errorf("%s: the pages hold %d rows, want 500", route.name, len(seen))
				}
				for j, k := range seen {
					if k != 1 {
						t.Errorf("%s: %s seen %d times", route.name, j, k)
					}
				}
			}
		})
	}
}
