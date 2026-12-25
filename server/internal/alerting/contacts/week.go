package contacts

import (
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// week is the last 7 days of a contact point (#765): the totals and the newest failure over every
// integration it had, and each current integration's own, marked while it is enabled and its last
// message failed. A failure of another kind under the uid is not the integration's own.
func week(rec store.WeekRecord, current []core.ContactPointIntegration) core.DeliveryWeek {
	out := core.DeliveryWeek{Since: rec.Since, Integrations: make([]core.IntegrationWeek, 0, len(current))}
	for _, n := range rec.Counts {
		out.Sent += n[0]
		out.Failed += n[1]
	}
	last := make(map[string]*core.DeliveryFailure, len(rec.Failures))
	marked := make(map[string]bool, len(rec.Failures))
	for _, f := range rec.Failures {
		class := f.Class
		if class == "" {
			class = "unknown"
		}
		d := &core.DeliveryFailure{At: f.At.UTC(), Integration: f.Integration, Kind: f.Kind, Class: class, Status: f.Status, Reason: failureReason(class, f.Reason)}
		if class == string(secrets.ClassHTTPStatus) {
			d.Reason, d.Field = ticketReason(f.Reason)
		}
		last[f.Integration], marked[f.Integration] = d, f.Marked
		if out.LastFailure == nil || d.At.After(out.LastFailure.At) {
			out.LastFailure = d
		}
	}
	for _, i := range current {
		n := rec.Counts[i.UID]
		w := core.IntegrationWeek{UID: i.UID, Sent: n[0], Failed: n[1]}
		if f := last[i.UID]; f != nil && f.Kind == i.Kind {
			w.LastFailed, w.LastFailure = marked[i.UID] && !i.Disabled, f
		}
		out.Integrations = append(out.Integrations, w)
	}
	return out
}

// failureReason is a stored failure's reason as the API's token; an HTTP status's is ticketReason's. A token request's own reason is left
// out, as in a test's answer.
func failureReason(class, stored string) string {
	switch class {
	case "not_sent":
		return notify.UnsentReason(stored)
	case string(secrets.ClassInternal):
		return egressReason(class, stored)
	case "unknown":
		return "outcome_unknown"
	}
	return ""
}
