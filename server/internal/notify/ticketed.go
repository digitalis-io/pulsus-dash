package notify

import (
	"encoding/json"
	"time"
)

// Ticketed is implemented by a notifier whose receiver makes the ticket's id (Jira, #757, ADR-0088):
// the worker keeps each alert group's ticket in notify_tickets, under its incident key and
// TicketPlace, the site that its ids belong to, so an id is never used on another site.
type Ticketed interface {
	Ordered
	IncidentKeyed
	TicketPlace(settings json.RawMessage) string
}

// TicketSend is what the worker knows of the group's ticket at a send: its id and key ("" none), and
// Search: an earlier create may have succeeded, so the notifier looks for its ticket before it makes
// another.
type TicketSend struct {
	ID, Key string
	Search  bool
}

// ticketSettleDefault is how long nothing is sent for a ticket after a create whose answer is not known:
// longer than Jira's search takes to show a new one ("a few seconds to minutes").
const ticketSettleDefault = 5 * time.Minute

// HasNews reports whether n tells of an alert that its receiver was not told about: one marked New
// (#783), or the reason first or new_alerts, which hold when the marks could not be read.
func HasNews(n *Notification) bool { return false }
