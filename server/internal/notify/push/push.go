// Package push is the Pulsus PWA push integration (kind "push", #662, ALR-055, T16 §4.9): one
// browser PushSubscription per integration, its endpoint and keys secrets. The body is rendered
// once per job into a PDP1 envelope over #630's push output (ADR-0074); each attempt encrypts it
// (RFC 8291) and posts it with a VAPID authorisation (RFC 8292) through the egress client.
package push

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "push"

// Options configure the notifier: AllowHTTP accepts http endpoints (egress.allow_http);
// PublicURL is server.public_url, the VAPID subject and the base of the push's link.
type Options struct {
	AllowHTTP bool
	PublicURL string
}

// Notifier is the push integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "push".
func (n *Notifier) Kind() string { return Kind }

// Caps: a push is sent for resolved notifications too; each is a new message.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// ComposesPush marks the notifier as a notify.PushComposer.
func (n *Notifier) ComposesPush() {}

var errStub = errors.New("push: not implemented")

// Validate checks the settings.
func (n *Notifier) Validate(raw json.RawMessage) error { return errStub }

// CheckShape reports members outside the settings' structure.
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError { return nil }

// SecretSlots lists the secret slots.
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) { return nil, errStub }

// SecretRefs maps each secret key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) { return nil, errStub }

// Render builds the envelope.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, _ redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{}, errStub
}

// Send posts the encrypted envelope.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errStub
}

// Update is Send.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// Gone reports whether status says the subscription is gone.
func (n *Notifier) Gone(status int) bool { return false }

// EndpointKey is the endpoint's secret key.
func (n *Notifier) EndpointKey() string { return "" }

// OrgSecrets is the organisation's VAPID key.
func (n *Notifier) OrgSecrets() []notify.OrgSecret { return nil }

// topicOf is the Topic of a job's attempts.
func topicOf(k [32]byte) string { return "" }

// urgencyOf is the Urgency header of an envelope under the urgency setting.
func urgencyOf(setting string, e Envelope) string { return "" }

// errBadBody is a stored body that is not a PDP1 envelope.
var errBadBody = errors.New("push: the stored body is not a push envelope")

// HostOf is the endpoint's host.
func (n *Notifier) HostOf(_ json.RawMessage, secrets map[string][]byte) string { return "" }
