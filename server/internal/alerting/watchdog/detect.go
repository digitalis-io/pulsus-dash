package watchdog

import (
	"cmp"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The subjects of the organisation- and deployment-wide kinds.
const (
	subjectOrg        = "org"
	subjectDeployment = "deployment"
)

// lagRef is a rule's reference time: the newest of its last completed tick, its first version's
// creation and its last resume (zero: none).
func lagRef(r RuleInput) time.Time {
	ref := r.LastEvalAt
	for _, t := range []time.Time{r.CreatedAt, r.ResumedAt} {
		if t.After(ref) {
			ref = t
		}
	}
	return ref
}

// lagging reports whether a live, unpaused rule went more than LagIntervals intervals without a
// completed tick.
func lagging(r RuleInput, now time.Time) bool {
	ref := lagRef(r)
	return !r.Paused && r.Interval > 0 && !ref.IsZero() && now.Sub(ref) > LagIntervals*r.Interval
}

func stamp(t time.Time) string {
	if t.IsZero() {
		return "never"
	}
	return t.UTC().Format(time.RFC3339)
}

func seconds(d time.Duration) string { return strconv.FormatInt(int64(d/time.Second), 10) }

// Detect finds the organisation's pipeline conditions at in.Now (plan #577 §4.1). It is pure.
func Detect(in OrgInput) []Finding {
	now := in.Now
	var out []Finding
	leaderMissing := !in.Leader.Live && in.Leader.Gap > NoLeaderAfter

	// Evaluation: rules not evaluating, collapsed into evaluation_stalled for a storm or a missing
	// leader. evaluation_stalled holds until no rule lags and the leader is live.
	live := 0
	var lag []RuleInput
	for _, r := range in.Rules {
		if r.Paused {
			continue
		}
		live++
		if lagging(r, now) {
			lag = append(lag, r)
		}
	}
	stalled := len(lag) >= CollapseRules || (live >= CollapseMinRules && 2*len(lag) >= live) || (leaderMissing && live > 0)
	if !stalled && in.Firing[Key{core.PipelineEvaluationStalled, subjectOrg}] && (len(lag) > 0 || (!in.Leader.Live && live > 0)) {
		stalled = true
	}
	if stalled {
		out = append(out, Finding{Key: Key{core.PipelineEvaluationStalled, subjectOrg},
			Detail: map[string]string{"lagging": strconv.Itoa(len(lag)), "rules": strconv.Itoa(live)}})
	} else {
		for _, r := range lag {
			out = append(out, Finding{Key: Key{core.PipelineRuleNotEvaluating, r.ID.String()}, Detail: map[string]string{
				"ruleUid": r.UID, "intervalSeconds": seconds(r.Interval), "lastEvalAt": stamp(r.LastEvalAt)}})
		}
	}

	// The leader: the bootstrap organisation only.
	if in.Bootstrap && leaderMissing {
		out = append(out, Finding{Key: Key{core.PipelineNoLeader, subjectDeployment}, Detail: map[string]string{"gapSeconds": seconds(in.Leader.Gap)}})
	}

	// The outbox and the dispatcher: judged only with delivery on and a live leader. The progress
	// stamp only when the outbox is healthy, the stamp capable and of the current leader's term.
	if in.DeliveryEnabled && in.Leader.Live {
		outboxStalled := !in.OutboxOldest.IsZero() && now.Sub(in.OutboxOldest) > OutboxAfter
		if outboxStalled {
			out = append(out, Finding{Key: Key{core.PipelineOutboxStalled, subjectOrg},
				Detail: map[string]string{"oldestAgeSeconds": seconds(now.Sub(in.OutboxOldest))}})
		}
		f := in.Flush
		if !outboxStalled && f.Capable != nil && *f.Capable && f.Token != nil && *f.Token == in.Leader.Token && !f.ProgressAt.IsZero() &&
			now.Sub(f.ProgressAt) > FlushStale {
			out = append(out, Finding{Key: Key{core.PipelineDispatchStalled, subjectOrg},
				Detail: map[string]string{"progressAgeSeconds": seconds(now.Sub(f.ProgressAt))}})
		}
	}

	// Rate limits (#633 §4.1): configured but not enforced: deactivated, or pending an upgrade for
	// LimitsPendingAfter. An organisation with a rate limit or an email digest, and the bootstrap
	// organisation for host limits.
	if l := in.Limits; (l.Configured || (in.Bootstrap && l.HostLimits)) &&
		(l.State == "deactivated" || (l.State == "pending" && !l.Since.IsZero() && now.Sub(l.Since) >= LimitsPendingAfter)) {
		out = append(out, Finding{Key: Key{core.PipelineRateLimitsInactive, subjectDeployment}, Detail: map[string]string{
			"state": l.State, "nonCapableMembers": strconv.FormatInt(l.NonCapable, 10)}})
	}

	// The copy of the audit log (ENT-019): one that stands still looks like a quiet night. Old entries may be on their way, so it must be seen to stand; a server that hasn't looked for long leaves the
	// warning of another as it is.
	if c := in.Copy; !c.Since.IsZero() && now.Sub(c.Since) > AuditCopyAfter && (c.Stands || (!c.Moved && in.Firing[Key{core.PipelineAuditCopyBehind, subjectOrg}])) {
		out = append(out, Finding{Key: Key{core.PipelineAuditCopyBehind, subjectOrg}, Detail: map[string]string{"since": stamp(c.Since), "reason": cmp.Or(string(c.Why), "unknown")}})
	}

	// Integrations: the T16-017 verdict on every enabled integration of a live contact point.
	for _, i := range in.Integrations {
		failing, why := core.IntegrationVerdict(i.Consecutive, i.Outcomes, now)
		if !failing {
			continue
		}
		delivered, total := 0, 0
		for _, o := range i.Outcomes {
			if o.At.After(now.Add(-core.IntegrationWindow)) {
				total++
				if o.Delivered {
					delivered++
				}
			}
		}
		out = append(out, Finding{Key: Key{core.PipelineIntegrationFailing, i.ContactPointUID + "/" + i.IntegrationUID}, Detail: map[string]string{
			"why": why, "contactPoint": i.ContactPointName, "consecutiveFailures": strconv.FormatInt(i.Consecutive, 10),
			"delivered15m": strconv.Itoa(delivered), "outcomes15m": strconv.Itoa(total)}})
	}
	return out
}

// Reconcile applies findings to the organisation's alert rows at now and returns the rows that
// changed. Each alert's current row is its newest episode. A new finding fires episode 1; a
// finding whose current episode resolved fires a new episode, so an earlier episode's owed
// resolution is kept beside it; a firing episode whose finding is gone resolves,
// integration_failing only once its verdict stayed false for ClearHold.
func Reconcile(rows []Row, found []Finding, now time.Time) []Row {
	cur := make(map[Key]Row, len(rows))
	for _, r := range rows {
		if c, ok := cur[r.Key]; !ok || r.Episode > c.Episode {
			cur[r.Key] = r
		}
	}
	seen := make(map[Key]bool, len(found))
	var out []Row
	for _, f := range found {
		seen[f.Key] = true
		r, ok := cur[f.Key]
		switch {
		case !ok:
			out = append(out, Row{Key: f.Key, Episode: 1, State: StateFiring, Since: now, Detail: f.Detail})
		case r.State == StateResolved:
			out = append(out, Row{Key: f.Key, Episode: r.Episode + 1, State: StateFiring, Since: now, Detail: f.Detail})
		case r.ClearSince != nil || !maps.Equal(r.Detail, f.Detail):
			r.ClearSince, r.Detail = nil, f.Detail
			out = append(out, r)
		}
	}
	for _, r := range cur {
		if seen[r.Key] || r.State != StateFiring {
			continue
		}
		at := now
		if r.Kind == core.PipelineIntegrationFailing {
			if r.ClearSince == nil {
				r.ClearSince = &at
				out = append(out, r)
				continue
			}
			if now.Sub(*r.ClearSince) < ClearHold {
				continue
			}
		}
		r.State, r.ResolvedAt, r.ClearSince = StateResolved, &at, nil
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b Row) int {
		return cmp.Or(strings.Compare(string(a.Kind), string(b.Kind)), strings.Compare(a.Subject, b.Subject), cmp.Compare(a.Episode, b.Episode))
	})
	return out
}
