//go:build itest

package history_test

import (
	"fmt"
	"net/http"
	"slices"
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

const rulesRoute = "/api/dash/v1/alerting/rules"

// TestDefaultWindowPaging (#576 §3.2): the default window is resolved once, on page 1, and travels
// in the cursor: with the clock an hour later on every page, a row 10 s above page 1's lower
// bound is still served, and every row comes exactly once.
func TestDefaultWindowPaging(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("paging"))
			now := base
			e.clock.Set(now)
			ats := []time.Time{now.Add(-24*time.Hour + 10*time.Second), now.Add(-4 * time.Hour), now.Add(-3 * time.Hour), now.Add(-2 * time.Hour), now.Add(-time.Hour)}
			for _, at := range ats {
				e.insertTransitions(t, transitionRow{rule: id, hash: lh(1), at: at, from: "normal", to: "firing"})
			}
			path := rulesRoute + "/" + uid + "/history?limit=2"
			seen := map[int64]int{}
			p := path
			for i := 0; ; i++ {
				r := get(t, e.h, p)
				if r.status != http.StatusOK {
					t.Fatalf("page %d: %d %s", i, r.status, r.raw)
				}
				for _, it := range r.items() {
					seen[int64(it["at"].(float64))]++
				}
				if r.next() == "" {
					break
				}
				if i > 5 {
					t.Fatal("too many pages")
				}
				e.clock.Set(e.clock.Now().Add(time.Hour))
				p = path + "&cursor=" + r.next()
			}
			for _, at := range ats {
				if seen[at.UnixMilli()] != 1 {
					t.Errorf("row at %v seen %d times, want 1 (seen %v)", at, seen[at.UnixMilli()], seen)
				}
			}
			if len(seen) != len(ats) {
				t.Errorf("%d rows, want %d", len(seen), len(ats))
			}
		})
	}
}

// TestResumeFirstEvaluation (#576 §4.7): the first evaluation after a resume is persisted from
// paused: a true condition with for 0 fires, one with for 5m is pending, an empty answer is
// normal; the rule list's state agrees, but for the rule without data, which it shows as that (T16-003).
func TestResumeFirstEvaluation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			sa, sb, sc := spec("resume-a"), spec("resume-b"), spec("resume-c")
			sb.For = "5m"
			a, ua := e.createRule(t, sa)
			b, ub := e.createRule(t, sb)
			cc, uc := e.createRule(t, sc)
			src := &evaltest.FakeSource{Fn: func(r *eval.Rule, _ time.Time) (eval.Answer, error) {
				if r.ID == cc {
					return eval.Answer{}, nil
				}
				return answer(1, "a"), nil
			}}
			e.startEval(t, src)
			e.stepTo(t, 0, a, b, cc)
			for _, u := range []string{ua, ub, uc} {
				e.setPaused(t, u, core.PauseOn)
			}
			e.stepTo(t, 1, a, b, cc)
			for _, u := range []string{ua, ub, uc} {
				e.setPaused(t, u, core.PauseOff)
			}
			e.stepTo(t, 2, a, b, cc)
			list := get(t, e.h, rulesRoute)
			states := map[string]string{}
			for _, it := range list.items() {
				states[it["uid"].(string)] = fmt.Sprint(it["state"])
			}
			for _, w := range []struct{ uid, to, list string }{{ua, core.StateFiring, core.StateFiring}, {ub, core.StatePending, core.StatePending},
				{uc, core.StateNormal, core.StateNoData}} {
				r := get(t, e.h, rulesRoute+"/"+w.uid+"/history?kind=state&limit=1&from="+ms(base.Add(-time.Hour))+"&to="+ms(base.Add(3*time.Minute)))
				items := r.items()
				if r.status != http.StatusOK || len(items) != 1 {
					t.Fatalf("%s history: %d %s", w.uid, r.status, r.raw)
				}
				if items[0]["from"] != core.StatePaused || items[0]["to"] != w.to {
					t.Errorf("%s: newest row %v → %v, want paused → %s", w.uid, items[0]["from"], items[0]["to"], w.to)
				}
				if states[w.uid] != w.list {
					t.Errorf("%s: rule list state %q, want %s", w.uid, states[w.uid], w.list)
				}
			}
		})
	}
}

