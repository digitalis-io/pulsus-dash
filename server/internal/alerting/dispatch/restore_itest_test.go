//go:build itest

package dispatch

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// back is a rule with the real evaluator and dispatcher, which is deleted and comes back.
type back struct {
	*henv
	t    *testing.T
	ev   *clock
	src  *switchSource
	node *pnode
	rule uuid.UUID
	uid  string
	svc  *rules.Service
	who  *core.RequestCtx
}

// backs bounds the databases and nodes that these tests have at once.
var backs = make(chan struct{}, 6)

func newBack(t *testing.T, c storetest.Cluster, interval time.Duration) *back {
	t.Helper()
	backs <- struct{}{}
	t.Cleanup(func() { <-backs })
	b := &back{henv: newEnv(t, c), t: t, ev: &clock{}, src: &switchSource{firing: map[uuid.UUID]bool{}, n: 1}}
	b.cp(t, b.org, "cp-a", true)
	b.ev.Set(evalStart())
	b.clock.Real()
	b.clock.Add(2 * time.Hour) // the rule's time runs ahead by 30 s with each tick, and the dispatcher must have got there
	b.node = b.startNode(t, pnodeOpts{name: "a", src: &evaltest.FakeSource{Fn: b.src.fn}, evalClock: b.ev.Now,
		timing: Timing{GroupWait: ms2(200), GroupInterval: interval, RepeatInterval: time.Hour}})
	waitFor(t, 20*time.Second, "leading", b.node.leading)
	b.rule = b.evalRule(t, "back")
	b.uid = b.q("SELECT uid FROM alert_rules WHERE id = $1", b.rule)
	b.svc = rules.New(b.db, nil)
	b.who = &core.RequestCtx{Org: b.org, Actor: core.LocalActor(), RequestID: "back", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
	return b
}

func (b *back) spec(forDur string) []byte {
	b.t.Helper()
	raw, err := json.Marshal(map[string]any{"title": "back", "ownerTeam": "team", "kind": "threshold",
		"queries": []map[string]any{{"ref": "A", "lang": "promql", "text": "up"}}, "condition": map[string]any{"type": "threshold", "ref": "A", "op": "above", "value": 0.5},
		"interval": "30s", "for": forDur, "severity": "SEV2", "noData": "alert"})
	if err != nil {
		b.t.Fatal(err)
	}
	return raw
}

func (b *back) etag() int64 { return b.n64("SELECT etag FROM alert_rules WHERE id = $1", b.rule) }

func (b *back) n64(sql string, args ...any) int64 {
	return storetest.QueryInt(b.t, b.tdb.SuperURL, sql, args...)
}

func (b *back) state() string {
	return b.q("SELECT state FROM alert_instances WHERE rule_id = $1", b.rule)
}

// tick runs the rule's next tick, 30 s of its time later, or now if that is later still: no tick is of a time before the rule was back.
func (b *back) tick() {
	b.t.Helper()
	was := b.q("SELECT coalesce(last_eval_at::text, '') FROM alert_rules WHERE id = $1", b.rule)
	b.ev.Set(maxTime(b.ev.Now().Add(30*time.Second), time.Now().UTC()))
	waitFor(b.t, 30*time.Second, "a tick", func() bool {
		return b.q("SELECT coalesce(last_eval_at::text, '') FROM alert_rules WHERE id = $1", b.rule) != was
	})
}

func (b *back) remove() {
	b.t.Helper()
	if err := b.svc.DeleteRule(itestCtx(b.t), b.who, b.uid, b.etag()); err != nil {
		b.t.Fatal(err)
	}
}

// makeDue makes the newest tick of the deleted rule one that has yet to run when the rule is back. The evaluator reads a rule's last tick from
// the database only for a rule that it does not have, so it must have seen that this one is gone: for a rule that is back sooner it knows that
// the newest tick was done, and the next is due an interval after it, as if the rule had never been away. The organisation has no other rule,
// so it leaves the evaluator's progress with this one.
func (b *back) makeDue() {
	b.t.Helper()
	waitFor(b.t, 20*time.Second, "the evaluator without the deleted rule", func() bool {
		p, ok := b.node.ev.Progress()
		_, has := p.Orgs[b.org]
		return ok && !has
	})
	storetest.Exec(b.t, b.tdb.SuperURL, "UPDATE alert_rules SET last_eval_at = last_eval_at - interval '10 minutes' WHERE id = $1", b.rule)
}

// The ways back of a deleted rule, each to where it runs again.
var waysBack = map[string]func(b *back, forDur string){
	"created live": func(b *back, forDur string) { b.create(forDur, false) },
	"created paused, resumed after a tick": func(b *back, forDur string) {
		b.create(forDur, true)
		b.tick()
		b.resume()
	},
	"created paused, resumed at once": func(b *back, forDur string) {
		b.create(forDur, true)
		b.resume()
	},
	"imported, resumed at once": func(b *back, forDur string) {
		b.t.Helper()
		body, err := ruleyaml.Document(ruleyaml.Doc{UID: b.uid, Folder: "root", Spec: b.spec(forDur)})
		if err != nil {
			b.t.Fatal(err)
		}
		dry, err := b.svc.ImportRules(itestCtx(b.t), b.who, body, core.RuleImportRequest{DryRun: true})
		if err != nil {
			b.t.Fatal(err)
		}
		if _, err := b.svc.ImportRules(itestCtx(b.t), b.who, body, core.RuleImportRequest{Digest: dry.Digest}); err != nil {
			b.t.Fatal(err)
		}
		b.resume()
	},
}

func (b *back) create(forDur string, paused bool) {
	b.t.Helper()
	if _, err := b.svc.CreateRuleKeyed(itestCtx(b.t), b.who, b.spec(forDur), "", nil, core.RuleCreateOptions{UID: b.uid, Paused: paused}); err != nil {
		b.t.Fatal(err)
	}
}

func (b *back) resume() {
	b.t.Helper()
	if _, err := b.svc.SetPaused(itestCtx(b.t), b.who, b.uid, b.etag(), core.PauseOff); err != nil {
		b.t.Fatal(err)
	}
}

func (b *back) settle() {
	b.t.Helper()
	b.node.waitPasses(b.t, 2)
	time.Sleep(3 * time.Second)
	b.node.waitPasses(b.t, 2)
}

func (b *back) events() string {
	return b.q("SELECT string_agg((body->>'from') || '>' || (body->>'to'), ' ' ORDER BY id) FROM alert_events WHERE rule_id = $1", b.rule)
}

// itest:rule-back-fires: a rule that fired, was deleted and told as resolved comes back while its condition still holds: the alert is told
// again, whatever the way back, and it goes on to resolve.
func TestRuleBackFiresAgain(t *testing.T) {
	for way, comeBack := range waysBack {
		for _, c := range storetest.Clusters(t) {
			t.Run(way+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				b.src.set(b.rule, true)
				b.rc.Wait(t, 1, 30*time.Second)
				b.remove()
				b.rc.Wait(t, 2, 20*time.Second)
				comeBack(b, "0")
				b.tick()
				b.rc.Wait(t, 3, 20*time.Second)
				b.tick()
				b.settle()
				if n, open := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); n != 3 || open != 1 || b.state() != "firing" {
					t.Errorf("%d messages, %d open alerts, %s; want 3, 1, firing (%s)", n, open, b.state(), b.events())
				}
				b.src.set(b.rule, false)
				b.tick()
				b.rc.Wait(t, 4, 20*time.Second)
				b.settle()
				if n, open := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); n != 4 || open != 0 {
					t.Errorf("after it cleared: %d messages, %d open alerts; want 4, 0 (%s)", n, open, b.events())
				}
				if got := b.q("SELECT (count(*) = 0)::text FROM alert_rules WHERE starts_fresh"); got != "true" {
					t.Error("the rule still starts anew")
				}
			})
		}
	}
}

