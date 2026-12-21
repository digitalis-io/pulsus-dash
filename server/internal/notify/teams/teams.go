// Package teams is the Microsoft Teams integration (kind "teams", T16 §4.9, ALR-055, #755).
package teams

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "teams"

// MaxBody is the limit of the whole posted body in bytes.
const MaxBody = 24000

var errStub = errors.New("teams: not implemented")

// Options configure the notifier.
type Options struct {
	AllowHTTP bool
}

// Notifier is the Microsoft Teams integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "teams".
func (n *Notifier) Kind() string { return Kind }

// Caps is a stub.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{} }

// CheckShape is a stub.
func (n *Notifier) CheckShape(json.RawMessage) []notify.FieldError { return nil }

// Validate is a stub.
func (n *Notifier) Validate(json.RawMessage) error { return nil }

// SecretSlots is a stub.
func (n *Notifier) SecretSlots(json.RawMessage) ([]notify.SecretSlot, error) { return nil, nil }

// SecretRefs is a stub.
func (n *Notifier) SecretRefs(json.RawMessage) (map[string]uuid.UUID, error) { return nil, nil }

// HostOf is a stub.
func (n *Notifier) HostOf(json.RawMessage, map[string][]byte) string { return "" }

// Render is a stub.
func (n *Notifier) Render(*notify.RenderedNotification, *notify.DeliveryCtx, redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{Body: []byte("{}")}, nil
}

// Send is a stub.
func (n *Notifier) Send(context.Context, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errStub
}

// Update is a stub.
func (n *Notifier) Update(context.Context, notify.Receipt, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errStub
}
