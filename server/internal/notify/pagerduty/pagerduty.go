// Package pagerduty is the PagerDuty Events API v2 integration (kind "pagerduty", T16 §4.9,
// ALR-055, #754): one-way paging. Each job renders one event (wire/schemas/pagerduty-events-v2
// .schema.json) once into the stored body, without the routing key; the key, a secret, is added as
// the event's first member at send time, inside the send's secret use. The event's dedup_key is
// the alert group's id, so a group's repeats update one incident and its resolve closes it.
package pagerduty

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is the integration kind.
const Kind = "pagerduty"

// The regions' Events API v2 enqueue endpoints: fixed, never a setting.
var endpoints = map[string]string{
	"us": "https://events.pagerduty.com/v2/enqueue",
	"eu": "https://events.eu.pagerduty.com/v2/enqueue",
}

// Options configure the notifier. URLs replaces region endpoints (tests only: a local Events v2
// stub); AllowHTTP lets such a replacement be http.
type Options struct {
	AllowHTTP bool
	URLs      map[string]string
}

// Notifier is the PagerDuty integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// Kind is "pagerduty".
func (n *Notifier) Kind() string { return Kind }

// Caps: PagerDuty resolves its incident on a resolved notification. One-way: acknowledgements
// and resolves made in PagerDuty do not come back.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// RoutingKeySecret is the routing key's secret key (the slot's field after the integration uid).
const RoutingKeySecret = "routing_key"

// The settings' values and limits.
const (
	defaultRegion   = "us"
	severityAuto    = "auto"
	maxDetails      = 20
	maxDetailKey    = 64
	maxDetailValue  = 1024
	routingKeyLen   = 32
	keyRoutingKey   = RoutingKeySecret
	pointRoutingKey = "/routingKey"
)

var (
	regions    = []string{"us", "eu"}
	severities = []string{severityAuto, "critical", "error", "warning", "info"}
	// reserved are the custom_details members the event itself writes.
	reserved = map[string]bool{"text": true, "firing": true, "resolved": true, "labels": true, "reason": true, "incident": true}
)

// Detail is one configured custom detail: a static key and value, sent in custom_details.
type Detail struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// Settings are a PagerDuty integration's settings: the routing key (a secret), the region, the
// severity (auto maps the alerts) and the custom details.
type Settings struct {
	RoutingKey    form.SecretField `json:"routingKey"`
	Region        string           `json:"region,omitempty"`
	Severity      string           `json:"severity,omitempty"`
	CustomDetails []Detail         `json:"customDetails,omitempty"`
}

// settingsShape is the exact structure (a missing routingKey is Validate's).
var settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{
	"routingKey": {Kind: form.KSecret},
	"region":     {Kind: form.KString, Enum: regions},
	"severity":   {Kind: form.KString, Enum: severities},
	"customDetails": {Kind: form.KArray, Max: maxDetails, Elem: &form.Shape{Kind: form.KObject, Required: []string{"key", "value"},
		Fields: map[string]*form.Shape{"key": {Kind: form.KString}, "value": {Kind: form.KString}}}},
}}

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

// validKey reports whether s is a routing key: 32 ASCII letters and digits.
func validKey(s string) bool {
	if len(s) != routingKeyLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') {
			return false
		}
	}
	return true
}

// Validate checks the settings (ALR-062): the routing key, and each custom detail's key (1 to 64
// bytes of UTF-8, unique, not one the event writes) and value (at most 1024 bytes of UTF-8).
func (n *Notifier) Validate(raw json.RawMessage) error {
	if shape := n.CheckShape(raw); len(shape) > 0 {
		return &notify.ConfigError{Fields: shape}
	}
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &form.Validator{}
	v.Secret(pointRoutingKey, &s.RoutingKey, true, validKey)
	seen := map[string]bool{}
	for i, d := range s.CustomDetails {
		p := "/customDetails/" + strconv.Itoa(i)
		if d.Key == "" || len(d.Key) > maxDetailKey || !utf8.ValidString(d.Key) || reserved[d.Key] || seen[d.Key] {
			v.Add(p + "/key")
		}
		seen[d.Key] = true
		if len(d.Value) > maxDetailValue || !utf8.ValidString(d.Value) {
			v.Add(p + "/value")
		}
	}
	return v.Err()
}

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("pagerduty: the settings are not a JSON object")

// SecretSlots lists the secret slots: the routing key, always (notify.SecretLayout).
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	return []notify.SecretSlot{{Pointer: pointRoutingKey, Key: keyRoutingKey}}, nil
}

var errNotStored = errors.New("pagerduty: the routing key is not a stored reference")

// SecretRefs maps the routing_key key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	if s.RoutingKey.Ref == nil {
		return nil, errNotStored
	}
	return map[string]uuid.UUID{keyRoutingKey: *s.RoutingKey.Ref}, nil
}

