// Package incidentio is the incident.io HTTP alert source integration (kind "incidentio", T16 §4.9,
// ALR-055, #756): one-way alerts that incident.io's own routes can page for. Each job renders one
// event (wire/schemas/incidentio-alert-event-v2.schema.json) once into the stored body; the
// source's token, a secret, is a header of the request and never in the body or the URL. The event's
// deduplication_key is one per integration and lineage (notify.IncidentKeyed), so a group's repeats
// keep one alert open there and its resolve closes it.
package incidentio

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is the integration kind.
const Kind = "incidentio"

// base is incident.io's API host: fixed, never a setting.
const base = "https://api.incident.io"

// sourceURL is the URL of an HTTP alert source, as its set-up page shows it without ?token=.
var sourceURL = regexp.MustCompile(`^https://api\.incident\.io/v2/alert_events/http/[A-Za-z0-9_-]{1,64}$`)

// Options configure the notifier. Base replaces "https://api.incident.io" (tests only: a local
// stand-in); AllowHTTP lets such a replacement be http.
type Options struct {
	Base      string
	AllowHTTP bool
}

// Notifier is the incident.io integration.
type Notifier struct{ o Options }

// New returns the notifier.
func New(o Options) *Notifier {
	if o.Base == "" {
		o.Base = base
	}
	return &Notifier{o: o}
}

// Kind is "incidentio".
func (n *Notifier) Kind() string { return Kind }

// Ordered: an alert there keeps the latest event's state, so a newer notification of the lane
// supersedes an older unsent one (notify.Ordered, #754).
func (n *Notifier) Ordered() {}

// IncidentKeyPrefix makes the deduplication key one alert per integration and lineage
// (notify.IncidentKeyed, #754).
func (n *Notifier) IncidentKeyPrefix() string { return Kind }

// Caps: a resolved notification resolves the alert there. One-way: nothing comes back.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

const (
	keyToken   = "token"
	pointURL   = "/url"
	pointToken = "/token"
	maxToken   = 512
)

// Settings are an incident.io integration's settings: the source's URL, which is not a secret, and
// its token, which is.
type Settings struct {
	URL   string           `json:"url"`
	Token form.SecretField `json:"token"`
}

// settingsShape is the exact structure (a missing member is Validate's).
var settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{"url": {Kind: form.KString}, "token": {Kind: form.KSecret}}}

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

// validToken reports whether s can be a bearer token: 1 to 512 visible ASCII characters.
func validToken(s string) bool {
	if s == "" || len(s) > maxToken {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7E {
			return false
		}
	}
	return true
}

// Validate checks the settings (ALR-062): the URL is one of incident.io's HTTP alert sources on its
// own host, whatever the options are, so the token cannot leave for another host.
func (n *Notifier) Validate(raw json.RawMessage) error {
	if shape := n.CheckShape(raw); len(shape) > 0 {
		return &notify.ConfigError{Fields: shape}
	}
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &form.Validator{}
	if !sourceURL.MatchString(s.URL) {
		v.Add(pointURL)
	}
	v.Secret(pointToken, &s.Token, true, validToken)
	return v.Err()
}

// BindSecrets keeps a token with its source (notify.SecretBinder): a kept token whose stored URL is
// not the new one is refused with contact.secret.rebind_required at /token. The stored URL is plain,
// so no binding is recorded.
func (n *Notifier) BindSecrets(settings, stored map[string]any) []notify.FieldError {
	token, _ := settings["token"].(map[string]any)
	if _, kept := token["ref"]; !kept {
		return nil
	}
	was, _ := stored["url"].(string)
	if now, _ := settings["url"].(string); was == "" || was != now {
		return []notify.FieldError{{Pointer: pointToken, MessageKey: "contact.secret.rebind_required"}}
	}
	return nil
}

// SecretsBound is always true: a save compares the URLs and records nothing.
func (n *Notifier) SecretsBound(json.RawMessage) bool { return true }

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("incidentio: the settings are not a JSON object")

// SecretSlots lists the secret slots: the token, always (notify.SecretLayout).
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	return []notify.SecretSlot{{Pointer: pointToken, Key: keyToken}}, nil
}

var errNotStored = errors.New("incidentio: the token is not a stored reference")

// SecretRefs maps the token key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	if s.Token.Ref == nil {
		return nil, errNotStored
	}
	return map[string]uuid.UUID{keyToken: *s.Token.Ref}, nil
}

// endpoint is where the settings' source receives events: the base with the URL's path; false for
// a URL that is not a source's or a base that is not acceptable.
func (n *Notifier) endpoint(settings json.RawMessage) (string, bool) {
	s, err := parse(settings)
	if err != nil || !sourceURL.MatchString(s.URL) {
		return "", false
	}
	u := n.o.Base + strings.TrimPrefix(s.URL, base)
	return u, form.CheckURL(u, n.o.AllowHTTP)
}

// Fixed send errors (class internal): their text never carries a setting or a secret.
var (
	errBadToken  = errors.New("incidentio: the stored token is not acceptable")
	errBadURL    = errors.New("incidentio: the stored URL is not an HTTP alert source's")
	errBadStatus = errors.New("incidentio: the receiver answered a status outside 100-599")
)

// reasonConflict is the reason of a 409, which incident.io documents as a concurrent update of the
// same alert: notify.Classify retries it for this reason only.
const reasonConflict secrets.ReceiverReason = "conflict"

// Send posts the stored event (dc.Body) once, with the token as the bearer: JSON, the job's
// Idempotency-Key, no redirects. A non-2xx answer is *secrets.HTTPStatus with the parsed
// Retry-After; nothing of the answer's body is kept.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	token := dc.Secrets[keyToken]
	if !validToken(string(token)) {
		return notify.Receipt{}, errBadToken
	}
	u, ok := n.endpoint(dc.Settings)
	if !ok {
		return notify.Receipt{}, errBadURL
	}
	h := http.Header{}
	h.Set("Authorization", "Bearer "+string(token))
	h.Set("Content-Type", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+dc.Version)
	h.Set("Idempotency-Key", `"`+hex.EncodeToString(dc.IdemKey[:])+`"`)
	resp, err := dc.Egress.Do(ctx, egress.Request{Org: dc.Org, Method: http.MethodPost, URL: u, Header: h, Body: dc.Body, Timeout: dc.Timeout})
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
	hs := &secrets.HTTPStatus{Code: resp.Status, RetryAfter: ra}
	if resp.Status == http.StatusConflict {
		hs.Reason = reasonConflict
	}
	return rc, hs
}

// Update is Send: a firing event under the same key belongs to the open alert.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// HostOf is the destination host (#633, notify.HostOf): incident.io's, from the settings alone; ""
// when they name no source.
func (n *Notifier) HostOf(settings json.RawMessage, _ map[string][]byte) string {
	u, ok := n.endpoint(settings)
	if !ok {
		return ""
	}
	return notify.URLHost(u)
}
