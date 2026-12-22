package templates

import (
	"strconv"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// maxAlertName is the runes .AlertName keeps of a rule's name (as many as a rule's title may have):
// the count of the others, the severity and the test marker still fit in a title.
const maxAlertName = 200

// alertName is what a notification is named after (#776), the one rule for every kind's title. A
// group by alertname has one name, the group's: it stays when the rule is renamed while it fires.
// For any other group it is the rule's name when its alerts share one, else the lead's
// (model.LeadAlert) and " + N more", N counting the other names. A firing notification names the
// rules that fire, so one that is only listed as resolved is left out; one without a firing alert
// names them all: the resolved message of a group carries the members its last message listed as
// firing, with the same starts, so both have the same name. "" without any alert name.
//
// The name passes the policy under its label's key before it is cut (T16-019).
func alertName(n *model.Notification, p redact.Policy) (string, error) {
	name, more := n.GroupLabels[model.AlertNameLabel], 0
	if strings.TrimSpace(name) == "" {
		name, more = leadName(n.Alerts)
	}
	if name == "" {
		return "", nil
	}
	name, err := p.Apply(model.AlertNameLabel, name)
	if err != nil {
		return "", redact.ErrPolicy
	}
	name = Truncate(name, maxAlertName)
	if more > 0 {
		name += " + " + strconv.Itoa(more) + " more"
	}
	return name, nil
}

// leadName is the lead alert's name and how many other names the titled alerts have; blank names
// are left out.
func leadName(alerts []model.Alert) (string, int) {
	lead := model.LeadAlert(alerts)
	if lead < 0 {
		return "", 0
	}
	titled, names := model.Titled(alerts), map[string]struct{}{}
	for i := range alerts {
		if name := alerts[i].RuleName(); name != "" && titled(&alerts[i]) {
			names[name] = struct{}{}
		}
	}
	return alerts[lead].RuleName(), max(len(names)-1, 0)
}