// itest:rule-back-told-at-once: an alert that is firing on the first tick after its rule is back is told then, not a whole interval later, also
// when the rule was back paused and is resumed at once.
func TestRuleBackToldAtOnce(t *testing.T) {
	for _, way := range []string{"created live", "created paused, resumed at once", "imported, resumed at once"} {
		for _, c := range storetest.Clusters(t) {
			t.Run(way+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				b.src.set(b.rule, true)
				b.rc.Wait(t, 1, 30*time.Second)
				b.remove()
				b.rc.Wait(t, 2, 20*time.Second)
				b.makeDue()
				// The clock then stands still: there is no second tick.
				waysBack[way](b, "0")
				b.ev.Set(time.Now().UTC().Add(100 * time.Millisecond))
				b.rc.Wait(t, 3, 20*time.Second)
			})
		}
	}
}

// itest:rule-back-quick: a rule deleted and back before the dispatcher closed its alert is one alert: nothing more is told while it
// goes on, and one resolution when it is over, also when it was over before the rule was back.
func TestRuleBackQuickly(t *testing.T) {
	for way, comeBack := range waysBack {
		for _, over := range []bool{false, true} {
			for _, c := range storetest.Clusters(t) {
				t.Run(fmt.Sprintf("%s/over %v/%s", way, over, c.Name), func(t *testing.T) {
					t.Parallel()
					// The group's next deadline is far enough away for the rule to be gone and back before it.
					b := newBack(t, c, 12*time.Second)
					b.src.set(b.rule, true)
					b.rc.Wait(t, 1, 30*time.Second)
					b.remove()
					if over {
						b.src.set(b.rule, false)
					}
					comeBack(b, "0")
					b.tick()
					if !over {
						time.Sleep(14 * time.Second)
						b.settle()
						if n, open := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); n != 1 || open != 1 || b.state() != "firing" {
							t.Errorf("%d messages, %d open alerts, %s; want 1, 1, firing (%s)", n, open, b.state(), b.events())
						}
						b.src.set(b.rule, false)
						b.tick()
					}
					b.rc.Wait(t, 2, 40*time.Second)
					b.settle()
					if n, open := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts WHERE ends_at IS NULL"); n != 2 || open != 0 {
						t.Errorf("after it cleared: %d messages, %d open alerts; want 2, 0 (%s)", n, open, b.events())
					}
				})
			}
		}
	}
}

