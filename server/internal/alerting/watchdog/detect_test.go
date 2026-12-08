package watchdog

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var t0 = time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

// healthy is an organisation input with a live leader and nothing else.
func healthy() OrgInput {
	return OrgInput{Now: t0, Bootstrap: true, DeliveryEnabled: true, Leader: LeaderInput{Live: true, Token: 7}}
}

// rule is a live 30 s rule evaluated ago before t0, created an hour earlier.
func rule(ago time.Duration) RuleInput {
	return RuleInput{ID: uuid.New(), UID: "r-" + uuid.NewString()[:8], Interval: 30 * time.Second, LastEvalAt: t0.Add(-ago),
		CreatedAt: t0.Add(-time.Hour)}
}

func kinds(fs []Finding) map[core.PipelineKind]int {
	out := map[core.PipelineKind]int{}
	for _, f := range fs {
		out[f.Kind]++
	}
	return out
}

// TestDetectRuleLag (T16-011, ALR-047): a rule is not evaluating once its reference time (the
// newest of its last tick, its first version's creation and its last resume) is more than two
// intervals old; a paused rule never is.
func TestDetectRuleLag(t *testing.T) {
	late := rule(61 * time.Second)
	fresh := rule(59 * time.Second)
	paused := rule(10 * time.Minute)
	paused.Paused = true
	resumed := rule(10 * time.Minute)
	resumed.ResumedAt = t0.Add(-30 * time.Second)
	never := RuleInput{ID: uuid.New(), UID: "never", Interval: 30 * time.Second, CreatedAt: t0.Add(-70 * time.Second)}
	cases := []struct {
		name string
		r    RuleInput
		want bool
	}{
		{"mark 61 s old", late, true},
		{"mark 59 s old", fresh, false},
		{"paused", paused, false},
		{"resumed 30 s ago, old mark", resumed, false},
		{"never evaluated, created 70 s ago", never, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := healthy()
			in.Rules = []RuleInput{c.r}
			fs := Detect(in)
			got := slices.ContainsFunc(fs, func(f Finding) bool {
				return f.Kind == core.PipelineRuleNotEvaluating && f.Subject == c.r.ID.String()
			})
			if got != c.want || len(fs) != map[bool]int{true: 1, false: 0}[c.want] {
				t.Errorf("findings %v, want rule_not_evaluating %v and nothing else", fs, c.want)
			}
		})
	}
}

// TestDetectCollapse: ten lagging rules, or half of at least four live rules, collapse into one
// evaluation_stalled; so does a missing leader in an organisation with rules.
func TestDetectCollapse(t *testing.T) {
	rules := func(lagging, total int) []RuleInput {
		var out []RuleInput
		for i := range total {
			if i < lagging {
				out = append(out, rule(5*time.Minute))
			} else {
				out = append(out, rule(time.Second))
			}
		}
		return out
	}
	cases := []struct {
		name       string
		in         func() OrgInput
		stalled    int
		notEvaling int
	}{
		{"10 of 40 lagging", func() OrgInput { in := healthy(); in.Rules = rules(10, 40); return in }, 1, 0},
		{"9 of 40 lagging", func() OrgInput { in := healthy(); in.Rules = rules(9, 40); return in }, 0, 9},
		{"2 of 4 lagging", func() OrgInput { in := healthy(); in.Rules = rules(2, 4); return in }, 1, 0},
		{"no leader, one rule", func() OrgInput {
			in := healthy()
			in.Rules = rules(0, 1)
			in.Leader = LeaderInput{Gap: 31 * time.Second}
			return in
		}, 1, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			k := kinds(Detect(c.in()))
			if k[core.PipelineEvaluationStalled] != c.stalled || k[core.PipelineRuleNotEvaluating] != c.notEvaling {
				t.Errorf("findings %v, want %d evaluation_stalled and %d rule_not_evaluating", k, c.stalled, c.notEvaling)
			}
		})
	}
}

