// Package webhook is the generic webhook integration (kind "webhook", T16 §4.9, ALR-055): a
// v4-compatible JSON body rendered once per job, custom and secret headers, basic or bearer
// authentication, an HMAC-SHA256 signature, and the job's Idempotency-Key.
package webhook

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "webhook"

// Options configure the notifier: AllowHTTP accepts http URLs (egress.allow_http).
type Options struct {
	AllowHTTP bool
}

// Notifier is the webhook integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

var errStub = errors.New("webhook: not implemented")

// Kind is "webhook".
func (n *Notifier) Kind() string { return Kind }

// Caps: resolve messages only.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// Validate checks settings (§3.6).
func (n *Notifier) Validate(settings json.RawMessage) error { return nil }

// SecretRefs maps each secret key to its ref.
func (n *Notifier) SecretRefs(settings json.RawMessage) (map[string]uuid.UUID, error) {
	return nil, errStub
}

// Render builds the body.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) ([]byte, error) {
	return nil, errStub
}

// Send sends the stored body.
func (n *Notifier) Send(ctx context.Context, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errStub
}

// Update is Send: a webhook cannot update in place.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}
