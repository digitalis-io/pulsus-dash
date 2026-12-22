package templates

import (
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// alertNameLabel is the label that holds a rule's name; it is also the name's key in the policy.
const alertNameLabel = "alertname"

// maxAlertName is the runes .AlertName keeps of a rule's name: the count of the others, the
// severity and the test marker still fit in a title.
const maxAlertName = 160

// alertName is what a notification is named after (#776), the one rule for every kind's title: the
// rule's name when its alerts share one, else the lead's and " + N more", N counting the other
// names. A firing notification names the rules that fire, so one that is only listed as resolved is
// left out; one without a firing alert names them all. The earliest start leads, ties by name:
// the resolved message of a group carries the members its last message listed as firing, with the
// same starts, so both have the same name. Without any alert name it is the group's, or "".
//
// The name passes the policy under its label's key before it is cut (T16-019).
func alertName(n *model.Notification, p redact.Policy) (string, error) {
	name, more := leadName(n.Alerts, true)
	if name == "" {
		name, more = leadName(n.Alerts, false)
	}
	if name == "" {
		name = n.GroupLabels[alertNameLabel]
	}
	if strings.TrimSpace(name) == "" {
		return "", nil
	}
	name, err := p.Apply(alertNameLabel, name)
	if err != nil {
		return "", redact.ErrPolicy
	}
	name = Truncate(name, maxAlertName)
	if more > 0 {
		name += " + " + strconv.Itoa(more) + " more"
	}
	return name, nil
}

// leadName is the name of the earliest of the alerts (only the firing ones, when firing) and how
// many other names they have; blank names are left out.
func leadName(alerts []model.Alert, firing bool) (string, int) {
	lead, start := "", time.Time{}
	names := map[string]struct{}{}
	for i := range alerts {
		a := &alerts[i]
		name := a.Labels[alertNameLabel]
		if firing && a.Status != "firing" || strings.TrimSpace(name) == "" {
			continue
		}
		names[name] = struct{}{}
		if lead == "" || a.StartsAt.Before(start) || a.StartsAt.Equal(start) && name < lead {
			lead, start = name, a.StartsAt
		}
	}
	return lead, max(len(names)-1, 0)
}
