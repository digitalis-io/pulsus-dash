package notify

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Ticketed is implemented by a notifier whose receiver makes the ticket's id (Jira, #757, ADR-0088):
// the worker keeps each alert group's ticket in notify_tickets, under its incident key and
// TicketPlace, the site that its ids belong to, so an id is never used on another site.
type Ticketed interface {
	Ordered
	IncidentKeyed
	TicketPlace(settings json.RawMessage) string
}

// isTicketed reports whether nt keeps tickets.
func isTicketed(nt Notifier) bool {
	_, ok := nt.(Ticketed)
	return ok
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

// HasNews reports whether the firing message n tells of an alert that its receiver was not told about, once
// markNew has run. Where the history marks the alerts, only a mark counts, which for these kinds
// means new to the group's ticket: the reason new_alerts also stands
// for a change between firing, NoData and Error, which is no new alert (#783). When the history could not be
// read, a message with a firing alert is news: its new alert may be told by no other. A message that is never
// marked (the watchdog's, or one with an alert without its key) goes by its reason.
func HasNews(n *Notification) bool {
	switch {
	case n.Status == "resolved":
		return false
	case n.MarksFailed:
		return slices.ContainsFunc(n.Alerts, func(a Alert) bool { return a.Status == "firing" && a.HeldRuleID == nil })
	case !marked(n):
		return n.Reason == "first" || n.Reason == "new_alerts"
	}
	return slices.ContainsFunc(n.Alerts, func(a Alert) bool { return a.New })
}

// ticketKey is the notify_tickets key of an incident at a place: SHA-256("pulsus-dash ticket v1\0" ‖ contact
// point ‖ incident key ‖ 0 ‖ place).
func ticketKey(cp uuid.UUID, incidentKey, place string) []byte {
	h := sha256.New()
	h.Write([]byte("pulsus-dash ticket v1\x00"))
	h.Write(cp[:])
	h.Write([]byte(incidentKey))
	h.Write([]byte{0})
	h.Write([]byte(place))
	return h.Sum(nil)
}

// ReasonTicketOpen is the stored reason of a test that made its ticket and then failed (#757): the ticket is
// still open there. The worker decides it, never a receiver.
const ReasonTicketOpen = "ticket_open"

// ticketRun is a job's ticket at its mark (ADR-0088): its key in notify_tickets (nil: the kind keeps none, or
// a test), create_at before and after the mark, and what the send is told.
type ticketRun struct {
	key        []byte
	was, stamp *time.Time
	send       TicketSend
}

// ticketMark reads the job's ticket in the mark's transaction, under the job's lock and then the ticket's, the
// order of the finalise too. wait > 0: a create may still be under way, or its answer was lost and the ticket
// may not show in a search yet, so nothing is sent for it that long. held is false when another worker has
// the job.
func (r *job) ticketMark(ctx context.Context, tx *store.OrgTx) (wait time.Duration, held bool, err error) {
	if held, err = tx.LockClaimedJob(ctx, r.j.ID, r.j.ClaimToken); err != nil || !held {
		return 0, held, err
	}
	t, err := tx.TicketForMark(ctx, r.ticket.key)
	if err != nil {
		return 0, true, err
	}
	r.ticket.was, r.ticket.stamp = t.CreateAt, t.CreateAt
	r.ticket.send = TicketSend{ID: t.ID, Key: t.Key, Search: t.CreateAt != nil}
	if t.CreateAt != nil {
		wait = max(t.CreateAt.Add(r.ticketSettle()).Sub(t.Now), 0)
	}
	return wait, true, nil
}

// stampTicket stamps the ticket after the mark, before COMMIT, when the send may make one: a firing message
// of a group without a ticket, or with news, whose ticket may turn out to be closed.
func (r *job) stampTicket(ctx context.Context, tx *store.OrgTx) error {
	if r.n.Status == "resolved" || r.ticket.send.ID != "" && !HasNews(&r.n) {
		return nil
	}
	at, err := tx.StampTicket(ctx, r.ticket.key, r.j.ContactPointID, r.integ.UID)
	r.ticket.stamp = &at
	return err
}

// ticketSettle is how long a create without an answer holds its ticket's messages.
func (r *job) ticketSettle() time.Duration {
	if r.w.o.ticketSettle > 0 {
		return r.w.o.ticketSettle
	}
	return ticketSettleDefault
}
