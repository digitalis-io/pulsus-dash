// Package pagerduty is the PagerDuty Events API v2 integration (kind "pagerduty", #754): stub.
package pagerduty

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "pagerduty"

// MaxEvent is the largest stored event.
const MaxEvent = 500000

// Options configure the notifier.
type Options struct {
	AllowHTTP bool
	URLs      map[string]string
}

// Notifier is the PagerDuty integration.
type Notifier struct{ o Options }

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

var errStub = errors.New("pagerduty: not implemented")

func (n *Notifier) Kind() string                                   { return Kind }
func (n *Notifier) Caps() notify.Caps                              { return notify.Caps{} }
func (n *Notifier) Validate(json.RawMessage) error                 { return nil }
func (n *Notifier) CheckShape(json.RawMessage) []notify.FieldError { return nil }
func (n *Notifier) SecretSlots(json.RawMessage) ([]notify.SecretSlot, error) {
	return nil, errStub
}
func (n *Notifier) SecretRefs(json.RawMessage) (map[string]uuid.UUID, error) { return nil, errStub }
func (n *Notifier) Render(*notify.RenderedNotification, *notify.DeliveryCtx, redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{}, errStub
}
func (n *Notifier) Send(context.Context, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errStub
}
func (n *Notifier) Update(context.Context, notify.Receipt, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errStub
}
func (n *Notifier) HostOf(json.RawMessage, map[string][]byte) string { return "" }

func wire(stored, key []byte) []byte { return nil }
