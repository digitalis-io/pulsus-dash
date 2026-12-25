// Package ticket is the flow of an integration that keeps one ticket per alert group at a receiver that
// makes the ticket's id itself (#757, ADR-0088): Jira now.
package ticket

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"syscall"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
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

// Mark is the mark of an incident key: what the group's ticket carries, so that a lost one is found.
func Mark(incidentKey string) string { return "pulsus-" + incidentKey[:min(len(incidentKey), 32)] }

// Run brings the group's ticket to the state of b (ADR-0088). It first looks for a create that an earlier
// send may have made (in.Search); it makes a ticket only for a group without one, or for a new alert of a
// group whose ticket is closed or gone. The error is that of the call that decided; what was learnt is
// returned with it.
func Run(ctx context.Context, api API, in notify.TicketSend, b Body) (store.TicketDone, error) {
	started := time.Now()
	out := store.TicketDone{Create: store.CreateSettled}
	id := in.ID
	if in.Search {
		t, err := api.Find(ctx, b.Mark)
		if err != nil {
			// Nothing is known of the earlier create, and none is sent.
			return store.TicketDone{Create: store.CreateUnsearched}, err
		}
		if t != nil {
			id, out.ID, out.Key = t.ID, t.ID, t.Key
		}
	}
	create := func() error {
		if d, ok := ctx.Deadline(); ok && time.Until(d) < d.Sub(started)/2 {
			return context.DeadlineExceeded // not sent: its answer might not come in time
		}
		t, err := api.Create(ctx, b.Create)
		if err == nil && t.ID == "" {
			err = io.ErrUnexpectedEOF
		}
		if err == nil {
			out.ID, out.Key = t.ID, t.Key
			return nil
		}
		if !settled(err) {
			out.Create = store.CreateUnknown
		}
		// These also answer a caller who is not signed in: which one it was decides what is said.
		var hs *secrets.HTTPStatus
		if errors.As(err, &hs) && (hs.Code == http.StatusBadRequest || hs.Code == http.StatusForbidden || hs.Code == http.StatusNotFound) {
			if perr := api.SignedIn(ctx); perr != nil {
				return perr
			}
		}
		return err
	}
	if b.Test {
		if err := api.SignedIn(ctx); err != nil {
			return out, err
		}
		if err := create(); err != nil {
			return out, err
		}
		err := api.Close(ctx, Ticket{ID: out.ID, Key: out.Key}, b.Comment)
		out.Closed = err == nil
		return out, err
	}
	var t *Ticket
	if id != "" {
		var err error
		if t, err = api.Get(ctx, id); err != nil {
			return out, err
		}
	}
	open := t != nil && !t.Done
	switch {
	case b.Resolved && open:
		if err := api.Close(ctx, *t, b.Comment); err != nil {
			return out, err
		}
		out.Closed = true
	case b.Resolved:
		out.Closed = true // none was made, or a person closed or deleted it
	case open && b.News:
		return out, api.Comment(ctx, id, b.Comment)
	case !open && (id == "" || b.News):
		return out, create()
	}
	return out, nil
}

// settled reports whether a failed create certainly made no ticket: the egress policy refused it, it never
// reached the receiver, or the receiver refused it (300 to 499 but 408).
func settled(err error) bool {
	var hs *secrets.HTTPStatus
	if errors.As(err, &hs) {
		return hs.Code >= 300 && hs.Code <= 499 && hs.Code != http.StatusRequestTimeout
	}
	var rf secrets.Refuser
	var dns *net.DNSError
	return errors.As(err, &rf) || errors.As(err, &dns) || errors.Is(err, syscall.ECONNREFUSED)
}
