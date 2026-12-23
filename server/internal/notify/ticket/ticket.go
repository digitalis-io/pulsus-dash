// Package ticket is the flow of an integration that keeps one ticket per alert group at a receiver that
// makes the ticket's id itself (#757, ADR-0088): Jira now.
package ticket

import (
	"context"
	"encoding/json"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Body is the stored body (delivery_jobs.body, JSON).
type Body struct {
	Mark     string          `json:"mark"` // the group's mark, which the ticket carries: Mark
	Test     bool            `json:"test"`
	Resolved bool            `json:"resolved"`
	News     bool            `json:"news"`   // notify.HasNews
	Create   json.RawMessage `json:"create"` // the vendor's create request, complete
	Comment  string          `json:"comment"`
}

// Ticket is a ticket as its receiver names it. Done: it is closed there.
type Ticket struct {
	ID, Key string
	Done    bool
}

// API is one vendor's calls. A nil Ticket is a fact, never a guess: it needs proof that the sign-in is
// valid now, and without it the answer is an error.
type API interface {
	// SignedIn proves the sign-in, with at most one request a run; nil: valid.
	SignedIn(ctx context.Context) error
	// Find is the newest ticket that is not done and carries exactly mark; nil: there is none.
	Find(ctx context.Context, mark string) (*Ticket, error)
	// Get is the ticket id; nil: it does not exist.
	Get(ctx context.Context, id string) (*Ticket, error)
	Create(ctx context.Context, body []byte) (Ticket, error)
	Comment(ctx context.Context, id, text string) error
	// Close moves the ticket to its closed state, then comments.
	Close(ctx context.Context, t Ticket, comment string) error
}

// Mark is the mark of an incident key.
func Mark(incidentKey string) string { return "" }

// Run brings the group's ticket to the state of b.
func Run(ctx context.Context, api API, in notify.TicketSend, b Body) (store.TicketDone, error) {
	return store.TicketDone{}, nil
}
