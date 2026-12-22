package dispatch

import (
	"encoding/binary"
	"maps"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// PreviewAlert is one backtested firing of the notification preview (#709): the rule (a saved
// head or a draft: its id, uid, title, severity and annotations), the series' own labels (its
// labels hash, as the evaluator keys it), its labels as the evaluator stores them (the series
// with the rule's labels), and its start.
type PreviewAlert struct {
	RuleID                      uuid.UUID
	RuleUID, Title, Severity    string
	Annotations, Series, Labels map[string]string
	Start                       time.Time
}

// PreviewNotification is the payload the dispatcher would build for a's first notification
// (status firing, reason first) through the match m: m's group key, route and group labels with
// the routed fingerprint, or with m nil the interim route's group of the rule (version 0) with
// its fingerprint. buildPayload builds it, so it never drifts from a flush.
func PreviewNotification(a PreviewAlert, m *policy.SimMatch, publicURL string) notify.Notification {
	var lh [8]byte
	ls := make([]keyhash.Label, 0, len(a.Series))
	for k, v := range a.Series {
		ls = append(ls, keyhash.Label{Name: k, Value: v})
	}
	binary.BigEndian.PutUint64(lh[:], keyhash.Labels(ls))
	var key [24]byte
	copy(key[:16], a.RuleID[:])
	copy(key[16:], lh[:])
	e := Episode{Member: Member{Key: key, State: "firing", Start: pgTime(a.Start)}, Labels: maps.Clone(a.Labels)}
	info := ruleInfo{ID: a.RuleID, UID: a.RuleUID, Title: a.Title, Severity: a.Severity, Annotations: a.Annotations}
	dec := Decision{Send: true, Reason: "first", Status: "firing"}
	var n notify.Notification
	if m == nil {
		n = buildNotification(info, dec, Window{Active: []Episode{e}}, nil, false, publicURL)
	} else {
		h := payloadHead{routeID: m.RouteID, routePath: m.RoutePath, groupLabels: maps.Clone(m.GroupLabels)}
		if m.GroupKey != nil {
			h.groupKey = *m.GroupKey
		}
		if h.groupLabels == nil {
			h.groupLabels = map[string]string{}
		}
		n = buildPayload(h, dec, []Episode{e}, nil, false, publicURL, func(Episode) ruleInfo { return info }, routedFingerprint)
	}
	check := []uuid.UUID{a.RuleID}
	n.PauseCheckRules = &check
	return n
}