// itest:rule-history-summary (TestRuleHistory, ALR-045, ALR-047): the evaluator writes a rule's
// transitions (series a fires twice, b once, each resolving); the history route returns them newest
// first, equal to the table, per instance and per kind, completely over pages, with fired = 3; a
// deleted rule's history still answers 200 with rule.deleted, while its state routes are 404.
func TestRuleHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("history"))
			var step atomic.Int64
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				switch step.Load() {
				case 1, 3:
					return eval.Answer{Series: append(answer(1, "a").Series, answer(0, "b").Series...)}, nil
				case 5:
					return eval.Answer{Series: append(answer(0, "a").Series, answer(1, "b").Series...)}, nil
				}
				return answer(0, "a", "b"), nil
			}}
			e.startEval(t, src)
			for k := 0; k <= 7; k++ {
				step.Store(int64(k))
				e.stepTo(t, k, id)
			}
			// The instance ids, from the state route.
			inst := map[string]string{}
			for _, it := range pages(t, e.h, "/api/dash/v1/alerting/instances?rule="+uid+"&state=normal,pending,firing,resolved") {
				labels, _ := it["labels"].(map[string]any)
				inst[fmt.Sprint(labels["job"])] = it["instance"].(string)
			}
			if inst["a"] == "" || inst["b"] == "" {
				t.Fatalf("instances %v, want a and b", inst)
			}
			window := "&from=" + ms(base.Add(-time.Hour)) + "&to=" + ms(e.clock.Now().Add(time.Minute))
			want := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT (extract(epoch FROM at) * 1000)::bigint::text, kind, coalesce(from_state, ''), to_state,
				labels->>'job' FROM alert_transitions WHERE rule_id = $1 ORDER BY at DESC, id DESC`, id)
			row := func(it map[string]any) []string {
				labels, _ := it["labels"].(map[string]any)
				from, _ := it["from"].(string)
				return []string{fmt.Sprint(int64(it["at"].(float64))), it["kind"].(string), from, it["to"].(string), fmt.Sprint(labels["job"])}
			}
			r := get(t, e.h, rulesRoute+"/"+uid+"/history?limit=1000"+window)
			if r.status != http.StatusOK {
				t.Fatalf("history %d %s", r.status, r.raw)
			}
			var got [][]string
			for _, it := range r.items() {
				got = append(got, row(it))
			}
			if fmt.Sprint(got) != fmt.Sprint(want) || len(want) < 6 {
				t.Errorf("history\n%v\nwant the table newest first\n%v", got, want)
			}
			sum, _ := r.body["summary"].(map[string]any)
			if sum["fired"] != 3.0 {
				t.Errorf("summary %v, want fired 3", sum)
			}
			ref, _ := r.body["rule"].(map[string]any)
			if ref["uid"] != uid || ref["title"] != "history" || ref["deleted"] != false || ref["paused"] != false {
				t.Errorf("rule %v", ref)
			}
			var paged [][]string
			for _, it := range pages(t, e.h, rulesRoute+"/"+uid+"/history?limit=2"+window) {
				paged = append(paged, row(it))
			}
			if fmt.Sprint(paged) != fmt.Sprint(want) {
				t.Errorf("paged history differs from one page:\n%v\n%v", paged, want)
			}
			for _, it := range pages(t, e.h, rulesRoute+"/"+uid+"/history?limit=2&instance="+inst["a"]+window) {
				if row(it)[4] != "a" || it["instance"] != inst["a"] {
					t.Errorf("instance a filter returned %v", row(it))
				}
			}
			if n := len(pages(t, e.h, rulesRoute+"/"+uid+"/history?kind=flag"+window)); n != 0 {
				t.Errorf("%d flag rows, want 0", n)
			}
			e.deleteRule(t, uid)
			d := get(t, e.h, rulesRoute+"/"+uid+"/history"+strings.Replace(window, "&", "?", 1))
			ref, _ = d.body["rule"].(map[string]any)
			if d.status != http.StatusOK || ref["deleted"] != true || len(d.items()) != len(want) {
				t.Errorf("deleted rule history %d %v (%d items), want 200 with rule.deleted", d.status, ref, len(d.items()))
			}
			if r := get(t, e.h, rulesRoute+"/"+uid+"/instances/"+inst["a"]); r.status != http.StatusNotFound {
				t.Errorf("a deleted rule's instance: %d, want 404", r.status)
			}
			if n := len(pages(t, e.h, "/api/dash/v1/alerting/instances?rule="+uid+"&state=normal,pending,firing,resolved")); n != 0 {
				t.Errorf("a deleted rule lists %d instances, want 0", n)
			}
		})
	}
}

// TestFlapCount (T16-004, §3.3): of six changes in an hour the sixth is a state row that sets the
// flapping bit; a later row keeps it set. The summary counts one flap, and its onset is a state
// row.
func TestFlapCount(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("flaps"))
			t0 := base.Add(-time.Hour)
			states := []string{"normal", "firing", "resolved", "firing", "resolved", "firing", "resolved"}
			for i := 1; i <= 6; i++ {
				after := 0
				if i == 6 {
					after = 8
				}
				e.insertTransitions(t, transitionRow{rule: id, hash: lh(1), at: t0.Add(time.Duration(i) * 10 * time.Minute / 2),
					from: states[i-1], to: states[i], flagsAfter: after})
			}
			e.insertTransitions(t, transitionRow{rule: id, hash: lh(1), at: t0.Add(40 * time.Minute), kind: "flag", from: "firing", to: "firing",
				flagsBefore: 8, flagsAfter: 10})
			r := get(t, e.h, rulesRoute+"/"+uid+"/history?from="+ms(t0)+"&to="+ms(base))
			if r.status != http.StatusOK {
				t.Fatalf("%d %s", r.status, r.raw)
			}
			sum, _ := r.body["summary"].(map[string]any)
			if sum["flaps"] != 1.0 {
				t.Errorf("summary %v, want flaps 1", sum)
			}
			var onset []map[string]any
			for _, it := range r.items() {
				before, _ := it["flagsBefore"].([]any)
				after, _ := it["flagsAfter"].([]any)
				if !slices.Contains(before, any("flapping")) && slices.Contains(after, any("flapping")) {
					onset = append(onset, it)
				}
			}
			if len(onset) != 1 || onset[0]["kind"] != "state" {
				t.Errorf("onset rows %v, want one state row", onset)
			}
		})
	}
}

// TestRuleHistoryMTTA (ALR-045, #640 §4.4, with itest:rule-history-summary): over [10:00, 11:00)
// episodes fire at 10:05 (acked 10:06), 10:10 (acked 10:12, unacked, acked 10:20), 10:30 (never
// acked), 09:50 (acked 10:01: started before the window) and 10:58 (acked 11:05: after it). The
// summary counts 2 acked episodes, MTTA 90 s (first acks only), and 4 entries into firing.
func TestRuleHistoryMTTA(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("mtta"))
			day := time.Date(base.Year(), base.Month(), base.Day(), 0, 0, 0, 0, time.UTC)
			hm := func(h, m int) time.Time { return day.Add(time.Duration(h)*time.Hour + time.Duration(m)*time.Minute) }
			e.clock.Set(hm(12, 0))
			human := func(n uint64, start, at time.Time, ack bool) {
				before, after := 0, 1
				if !ack {
					before, after = 1, 0
				}
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind,
					from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, actor_kind, actor_id)
					SELECT org_id, 13, $2, gen_random_uuid(), id, head_version, $3, 'flag', 'firing', 'firing', $4, $5, $6, 'SEV2',
					  (SELECT b.id FROM tenant_bindings b LIMIT 1), '{}'::jsonb, 0, 'ok', 'local', $7 FROM alert_rules WHERE id = $1`,
					id, at, func() []byte { b := lh(n); return b[:] }(), start, before, after, uuid.UUID(core.LocalPrincipalID))
			}
			for n, start := range map[uint64]time.Time{1: hm(10, 5), 2: hm(10, 10), 3: hm(10, 30), 4: hm(9, 50), 5: hm(10, 58)} {
				e.insertTransitions(t, transitionRow{rule: id, hash: lh(n), at: start, from: "pending", to: "firing"})
			}
			human(1, hm(10, 5), hm(10, 6), true)
			human(2, hm(10, 10), hm(10, 12), true)
			human(2, hm(10, 10), hm(10, 15), false)
			human(2, hm(10, 10), hm(10, 20), true)
			human(4, hm(9, 50), hm(10, 1), true)
			human(5, hm(10, 58), hm(11, 5), true)
			r := get(t, e.h, rulesRoute+"/"+uid+"/history?from="+ms(hm(10, 0))+"&to="+ms(hm(11, 0)))
			if r.status != http.StatusOK {
				t.Fatalf("history: %d %s", r.status, r.raw)
			}
			s, _ := r.body["summary"].(map[string]any)
			if s["acked"] != float64(2) || s["mttaMs"] != float64(90000) || s["fired"] != float64(4) {
				t.Errorf("summary %v, want acked 2, mttaMs 90000, fired 4", s)
			}
			r = get(t, e.h, rulesRoute+"/"+uid+"/history?from="+ms(hm(10, 31))+"&to="+ms(hm(10, 50)))
			s, _ = r.body["summary"].(map[string]any)
			if _, has := s["mttaMs"]; s["acked"] != float64(0) || has {
				t.Errorf("a window without acks: summary %v, want acked 0 and no mttaMs", s)
			}
		})
	}
}
