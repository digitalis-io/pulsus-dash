//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Looks: a group with a muted alert is asked whether the mute has gone, beside its regular deadlines (ADR-0098).

// longTiming is a group that is rarely decided.
var longTiming = Timing{GroupWait: time.Second, GroupInterval: 12 * time.Hour, RepeatInterval: 48 * time.Hour}

// many are n rules with an alert each, in a group each, told at 1 s and silenced from 10 s until until.
func (x *silEnv) many(t *testing.T, n, until int) []uuid.UUID {
	t.Helper()
	rules := make([]uuid.UUID, n)
	for i := range rules {
		rules[i] = x.ruleT(t, x.org, fmt.Sprintf("many-%02d", i), fmt.Sprintf("Many%02d", i))
		x.emitL(t, x.org, rules[i], 1, "firing", x.at(0), map[string]string{"app": fmt.Sprintf("a%02d", i)})
	}
	x.pass(t, 0, 1)
	x.silence(t, "many", `{"everything":true}`, 10, until)
	return rules
}

// keys are the group keys of the rules that many made.
func (x *silEnv) keys(rules []uuid.UUID) []string {
	out := make([]string, len(rules))
	for i, r := range rules {
		if out[i] = GroupKey(r); x.routed {
			out[i] = policy.GroupKey("oncall", map[string]string{"app": fmt.Sprintf("a%02d", i)})
		}
	}
	return out
}

// again counts, per rule, the messages that told its alert again.
func (x *silEnv) again(t *testing.T, rules []uuid.UUID) []int {
	t.Helper()
	out := make([]int, len(rules))
	for i, r := range rules {
		out[i] = x.n(t, `SELECT count(*) FROM nflog WHERE org_id = $1 AND reason = 'unmuted' AND firing @> jsonb_build_array(jsonb_build_object('k', $2::text))`,
			uuid.UUID(x.org), keyHex(r, 1))
	}
	return out
}

// TestLookPausedGroup: 25 groups whose rule is paused come out of a mute before one other. The other is told within 5 s, the paused
// ones take no place of those that are decided in a pass, their regular deadline stays, nothing reads as stalled; once
// resumed each is told once, within 5 minutes.
func TestLookPausedGroup(t *testing.T) {
	const h = 3600
	for _, late := range []bool{false, true} { // the pause is saved between the look and the decision
		t.Run(map[bool]string{false: "paused before", true: "paused meanwhile"}[late], func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				x := newSilEnv(t, c, silOptions{interim: interim, timing: longTiming, env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
				rules := x.many(t, 26, 13*h)
				x.pass(t, 12*h+1) // the regular deadline: all are muted
				paused, other := rules[:25], rules[25:]
				pause := func(r uuid.UUID) {
					x.pauseAt(t, r, x.at(12*h+100))
					x.emitL(t, x.org, r, 1, "paused", x.at(12*h+100), map[string]string{})
				}
				if late {
					done := map[string]bool{}
					x.d.withHook(func(_ context.Context, p hookPoint, key string) error {
						if p != hookLookFree || done[key] {
							return nil
						}
						done[key] = true
						if i := slices.Index(x.keys(rules), key); i < 25 {
							x.pauseAt(t, rules[i], x.at(12*h+100))
						}
						return nil
					})
				} else {
					for _, r := range paused {
						pause(r)
					}
				}
				if got := strings.Fields(x.regular(t)); len(got) != 26 {
					t.Fatalf("%d groups, want 26", len(got))
				}
				before := x.regular(t)
				x.pass(t, 13*h+2, 13*h+4)
				if got := x.again(t, other)[0]; got != 1 {
					t.Fatalf("the other was told again %d times within 5 s, want once", got)
				}
				for i := range 10 {
					x.pass(t, 13*h+5+i)
				}
				if got := x.regular(t); got != before {
					t.Errorf("the regular deadlines moved:\n%s, were\n%s", got, before)
				}
				if v := gaugeValue(t, x.reg, "dash_alerting_look_overdue_seconds"); v > 5 {
					t.Errorf("a look is %v s late", v)
				}
				for i, n := range x.again(t, paused) {
					if n != 0 {
						t.Errorf("paused rule %d was told %d times", i, n)
					}
				}
				for _, r := range paused {
					x.resumeAt(t, r, x.at(13*h+400))
					x.settleAt(t, r, x.at(13*h+401))
				}
				for s := 13*h + 402; s < 13*h+800; s += 20 {
					x.pass(t, s)
				}
				for i, n := range x.again(t, rules) {
					if n != 1 {
						t.Errorf("rule %d was told again %d times, want once", i, n)
					}
				}
				if got := x.regular(t); got != before {
					t.Errorf("after the resume the regular deadlines moved:\n%s, were\n%s", got, before)
				}
			})
		})
	}
}

