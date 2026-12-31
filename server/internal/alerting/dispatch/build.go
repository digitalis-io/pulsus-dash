package dispatch

import (
	"encoding/hex"
	"maps"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// The default route (#601 §3.4, until #575): one route, "default", one group per rule.
const routeID = "default"

// ruleInfo is what a payload needs of a group's rule: its head title, severity and annotations.
type ruleInfo struct {
	ID                   uuid.UUID
	UID, Title, Severity string
	Annotations          map[string]string
}

// buildNotification is the delivery payload (notify.Notification v1) of a decision: the active
// episodes as firing alerts, then, with sendResolved, the resolved ones. Each alert carries its
// episode's 24-byte key (rule id ‖ labels_hash) as hex: the worker records the alerts a frozen
// body carries by it (#576); no integration emits it. eps are the group's episodes, from which a
// firing alert takes the start of its run (#783).
func buildNotification(r ruleInfo, d Decision, win Window, eps []Episode, sendResolved bool, publicURL string) notify.Notification {
	return buildPayload(payloadHead{groupKey: GroupKey(r.ID), routeID: routeID, routePath: []string{routeID},
		groupLabels: map[string]string{"alertname": r.Title}, eps: eps}, d, win.Active, win.Resolved, sendResolved, publicURL,
		func(Episode) ruleInfo { return r }, legacyFingerprint)
}

// legacyFingerprint is the interim route's wire fingerprint: 16 hex of the labels hash.
func legacyFingerprint(e Episode) string { return hex.EncodeToString(e.Key[16:]) }

// routedFingerprint is a routed group's wire fingerprint (N6): rule and labels hash.
func routedFingerprint(e Episode) string {
	var lh [8]byte
	copy(lh[:], e.Key[16:])
	return policy.Fingerprint(ruleOf(e.Key), lh)
}

// payloadHead is a payload's group fields.
type payloadHead struct {
	groupKey, routeID string
	routePath         []string
	groupLabels       map[string]string
	eps               []Episode // every episode of the group, for the start of an alert's run (#783)
}

// runStart is the start of e's run (#783): while an episode of eps with e's key ends exactly where the
// run starts (a change between firing, NoData and Error leaves no gap, a resolve leaves at least one
// evaluation), the run starts at that episode's start.
func runStart(eps []Episode, e Episode) time.Time {
	start := e.Start
	for found := true; found; {
		found = false
		for i := range eps {
			// An empty episode (it ends where it starts) goes no further back.
			if p := &eps[i]; p.End != nil && p.End.Equal(start) && p.Start.Before(start) && p.Key == e.Key {
				start, found = p.Start, true
				break
			}
		}
	}
	return start
}

// buildPayload is the delivery payload of a decision: firing as firing alerts, then, with
// sendResolved, resolved; each alert from its rule (infoOf) with its fingerprint (fp).
func buildPayload(h payloadHead, d Decision, firing, resolved []Episode, sendResolved bool, publicURL string, infoOf func(Episode) ruleInfo,
	fp func(Episode) string) notify.Notification {
	n := notify.Notification{V: 1, GroupKey: h.groupKey, Status: d.Status, RouteID: h.routeID, Reason: d.Reason,
		RoutePath: h.routePath, GroupLabels: h.groupLabels}
	add := func(e Episode, status string) {
		r := infoOf(e)
		gen := ""
		if publicURL != "" {
			gen = strings.TrimRight(publicURL, "/") + "/alerting/rules/" + url.PathEscape(r.UID)
		}
		a := notify.Alert{Status: status, Labels: alertLabels(r, e), Annotations: maps.Clone(r.Annotations), StartsAt: e.Start.UTC(),
			GeneratorURL: gen, Fingerprint: fp(e), RuleID: r.ID, Key: hex.EncodeToString(e.Key[:])}
		if a.Annotations == nil {
			a.Annotations = map[string]string{}
		}
		if status == "firing" {
			a.UnmutedAt = e.UnmutedAt
			if start := runStart(h.eps, e); start.Before(e.Start) {
				start = start.UTC()
				a.RunStart = &start
			}
		}
		if status == "resolved" && e.End != nil {
			end := e.End.UTC()
			a.EndsAt = &end
		}
		n.Alerts = append(n.Alerts, a)
	}
	for _, e := range firing {
		add(e, "firing")
	}
	if sendResolved {
		for _, e := range resolved {
			add(e, "resolved")
		}
	}
	n.CommonLabels = common(n.Alerts, func(a notify.Alert) map[string]string { return a.Labels })
	n.CommonAnnotations = common(n.Alerts, func(a notify.Alert) map[string]string { return a.Annotations })
	return n
}

// alertLabels are the episode's labels plus alertname, pulsus_rule_uid, alertstate=firing and
// pulsus_state (these override, as the ALERTS series of T16 §4.7), and severity unless set.
func alertLabels(r ruleInfo, e Episode) map[string]string {
	return policy.RoutingLabels(e.Labels, r.UID, r.Title, r.Severity, e.State)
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