// TestDetectDispatchStalled (plan #577 review r4 #6): only a capable stamp of the current
// leader's token is judged, and only while the outbox is healthy.
func TestDetectDispatchStalled(t *testing.T) {
	yes, token, other := true, int64(7), int64(6)
	stamp := func(capable *bool, tok *int64, age time.Duration) OrgInput {
		in := healthy()
		in.Flush = FlushInput{Capable: capable, Token: tok, ProgressAt: t0.Add(-age)}
		return in
	}
	cases := []struct {
		name string
		in   OrgInput
		want map[core.PipelineKind]int
	}{
		{"capable, same token, 121 s", stamp(&yes, &token, 121*time.Second), map[core.PipelineKind]int{core.PipelineDispatchStalled: 1}},
		{"capable, same token, 119 s", stamp(&yes, &token, 119*time.Second), map[core.PipelineKind]int{}},
		{"capability NULL", stamp(nil, &token, 10*time.Minute), map[core.PipelineKind]int{}},
		{"capable, another token", stamp(&yes, &other, 10*time.Minute), map[core.PipelineKind]int{}},
		{"outbox 61 s", func() OrgInput {
			in := stamp(&yes, &token, 10*time.Minute)
			in.OutboxOldest = t0.Add(-61 * time.Second)
			return in
		}(), map[core.PipelineKind]int{core.PipelineOutboxStalled: 1}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := kinds(Detect(c.in))
			if fmt.Sprint(got) != fmt.Sprint(c.want) {
				t.Errorf("findings %v, want %v", got, c.want)
			}
		})
	}
}

// TestPendingMetaAlert (#633 §4.1): an organisation with a rate limit or an email digest is paged
// rate_limits_inactive (subject deployment) once the limits have been pending for 10 minutes, or
// at once when deactivated; host limits alone page the bootstrap organisation only; the alert
// resolves when the limits are active.
func TestPendingMetaAlert(t *testing.T) {
	key := Key{core.PipelineRateLimitsInactive, "deployment"}
	has := func(fs []Finding) (Finding, bool) {
		for _, f := range fs {
			if f.Key == key {
				return f, true
			}
		}
		return Finding{}, false
	}
	in := healthy()
	in.Bootstrap = false
	in.Limits = LimitsInput{State: "pending", Since: t0.Add(-9 * time.Minute), NonCapable: 1, Configured: true}
	if _, ok := has(Detect(in)); ok {
		t.Error("fired after 9 minutes pending")
	}
	in.Limits.Since = t0.Add(-10 * time.Minute)
	f, ok := has(Detect(in))
	if !ok || f.Detail["state"] != "pending" || f.Detail["nonCapableMembers"] != "1" {
		t.Fatalf("after 10 minutes pending: %+v %v, want firing with state pending, nonCapableMembers 1", f, ok)
	}
	rows := Reconcile(nil, Detect(in), t0)
	if len(rows) != 1 || rows[0].Key != key || rows[0].State != StateFiring {
		t.Fatalf("rows %+v, want one firing rate_limits_inactive", rows)
	}
	dea := in
	dea.Limits = LimitsInput{State: "deactivated", Since: t0, NonCapable: 1, Configured: true}
	if _, ok := has(Detect(dea)); !ok {
		t.Error("deactivated does not fire at once")
	}
	host := in
	host.Limits = LimitsInput{State: "pending", Since: t0.Add(-time.Hour), HostLimits: true}
	if _, ok := has(Detect(host)); ok {
		t.Error("host limits alone fire in a non-bootstrap organisation")
	}
	host.Bootstrap = true
	if _, ok := has(Detect(host)); !ok {
		t.Error("host limits alone do not fire in the bootstrap organisation")
	}
	none := in
	none.Limits.Configured = false
	if _, ok := has(Detect(none)); ok {
		t.Error("fired without any limit configured")
	}
	act := in
	act.Limits = LimitsInput{State: "active", Since: t0, Configured: true}
	res := Reconcile(rows, Detect(act), t0.Add(time.Minute))
	if len(res) != 1 || res[0].State != StateResolved {
		t.Errorf("rows when active %+v, want the alert resolved", res)
	}
}
