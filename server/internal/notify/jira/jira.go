// Package jira is the Jira ticket integration (kind "jira", T16 §4.9, ALR-055, #757).
package jira

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "jira"

// Options configure the notifier: AllowHTTP accepts http URLs (egress.allow_http).
type Options struct{ AllowHTTP bool }

// Notifier is the Jira integration.
type Notifier struct{ o Options }

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

func (n *Notifier) Kind() string                                             { return Kind }
func (n *Notifier) Ordered()                                                 {}
func (n *Notifier) IncidentKeyPrefix() string                                { return "" }
func (n *Notifier) Caps() notify.Caps                                        { return notify.Caps{} }
func (n *Notifier) CheckShape(json.RawMessage) []notify.FieldError           { return nil }
func (n *Notifier) Validate(json.RawMessage) error                           { return nil }
func (n *Notifier) TicketPlace(json.RawMessage) string                       { return "" }
func (n *Notifier) BindSecrets(_, _ map[string]any) []notify.FieldError      { return nil }
func (n *Notifier) SecretsBound(json.RawMessage) bool                        { return true }
func (n *Notifier) SecretSlots(json.RawMessage) ([]notify.SecretSlot, error) { return nil, nil }
func (n *Notifier) SecretRefs(json.RawMessage) (map[string]uuid.UUID, error) { return nil, nil }
func (n *Notifier) HostOf(json.RawMessage, map[string][]byte) string         { return "" }
func (n *Notifier) Render(*notify.RenderedNotification, *notify.DeliveryCtx, redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{Body: []byte("{}")}, nil
}
func (n *Notifier) Send(context.Context, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, nil
}
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}
