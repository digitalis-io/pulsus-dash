// Package slack is the Slack incoming-webhook integration (kind "slack", T16 §4.9, ALR-055,
// #574): one JSON body (wire/schemas/slack-webhook-v1.schema.json) rendered once per job into the
// stored body and posted to the secret webhook URL. Each notification is a new message: an
// incoming webhook returns no message id to thread or update.
package slack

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

// Settings are a Slack integration's settings: the incoming-webhook URL, a secret.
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

// checkURL: absolute, https (http with egress.allow_http), no user info, at most 2048 bytes,
// any host.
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

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("slack: the settings are not a JSON object")

// SecretSlots lists the secret slots: url, always (notify.SecretLayout).
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	return []notify.SecretSlot{{Pointer: "/url", Key: "url"}}, nil
}

var errNotStored = errors.New("slack: the url is not a stored reference")

// SecretRefs maps the url key to its stored ref.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	if s.URL.Ref == nil {
		return nil, errNotStored
	}
	return map[string]uuid.UUID{"url": *s.URL.Ref}, nil
}

// errBadURL is a stored URL that fails the checks at send time (class internal, fixed text).
var (
	errBadURL    = errors.New("slack: the stored URL is not acceptable")
	errBadStatus = errors.New("slack: the receiver answered a status outside 100-599")
)

// Send posts the stored body (dc.Body) once (§3.2): JSON, the job's Idempotency-Key, no
// redirects. A non-2xx answer is *secrets.HTTPStatus with the parsed Retry-After and the receiver
// reason: the whole body (at most 64 bytes) matched exactly against Slack's error tokens, else
// other. Nothing else of the answer is kept.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	u, ok := dc.Secrets["url"]
	if !ok || !form.CheckStoredURL(string(u), n.o.AllowHTTP) {
		return notify.Receipt{}, form.StoredURLError(dc.Egress, string(u), errBadURL)
	}
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+dc.Version)
	h.Set("Idempotency-Key", `"`+hex.EncodeToString(dc.IdemKey[:])+`"`)
	resp, err := dc.Egress.Do(ctx, egress.Request{Org: dc.Org, Method: http.MethodPost, URL: string(u), Header: h, Body: dc.Body,
		Timeout: dc.Timeout, Peek: egress.MaxPeek})
	if err != nil {
		return notify.Receipt{}, err
	}
	reason := reasonOf(resp.Peek, resp.Length, resp.Truncated)
	clear(resp.Peek)
	resp.Peek = nil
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
	return rc, &secrets.HTTPStatus{Code: resp.Status, RetryAfter: ra, Reason: reason}
}

// Update is Send: an incoming webhook cannot update a message.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// tokens are the error bodies Slack's incoming webhooks answer with.
var tokens = map[string]bool{"invalid_payload": true, "invalid_blocks": true, "invalid_attachments": true, "no_text": true,
	"too_many_attachments": true, "invalid_token": true, "action_prohibited": true, "posting_to_general_channel_denied": true,
	"channel_not_found": true, "channel_is_archived": true, "no_service": true, "no_team": true, "team_disabled": true,
	"user_not_found": true, "rollup_error": true}

// reasonOf is the receiver reason of a non-2xx answer: the trimmed body when the whole body (at
// most 64 bytes) was read and it is exactly one of the tokens, else other.
func reasonOf(peek []byte, length int64, truncated bool) secrets.ReceiverReason {
	if truncated || length > egress.MaxPeek || int64(len(peek)) != length {
		return "other"
	}
	if t := string(bytes.TrimSpace(peek)); tokens[t] {
		return secrets.ReceiverReason(t)
	}
	return "other"
}

// HostOf is the destination host (#633, notify.HostOf): the url secret's host, lowercase, without
// its port; "" without a usable url.
func (n *Notifier) HostOf(_ json.RawMessage, secrets map[string][]byte) string {
	u, ok := secrets["url"]
	if !ok {
		return ""
	}
	return notify.URLHost(string(u))
}