// TestLookFailing: 25 groups whose look fails don't hold up another, and are tried again in turn.
func TestLookFailing(t *testing.T) {
	const h = 3600
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim, timing: longTiming, env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
		rules := x.many(t, 26, 13*h)
		x.pass(t, 12*h+1)
		tried, other := map[string]int{}, x.keys(rules)[25]
		x.d.withHook(func(_ context.Context, p hookPoint, key string) error {
			if p != hookLookFree || key == other {
				return nil
			}
			tried[key]++
			return errCrash
		})
		x.pass(t, 13*h+2, 13*h+4)
		if got := x.again(t, rules[25:])[0]; got != 1 {
			t.Fatalf("the other was told again %d times within 5 s, want once", got)
		}
		if len(tried) != 25 {
			t.Fatalf("%d of the failing groups were tried, want 25", len(tried))
		}
		clear(tried)
		for i := range 25 {
			x.pass(t, 13*h+5+i)
		}
		for k, n := range tried {
			if n != 1 {
				t.Errorf("%s was tried %d times in 25 passes, want once", k, n)
			}
		}
		if len(tried) != 25 {
			t.Errorf("%d of the failing groups were tried in 25 passes, want all", len(tried))
		}
		x.d.withHook(nil)
		for i := range 30 {
			x.pass(t, 13*h+40+i)
		}
		for i, n := range x.again(t, rules) {
			if n != 1 {
				t.Errorf("rule %d was told again %d times, want once", i, n)
			}
		}
	})
}

// TestLookEndedAlert: a told alert that ended while it was muted is not told before the group's regular deadline.
func TestLookEndedAlert(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim})
		x.told(t)
		x.silence(t, "s", podsScope, 10, 90)
		x.pass(t, 61)
		x.podIs(t, 1, "n1", "resolved", 70)
		x.pass(t, 91, 92, 120)
		x.heard(t, "before the regular deadline", "trigger", first1)
		x.pass(t, 121, 181)
		x.heard(t, "at it", "trigger,resolve", first1, over1)
		x.idle(t)
	})
}

// TestLookHeldBackStamp: while a look is more than 5 minutes late, the organisation's progress isn't stamped, so that
// dispatch_stalled is raised; a look in time holds nothing back.
func TestLookHeldBackStamp(t *testing.T) {
	const h = 3600
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := newSilEnv(t, c, silOptions{timing: longTiming, env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
			x.many(t, 1, 13*h)
			for s := 12*h + 1; s < 13*h; s += 299 {
				x.pass(t, s)
			}
			x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookLookFree {
					return errCrash
				}
				return nil
			})
			x.markWriter()
			stamped := func(s int) bool {
				x.super.String("UPDATE dispatch_state SET flush_progress_at = 'epoch' WHERE org_id = $1 RETURNING 1", uuid.UUID(x.org))
				clear(x.d.stampedAt)
				x.pass(t, s)
				return x.n(t, "SELECT count(*) FROM dispatch_state WHERE org_id = $1 AND flush_progress_at > 'epoch'", uuid.UUID(x.org)) == 1
			}
			if !stamped(13*h + 100) {
				t.Error("a look that is 100 s late holds the stamp back")
			}
			if stamped(13*h + 400) {
				t.Error("a look that is 400 s late doesn't hold the stamp back")
			}
			x.d.withHook(nil)
			if !stamped(13*h + 401) {
				t.Error("nothing is late and the stamp is held back")
			}
		})
	}
}
