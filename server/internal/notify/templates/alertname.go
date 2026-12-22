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
// When the lead is new to the receiver and another titled alert is not (#783), " (new)" follows its
// name, unless a known alert that fires has the same name: the name alone then says nothing new. A
// group by alertname never says it.
//
// The name passes the policy under its label's key before it is cut (T16-019).
func alertName(n *model.Notification, p redact.Policy) (string, error) {
	name, more, isNew := n.GroupLabels[model.AlertNameLabel], 0, false
	if strings.TrimSpace(name) == "" {
		name, more, isNew = leadName(n.Alerts)
	}
	if name == "" {
		return "", nil
	}
	name, err := p.Apply(model.AlertNameLabel, name)
	if err != nil {
		return "", redact.ErrPolicy
	}
	name = Truncate(name, maxAlertName)
	if isNew {
		name += " (new)"
	}
	if more > 0 {
		name += " + " + strconv.Itoa(more) + " more"
	}
	return name, nil
}

// leadName is the lead alert's name, how many other names the titled alerts have (blank names are left
// out), and whether the title says that the lead is new.
func leadName(alerts []model.Alert) (name string, more int, isNew bool) {
	i := model.LeadAlert(alerts)
	if i < 0 {
		return "", 0, false
	}
	lead, titled, names, known := &alerts[i], model.Titled(alerts), map[string]struct{}{}, false
	name, isNew = lead.RuleName(), lead.New
	for i := range alerts {
		if !titled(&alerts[i]) {
			continue
		}
		n := alerts[i].RuleName()
		if n != "" {
			names[n] = struct{}{}
		}
		if !alerts[i].New {
			known = true
			isNew = isNew && n != name
		}
	}
	return name, max(len(names)-1, 0), isNew && known
}