// itest:rule-back-for: the time that a condition must hold counts from when the rule is back, not from before its deletion.
func TestRuleBackCountsAnew(t *testing.T) {
	for way, comeBack := range waysBack {
		for _, c := range storetest.Clusters(t) {
			t.Run(way+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				res, err := b.svc.SaveRule(itestCtx(t), b.who, b.uid, 1, b.spec("2m"))
				if err != nil || !res.Changed {
					t.Fatal(err)
				}
				time.Sleep(time.Second) // the evaluator reads the rule again
				b.src.set(b.rule, true)
				b.tick()
				waitFor(t, 20*time.Second, "pending", func() bool { return b.state() == "pending" })
				b.remove()
				time.Sleep(time.Second)
				b.ev.Add(10 * time.Minute)
				comeBack(b, "2m")
				for i := range 4 {
					b.tick()
					if got := b.state(); got != "pending" {
						t.Fatalf("tick %d after the rule is back: %s, want pending (%s)", i+1, got, b.events())
					}
				}
				if n := b.rc.Count(); n != 0 {
					t.Errorf("%d messages while pending", n)
				}
				// The first tick is at the moment the rule was back when its own time was before that, so one more may be needed.
				for i := 0; i < 2 && b.state() != "firing"; i++ {
					b.tick()
				}
				if got := b.state(); got != "firing" {
					t.Fatalf("after 2 minutes: %s (%s)", got, b.events())
				}
				b.rc.Wait(t, 1, 20*time.Second)
			})
		}
	}
}

