package model

import "strings"

// AlertNameLabel is the label that holds a rule's name.
const AlertNameLabel = "alertname"

// RuleName is the alert's rule name; "" when it is absent or only white space.
func (a *Alert) RuleName() string {
	if n := a.Labels[AlertNameLabel]; strings.TrimSpace(n) != "" {
		return n
	}
	return ""
}

// Titled are the alerts a notification is named after (#776): the firing ones, or all of them when
// none fires.
func Titled(alerts []Alert) func(*Alert) bool {
	for i := range alerts {
		if alerts[i].Status == "firing" {
			return func(a *Alert) bool { return a.Status == "firing" }
		}
	}
	return func(*Alert) bool { return true }
}

// LeadAlert is the index of the alert a notification is named after (#776): of the Titled ones, one
// whose rule is not paused before a held one (HeldRuleID: carried as firing, never what the message
// is sent for), then one with a name before one without, then a new one (New, #783) before one the
// receiver knows, then the one that started first, ties by name, then by fingerprint; −1 without
// alerts. The title, the push's link and the first place in a message's list all take it from here.
func LeadAlert(alerts []Alert) int {
	titled, lead := Titled(alerts), -1
	for i := range alerts {
		if titled(&alerts[i]) && (lead < 0 || leads(&alerts[i], &alerts[lead])) {
			lead = i
		}
	}
	return lead
}

// leads reports whether a comes before b as the lead.
func leads(a, b *Alert) bool {
	an, bn := a.RuleName(), b.RuleName()
	switch {
	case (a.HeldRuleID == nil) != (b.HeldRuleID == nil):
		return a.HeldRuleID == nil
	case (an == "") != (bn == ""):
		return an != ""
	case a.New != b.New:
		return a.New
	case !a.StartsAt.Equal(b.StartsAt):
		return a.StartsAt.Before(b.StartsAt)
	case an != bn:
		return an < bn
	}
	return a.Fingerprint < b.Fingerprint
}
