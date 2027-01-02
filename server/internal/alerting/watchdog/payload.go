package watchdog

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"maps"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// MetaGroupKey is the group key, route id and route path of every meta notification: it is never
// a dispatcher group.
const MetaGroupKey = notify.MetaGroupKey

// MetaKey is the lane's seq-th key (plan #577 §3.6): SHA-256("pm1" ‖ org ‖ lineage ‖
// integration uid ‖ u64be(seq)). A job's idempotency key is notify.JobKey(MetaKey, index); the
// lineage's thread is the hex of its seq-1 key (first_key).
func MetaKey(org core.OrgID, lineage uuid.UUID, integrationUID string, seq int64) [32]byte {
	b := make([]byte, 0, 3+16+16+len(integrationUID)+8)
	b = append(b, "pm1"...)
	b = append(b, org[:]...)
	b = append(b, lineage[:]...)
	b = append(b, integrationUID...)
	b = binary.BigEndian.AppendUint64(b, uint64(seq)) //nolint:gosec // seq ≥ 1
	return sha256.Sum256(b)
}

// Fingerprint is 16 hex of SHA-256("pm1" ‖ kind ‖ subject).
func Fingerprint(k Key) string {
	h := sha256.Sum256([]byte("pm1" + string(k.Kind) + k.Subject))
	return hex.EncodeToString(h[:8])
}

// severity is a kind's severity label.
func severity(k core.PipelineKind) string {
	switch k {
	case core.PipelineNoLeader, core.PipelineEvaluationStalled, core.PipelineDispatchStalled:
		return "critical"
	}
	return "warning"
}

// memberLabels are a member's labels: alertname, pulsus_system, pulsus_meta, the subject's own
// labels, severity, and alertstate and pulsus_state firing (the state that ran, as the
// dispatcher labels resolved alerts).
func memberLabels(m Member) map[string]string {
	out := map[string]string{"alertname": "PipelineHealth", "pulsus_system": "meta", "pulsus_meta": string(m.Kind),
		"severity": severity(m.Kind), "alertstate": StateFiring, "pulsus_state": StateFiring}
	switch m.Kind {
	case core.PipelineRuleNotEvaluating:
		out["rule_uid"] = m.Detail["ruleUid"]
	case core.PipelineIntegrationFailing:
		cp, integ, _ := strings.Cut(m.Subject, "/")
		out["contact_point"], out["integration"] = cp, integ
	default:
		out["scope"] = m.Subject
	}
	return out
}

// BuildNotification is the meta notification of plan p (plan #577 §3.6): Notification v1 with the
// @meta group, no alert keys and no rule (claimable by any worker, never pause-checked).
// thread is the lane's first key; msgDomain the Message-ID domain.
func BuildNotification(p LanePlan, thread []byte, msgDomain string) notify.Notification {
	n := notify.Notification{V: 1, GroupKey: MetaGroupKey, Status: p.Status, RouteID: MetaGroupKey, Reason: p.Reason,
		RoutePath: []string{MetaGroupKey}, GroupLabels: map[string]string{"alertname": "PipelineHealth"},
		Thread: hex.EncodeToString(thread), MsgDomain: msgDomain}
	for _, m := range p.Members {
		ann := maps.Clone(m.Detail)
		if ann == nil {
			ann = map[string]string{}
		}
		ann["summary"] = summary(m)
		a := notify.Alert{Status: m.Status, Labels: memberLabels(m), Annotations: ann, StartsAt: m.Since.UTC(),
			Fingerprint: Fingerprint(m.Key), RuleID: uuid.Nil}
		if m.Status == StateResolved && m.ResolvedAt != nil {
			end := m.ResolvedAt.UTC()
			a.EndsAt = &end
		}
		n.Alerts = append(n.Alerts, a)
	}
	n.CommonLabels = common(n.Alerts, func(a notify.Alert) map[string]string { return a.Labels })
	n.CommonAnnotations = common(n.Alerts, func(a notify.Alert) map[string]string { return a.Annotations })
	if p.Left > 0 {
		n.CommonAnnotations["truncated"] = strconv.Itoa(p.Left)
	}
	return n
}

// summary is a member's one-line description.
func summary(m Member) string {
	switch m.Kind {
	case core.PipelineRuleNotEvaluating:
		return "rule " + m.Detail["ruleUid"] + " is not evaluating"
	case core.PipelineEvaluationStalled:
		return "rule evaluation is stalled"
	case core.PipelineNoLeader:
		return "no alerting leader"
	case core.PipelineOutboxStalled:
		return "the alert outbox is not being consumed"
	case core.PipelineDispatchStalled:
		return "the notification dispatcher is not flushing"
	case core.PipelineIntegrationFailing:
		return "contact point " + m.Detail["contactPoint"] + " failing"
	case core.PipelineRateLimitsInactive:
		return "notification rate limits are not enforced (" + m.Detail["state"] + ")"
	case core.PipelineAuditCopyBehind:
		return "the copy of the audit log isn't sent"
	}
	return string(m.Kind)
}

// common is the pairs every alert shares ({} for none).
func common(as []notify.Alert, of func(notify.Alert) map[string]string) map[string]string {
	out := map[string]string{}
	if len(as) == 0 {
		return out
	}
	for k, v := range of(as[0]) {
		shared := true
		for _, a := range as[1:] {
			if w, ok := of(a)[k]; !ok || w != v {
				shared = false
				break
			}
		}
		if shared {
			out[k] = v
		}
	}
	return out
}
