package dispatch

import (
	"encoding/hex"
	"maps"
	"net/url"
	"strings"

	"github.com/google/uuid"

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
// episodes as firing alerts, then, with sendResolved, the resolved ones.
func buildNotification(r ruleInfo, d Decision, win Window, sendResolved bool, publicURL string) notify.Notification {
	n := notify.Notification{V: 1, GroupKey: GroupKey(r.ID), Status: d.Status, RouteID: routeID, Reason: d.Reason,
		RoutePath: []string{routeID}, GroupLabels: map[string]string{"alertname": r.Title}}
	gen := ""
	if publicURL != "" {
		gen = strings.TrimRight(publicURL, "/") + "/alerting/rules/" + url.PathEscape(r.UID)
	}
	add := func(e Episode, status string) {
		a := notify.Alert{Status: status, Labels: alertLabels(r, e), Annotations: maps.Clone(r.Annotations), StartsAt: e.Start.UTC(),
			GeneratorURL: gen, Fingerprint: hex.EncodeToString(e.Key[16:]), RuleID: r.ID}
		if a.Annotations == nil {
			a.Annotations = map[string]string{}
		}
		if status == "resolved" && e.End != nil {
			end := e.End.UTC()
			a.EndsAt = &end
		}
		n.Alerts = append(n.Alerts, a)
	}
	for _, e := range win.Active {
		add(e, "firing")
	}
	if sendResolved {
		for _, e := range win.Resolved {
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
	out := maps.Clone(e.Labels)
	if out == nil {
		out = map[string]string{}
	}
	if _, ok := out["severity"]; !ok && r.Severity != "" {
		out["severity"] = r.Severity
	}
	out["alertname"] = r.Title
	out["pulsus_rule_uid"] = r.UID
	out["alertstate"] = "firing"
	out["pulsus_state"] = e.State
	return out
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
