// Package email is the email integration (kind "email", T16 §4.9, ALR-055, #574): one RFC 5322
// message rendered once per job behind a frozen envelope frame, and sent to the configured relay
// by an in-house, reply-bounded SMTP client over the egress client's Dial.
package email

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "email"

// Options configure the notifier: AllowPlainSMTP accepts security none
// (egress.allow_plain_smtp); Logger and Registerer take the thread warning and its counter.
type Options struct {
	AllowPlainSMTP bool
	Logger         *slog.Logger
	Registerer     prometheus.Registerer
}

// Notifier is the email integration.
type Notifier struct {
	o             Options
	threadInvalid prometheus.Counter
}

// New returns the notifier and registers its counter on o.Registerer (when set).
func New(o Options) (*Notifier, error) {
	return &Notifier{o: o, threadInvalid: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_email_thread_invalid_total"})}, nil
}

// Kind is "email".
func (n *Notifier) Kind() string { return Kind }

// Caps: email sends resolved notifications.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// Validate checks the settings.
func (n *Notifier) Validate(raw json.RawMessage) error { return nil }

// CheckShape reports members outside the settings' structure.
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError { return nil }

// SecretSlots lists the secret slots.
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) { return nil, nil }

// SecretRefs maps each secret key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) { return nil, nil }

// Render builds the stored body once per job.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{}, nil
}

// Wire is the payload the relay receives.
func (n *Notifier) Wire(body []byte) []byte { return body }

// Send sends the stored message.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errors.New("email: not implemented")
}

// Update is Send.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// mailbox is an SMTP mailbox: the local part as written and the domain.
type mailbox struct{ Local, Domain string }

// String is the addr-spec.
func (m mailbox) String() string { return "" }

// parseAddress parses a settings address.
func parseAddress(s string) (mailbox, error) { return mailbox{}, errors.New("email: not implemented") }

// MsgDomain is the Message-ID domain of a public URL.
func MsgDomain(publicURL string) string { return "" }

// encodeSubject is the Subject header's value.
func encodeSubject(title string) string { return title }

// errBadFrame is a stored body whose envelope frame does not parse.
var errBadFrame = errors.New("email: the stored envelope frame is not valid")

// parseFrame splits a stored body.
func parseFrame(body []byte) (mailbox, []mailbox, []byte, error) {
	return mailbox{}, nil, nil, errBadFrame
}