// endpoint is the enqueue URL of the settings' region; false for an unknown region or one the
// options replace with an unacceptable URL.
func (n *Notifier) endpoint(s *Settings) (string, bool) {
	r := s.Region
	if r == "" {
		r = defaultRegion
	}
	u, ok := n.o.URLs[r]
	if !ok {
		u, ok = endpoints[r]
	}
	return u, ok && form.CheckURL(u, n.o.AllowHTTP)
}

// Fixed send errors (class internal): their text never carries a setting or a secret.
var (
	errBadKey      = errors.New("pagerduty: the stored routing key is not acceptable")
	errBadEndpoint = errors.New("pagerduty: the region has no acceptable endpoint")
	errBadBody     = errors.New("pagerduty: the stored event is not a JSON object")
	errBadStatus   = errors.New("pagerduty: the receiver answered a status outside 100-599")
)

// wire is the event as sent: the stored body with "routing_key" as its first member. key is
// letters and digits only (validKey), so it needs no escaping; nil when stored is not an object.
func wire(stored, key []byte) []byte {
	if len(stored) < 2 || stored[0] != '{' || stored[len(stored)-1] != '}' {
		return nil
	}
	out := make([]byte, 0, len(stored)+len(key)+18)
	out = append(out, `{"routing_key":"`...)
	out = append(out, key...)
	out = append(out, '"')
	if len(bytes.TrimSpace(stored[1:len(stored)-1])) > 0 {
		out = append(out, ',')
	}
	return append(out, stored[1:]...)
}

// Send posts the stored event (dc.Body) with the routing key once: JSON, the job's
// Idempotency-Key (PagerDuty deduplicates by the event's dedup_key), no redirects. A non-2xx
// answer is *secrets.HTTPStatus with the parsed Retry-After and no receiver reason; nothing of the
// answer's body is kept. The event with the key exists only inside this call and is cleared after
// the request.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	k, ok := dc.Secrets[keyRoutingKey]
	if !ok || !validKey(string(k)) {
		return notify.Receipt{}, errBadKey
	}
	s, err := parse(dc.Settings)
	if err != nil {
		return notify.Receipt{}, errBadEndpoint
	}
	u, ok := n.endpoint(s)
	if !ok {
		return notify.Receipt{}, errBadEndpoint
	}
	body := wire(dc.Body, k)
	if body == nil {
		return notify.Receipt{}, errBadBody
	}
	defer clear(body)
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+dc.Version)
	h.Set("Idempotency-Key", `"`+hex.EncodeToString(dc.IdemKey[:])+`"`)
	resp, err := dc.Egress.Do(ctx, egress.Request{Org: dc.Org, Method: http.MethodPost, URL: u, Header: h, Body: body, Timeout: dc.Timeout})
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

// Update is Send: a trigger under the same dedup key updates the open incident.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// HostOf is the destination host (#633, notify.HostOf): the region endpoint's host, from the
// settings alone; "" when they do not parse or name no acceptable endpoint.
func (n *Notifier) HostOf(settings json.RawMessage, _ map[string][]byte) string {
	s, err := parse(settings)
	if err != nil {
		return ""
	}
	u, ok := n.endpoint(s)
	if !ok {
		return ""
	}
	return notify.URLHost(u)
}

// IncidentEvent reads a stored event (notify.IncidentTracker): its dedup key, and whether it is a
// trigger (open) or a resolve.
func (n *Notifier) IncidentEvent(body []byte) (string, bool, bool) {
	var e struct {
		EventAction string `json:"event_action"`
		DedupKey    string `json:"dedup_key"`
	}
	if json.Unmarshal(body, &e) != nil || e.DedupKey == "" {
		return "", false, false
	}
	switch e.EventAction {
	case "trigger":
		return e.DedupKey, true, true
	case "resolve":
		return e.DedupKey, false, true
	}
	return "", false, false
}

// IncidentDest is the destination of the settings (notify.IncidentTracker): the routing key's
// secret key and the region.
func (n *Notifier) IncidentDest(settings json.RawMessage) (string, string, bool) {
	s, err := parse(settings)
	if err != nil {
		return "", "", false
	}
	r := s.Region
	if r == "" {
		r = defaultRegion
	}
	return keyRoutingKey, r, true
}

// BoundSettings are the settings of a resolve bound to a recorded destination
// (notify.IncidentTracker): the routing key's ref and the region.
func (n *Notifier) BoundSettings(ref uuid.UUID, region string) json.RawMessage {
	b, err := json.Marshal(map[string]any{"routingKey": map[string]string{"ref": ref.String()}, "region": region})
	if err != nil {
		return nil
	}
	return b
}

// ResolveBody is the stored resolve event of dedup (notify.IncidentTracker).
func (n *Notifier) ResolveBody(dedup string) ([]byte, error) {
	return encode(wireResolve{EventAction: "resolve", DedupKey: dedup})
}
