// Package incidentio is the incident.io HTTP alert source integration (kind "incidentio", #756).
package incidentio

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Kind is the integration kind.
const Kind = "incidentio"

// MaxEvent is the stored event's largest size in bytes.
const MaxEvent = 64000

var errNotBuilt = errors.New("incidentio: not built yet")

// Options configure the notifier.
type Options struct {
	Base      string
	AllowHTTP bool
}

// Settings are an incident.io integration's settings.
type Settings struct {
	URL   string           `json:"url"`
	Token form.SecretField `json:"token"`
}

// Notifier is the incident.io integration.
type Notifier struct{ o Options }

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "incidentio".
func (n *Notifier) Kind() string { return Kind }

// Caps is empty.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{} }

// Validate is not built yet.
func (n *Notifier) Validate(json.RawMessage) error { return errNotBuilt }

// CheckShape is not built yet.
func (n *Notifier) CheckShape(json.RawMessage) []notify.FieldError { return nil }

// BindSecrets is not built yet.
func (n *Notifier) BindSecrets(_, _ map[string]any) []notify.FieldError { return nil }

// SecretsBound is not built yet.
func (n *Notifier) SecretsBound(json.RawMessage) bool { return false }

// SecretSlots is not built yet.
func (n *Notifier) SecretSlots(json.RawMessage) ([]notify.SecretSlot, error) { return nil, errNotBuilt }

// SecretRefs is not built yet.
func (n *Notifier) SecretRefs(json.RawMessage) (map[string]uuid.UUID, error) { return nil, errNotBuilt }

// Render is not built yet.
func (n *Notifier) Render(*notify.RenderedNotification, *notify.DeliveryCtx, redact.Policy) (notify.RenderResult, error) {
	return notify.RenderResult{}, errNotBuilt
}

// Send is not built yet.
func (n *Notifier) Send(context.Context, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errNotBuilt
}

// Update is not built yet.
func (n *Notifier) Update(context.Context, notify.Receipt, *notify.RenderedNotification, *notify.DeliveryCtx) (notify.Receipt, error) {
	return notify.Receipt{}, errNotBuilt
}

// HostOf is not built yet.
func (n *Notifier) HostOf(json.RawMessage, map[string][]byte) string { return "" }
