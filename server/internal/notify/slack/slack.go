// Package slack is the Slack incoming-webhook integration (kind "slack", T16 §4.9, ALR-055,
// #574): one JSON body rendered once per job and posted to the secret webhook URL.
package slack

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is the integration kind.
const Kind = "slack"

// Options configure the notifier: AllowHTTP accepts http URLs (egress.allow_http).
type Options struct {
	AllowHTTP bool
}

// Notifier is the Slack integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "slack".
func (n *Notifier) Kind() string { return Kind }

// Caps: Slack sends resolved notifications; each is a new message.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// Validate checks the settings.
func (n *Notifier) Validate(raw json.RawMessage) error { return nil }

// CheckShape reports members outside the settings' structure.
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError { return nil }

// SecretSlots lists the secret slots.
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) { return nil, nil }

// SecretRefs maps each secret key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) { return nil, nil }

// Render builds the body once per job.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{}, nil
}

// Send posts the stored body.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, nil
}

// Update is Send.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// sections cuts the text into mrkdwn sections.
func sections(text string) []string { return nil }

// reasonOf is the receiver reason of a non-2xx answer's body.
func reasonOf(peek []byte, length int64, truncated bool) secrets.ReceiverReason { return "" }
