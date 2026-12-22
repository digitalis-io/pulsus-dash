// Package teams is the Microsoft Teams integration (kind "teams", T16 §4.9, ALR-055, #755),
// one-way: one Adaptive Card (wire/schemas/teams-card-v1.schema.json) rendered once per job into the
// stored body and posted to the secret URL of a Teams Workflows webhook. Each notification is a new
// card: the webhook returns no message id to thread or update.
package teams

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is the integration kind.
const Kind = "teams"

// urlKey is the URL's secret key (the slot's field after the integration uid).
const urlKey = "url"

// Options configure the notifier: AllowHTTP accepts http URLs (tests only: a local stub). serve
// never sets it, whatever egress.allow_http says: the URL is a credential.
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

// Caps: Teams gets resolved notifications; each is a new card.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// Settings are a Teams integration's settings: the Workflows webhook URL, a secret.
type Settings struct {
	URL form.SecretField `json:"url"`
}

// settingsShape is the exact structure: {"url": secret} (a missing url is Validate's).
var settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{"url": {Kind: form.KSecret}}}

// parse decodes settings strictly.
func parse(raw json.RawMessage) (*Settings, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var s Settings
	if err := dec.Decode(&s); err != nil {
		return nil, err
	}
	return &s, nil
}

// CheckShape reports members outside the settings' structure (notify.ShapeChecker).
func (n *Notifier) CheckShape(raw json.RawMessage) []notify.FieldError {
	return form.CheckShape(raw, settingsShape)
}

// checkURL: absolute, https, no user info, at most 2048 bytes, any host.
func (n *Notifier) checkURL(s string) bool { return form.CheckURL(s, n.o.AllowHTTP) }

// Validate checks the settings: url only (ALR-062).
func (n *Notifier) Validate(raw json.RawMessage) error {
	if shape := n.CheckShape(raw); len(shape) > 0 {
		return &notify.ConfigError{Fields: shape}
	}
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &form.Validator{}
	v.Secret("/url", &s.URL, true, n.checkURL)
	return v.Err()
}

// The fixed errors: none carries a setting or the URL.
var (
	errNotObject = errors.New("teams: the settings are not a JSON object")
	errNotStored = errors.New("teams: the url is not a stored reference")
	errBadURL    = errors.New("teams: the stored URL is not acceptable")
	errBadStatus = errors.New("teams: the receiver answered a status outside 100-599")
)

// SecretSlots lists the secret slots: url, always (notify.SecretLayout). It keeps no last4: the URL
// ends in its signature.
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	return []notify.SecretSlot{{Pointer: "/url", Key: urlKey, NoLast4: true}}, nil
}

// SecretRefs maps the url key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	if s.URL.Ref == nil {
		return nil, errNotStored
	}
	return map[string]uuid.UUID{urlKey: *s.URL.Ref}, nil
}

// Send posts the stored card (dc.Body) once: JSON, the job's Idempotency-Key, no redirects. A
// non-2xx answer is *secrets.HTTPStatus with the parsed Retry-After and no receiver reason; nothing
// of the answer's body is kept.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	u, ok := dc.Secrets[urlKey]
	if !ok || !n.checkURL(string(u)) {
		return notify.Receipt{}, form.StoredURLError(dc.Egress, string(u), errBadURL)
	}
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+dc.Version)
	h.Set("Idempotency-Key", `"`+hex.EncodeToString(dc.IdemKey[:])+`"`)
	resp, err := dc.Egress.Do(ctx, egress.Request{Org: dc.Org, Method: http.MethodPost, URL: string(u), Header: h, Body: dc.Body, Timeout: dc.Timeout})
	if err != nil {
		return notify.Receipt{}, err
	}
	if !notify.ValidStatus(resp.Status) {
		return notify.Receipt{Latency: resp.Latency}, errBadStatus
	}
	rc := notify.Receipt{Status: resp.Status, Latency: resp.Latency,
		Resp: notify.ResponseMeta{ContentType: notify.ClassifyContentType(resp.Header.Get("Content-Type")), Length: resp.Length}}
	if resp.Status >= 200 && resp.Status <= 299 {
		return rc, nil
	}
	now := time.Now()
	if dc.Now != nil {
		now = dc.Now()
	}
	ra, _ := notify.ParseRetryAfter(resp.Header.Get("Retry-After"), resp.Header.Get("Date"), now)
	return rc, &secrets.HTTPStatus{Code: resp.Status, RetryAfter: ra}
}

// Update is Send: the webhook cannot update a card.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// HostOf is the destination host (#633, notify.HostOf): the url secret's host, lowercase, without
// its port; "" without a usable url.
func (n *Notifier) HostOf(_ json.RawMessage, secrets map[string][]byte) string {
	u, ok := secrets[urlKey]
	if !ok {
		return ""
	}
	return notify.URLHost(string(u))
}
