package notify

import "github.com/digitalis-io/pulsus-dash/server/internal/notify/model"

// leadFirst is the order nt's body lists the alerts in (#776, #783): the lead (model.LeadAlert), which
// the title names, then the other new alerts, then the rest, each as they were, so a list that shows
// only its first alerts always shows what the message is sent for. A notifier that selects its alerts
// (AlertSelector: the webhook) keeps its own order, which its receivers may rely on, and so does a
// notification of the pipeline watchdog (groupKey MetaGroupKey), which lists its undelivered findings
// first and has one name for all. alerts is not changed.
func leadFirst(nt Notifier, groupKey string, alerts []Alert) []Alert {
	if _, ok := nt.(AlertSelector); ok || groupKey == MetaGroupKey {
		return alerts
	}
	lead := model.LeadAlert(alerts)
	if lead < 0 {
		return alerts
	}
	out := make([]Alert, 0, len(alerts))
	out = append(out, alerts[lead])
	for _, isNew := range []bool{true, false} {
		for i := range alerts {
			if i != lead && alerts[i].New == isNew {
				out = append(out, alerts[i])
			}
		}
	}
	return out
}