// itest:rule-back-history: the events of a rule that fired before its deletion and after are two, the first ended by the deletion; the
// ticks that it had none are no missed ones.
func TestRuleBackHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			b := newBack(t, c, time.Second)
			b.src.set(b.rule, true)
			b.rc.Wait(t, 1, 30*time.Second)
			b.remove()
			b.rc.Wait(t, 2, 20*time.Second)
			missed := b.n64("SELECT coalesce(sum(missed), 0) FROM rule_eval_stats WHERE rule_id = $1", b.rule)
			b.ev.Add(time.Hour)
			b.create("0", false)
			waitFor(t, 30*time.Second, "firing again", func() bool { return b.state() == "firing" })
			b.rc.Wait(t, 3, 20*time.Second)
			if got := b.q("SELECT string_agg(coalesce(from_state, '') || '>' || to_state, ' ' ORDER BY at, id) FROM alert_transitions WHERE rule_id = $1", b.rule); !strings.HasSuffix(got, "firing>paused paused>firing") {
				t.Errorf("transitions %s", got)
			}
			if got := b.n64("SELECT coalesce(sum(missed), 0) FROM rule_eval_stats WHERE rule_id = $1", b.rule); got != missed {
				t.Errorf("%d missed ticks, want %d", got, missed)
			}
		})
	}
}

// itest:rule-back-firing-now: an alert that fires on the first tick after its rule is back counts as firing and is listed as that, by the
// wall clock and with an evaluator whose clock is behind or ahead of the database's. The rule is the organisation's only one, and its newest
// tick is of a time when it was deleted.
func TestRuleBackIsFiring(t *testing.T) {
	for name, off := range map[string]time.Duration{"wall clock": 0, "8 s behind": -8 * time.Second, "8 s ahead": 8 * time.Second} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				if now := time.Now().UTC(); now.Sub(now.Truncate(24*time.Hour)) < 45*time.Second {
					time.Sleep(45 * time.Second) // a tick before today has no partition in a new database
				}
				b := newBack(t, c, time.Second)
				b.ev.At(time.Now().Add(off))
				b.src.set(b.rule, true)
				b.rc.Wait(t, 1, 60*time.Second)
				b.remove()
				b.rc.Wait(t, 2, 20*time.Second)
				b.makeDue()
				b.create("0", false)
				b.rc.Wait(t, 3, 60*time.Second)
				early := b.q(`SELECT coalesce(max(extract(epoch FROM d.restored_at - i.state_since) * 1000)::text, '') FROM alert_instances i JOIN alert_rule_deletions d USING (org_id, rule_id)
					WHERE i.rule_id = $1 AND i.state_since < d.restored_at`, b.rule)
				if b.state() != "firing" || early != "" {
					t.Errorf("%s, begun %s ms before the rule was back", b.state(), early)
				}
				pol, err := redact.NewLoader(redact.LoaderOptions{})
				if err != nil {
					t.Fatal(err)
				}
				h := history.New(b.db, pol, b.sec)
				history.SetNow(h, func() time.Time { return time.Now().Add(time.Minute) })
				for _, states := range [][]string{nil, {core.EventFiring}} {
					page, err := h.Events(itestCtx(t), b.who, core.EventQuery{From: time.Now().Add(-time.Hour), States: states, Limit: 50,
						ReadCheck: func(_ context.Context, _ *core.RequestCtx, refs []core.RuleAuthzRef) ([]uuid.UUID, error) {
							ids := make([]uuid.UUID, len(refs))
							for i, r := range refs {
								ids[i] = r.ID
							}
							return ids, nil
						}})
					if err != nil {
						t.Fatal(err)
					}
					if page.Head.FiringNow != 1 {
						t.Errorf("states %v: firing now %d, want 1", states, page.Head.FiringNow)
					}
					var newest struct {
						State   string
						EndedBy string
					}
					if len(page.Items) > 0 {
						if err := json.Unmarshal(page.Items[0], &newest); err != nil {
							t.Fatal(err)
						}
					}
					if newest.State != core.EventFiring || newest.EndedBy != "" {
						t.Errorf("states %v: the newest event is %+v, want one that is firing", states, newest)
					}
				}
			})
		}
	}
}
