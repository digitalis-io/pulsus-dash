package push

import (
	"bytes"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
)

// The settings' limits and defaults (§3.2).
const (
	DefaultTTL     = 14400   // seconds: 4 h
	MaxTTL         = 2419200 // seconds: 28 days
	DefaultUrgency = "auto"
)

// urgencies are the urgency setting's values: auto maps the notification (urgencyOf); the others
// are RFC 8030 §5.3's, sent as they are.
var urgencies = []string{"auto", "very-low", "low", "normal", "high"}

// Settings are a push integration's settings: the browser's PushSubscription (its endpoint and
// keys, all three secrets), the TTL in seconds and the urgency.
type Settings struct {
	Subscription *Subscription `json:"subscription"`
	TTLSeconds   *json.Number  `json:"ttlSeconds,omitempty"`
	Urgency      string        `json:"urgency,omitempty"`
}

// Subscription is the PushSubscription's endpoint and keys.
type Subscription struct {
	Endpoint *form.SecretField `json:"endpoint"`
	Keys     *Keys             `json:"keys"`
}

// Keys are the subscription's P-256 public key and auth secret (base64url, as a browser gives
// them).
type Keys struct {
	P256DH *form.SecretField `json:"p256dh"`
	Auth   *form.SecretField `json:"auth"`
}

// settingsShape is the exact structure: subscription {endpoint, keys {p256dh, auth}} (the three
// secrets; a missing one is Validate's), ttlSeconds a number, urgency one of the values.
var settingsShape = &form.Shape{Kind: form.KObject, Required: []string{"subscription"}, Fields: map[string]*form.Shape{
	"subscription": {Kind: form.KObject, Required: []string{"keys"}, Fields: map[string]*form.Shape{
		"endpoint": {Kind: form.KSecret},
		"keys": {Kind: form.KObject, Fields: map[string]*form.Shape{
			"p256dh": {Kind: form.KSecret},
			"auth":   {Kind: form.KSecret},
		}},
	}},
	"ttlSeconds": {Kind: form.KNumber},
	"urgency":    {Kind: form.KString, Enum: urgencies},
}}

// The secret slots (§3.2): their pointers and keys (the DeliveryCtx.Secrets keys and the owner
// fields after the integration uid).
const (
	keyEndpoint = "endpoint"
	keyP256DH   = "p256dh"
	keyAuth     = "auth"
)

var slots = []notify.SecretSlot{{Pointer: "/subscription/endpoint", Key: keyEndpoint}, {Pointer: "/subscription/keys/p256dh", Key: keyP256DH},
	{Pointer: "/subscription/keys/auth", Key: keyAuth}}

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

// checkEndpoint: absolute, https (http with egress.allow_http), no user info, at most 2048
// bytes.
func (n *Notifier) checkEndpoint(s string) bool { return form.CheckURL(s, n.o.AllowHTTP) }

// decodeKey decodes the p256dh key: unpadded base64url of a 65-byte point on P-256.
func decodeKey(s string) ([]byte, bool) {
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != 65 {
		return nil, false
	}
	if _, err := ecdh.P256().NewPublicKey(b); err != nil {
		return nil, false
	}
	return b, true
}

// decodeAuth decodes the auth secret: unpadded base64url of 16 bytes.
func decodeAuth(s string) ([]byte, bool) {
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != 16 {
		return nil, false
	}
	return b, true
}

// ttlOf is the TTL setting in seconds, and whether it is an integer within 0 to MaxTTL.
func ttlOf(s *Settings) (int64, bool) {
	if s.TTLSeconds == nil {
		return DefaultTTL, true
	}
	v, err := s.TTLSeconds.Int64()
	if err != nil || v < 0 || v > MaxTTL {
		return 0, false
	}
	return v, true
}

// Validate checks the settings (§3.2): server.public_url is set (the VAPID subject and the push
// link's base); the three secrets are present, the endpoint an acceptable URL, the keys of their
// sizes; ttlSeconds an integer within 0 to 28 days; urgency one of the values.
func (n *Notifier) Validate(raw json.RawMessage) error {
	if shape := n.CheckShape(raw); len(shape) > 0 {
		return &notify.ConfigError{Fields: shape}
	}
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &form.Validator{}
	if n.o.PublicURL == "" {
		v.Fields = append(v.Fields, notify.FieldError{Pointer: "", MessageKey: "contact.push.public_url_required"})
	}
	sub := s.Subscription
	if sub == nil {
		sub = &Subscription{}
	}
	keys := sub.Keys
	if keys == nil {
		keys = &Keys{}
	}
	v.Secret("/subscription/endpoint", sub.Endpoint, true, n.checkEndpoint)
	v.Secret("/subscription/keys/p256dh", keys.P256DH, true, func(s string) bool { _, ok := decodeKey(s); return ok })
	v.Secret("/subscription/keys/auth", keys.Auth, true, func(s string) bool { _, ok := decodeAuth(s); return ok })
	if _, ok := ttlOf(s); !ok {
		v.Add("/ttlSeconds")
	}
	return v.Err()
}

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("push: the settings are not a JSON object")

// SecretSlots lists the secret slots: the endpoint and the two keys, always (notify.SecretLayout).
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	return append([]notify.SecretSlot(nil), slots...), nil
}

var errNotStored = errors.New("push: a subscription secret is not a stored reference")

// SecretRefs maps endpoint, p256dh and auth to their stored refs.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	if s.Subscription == nil || s.Subscription.Keys == nil {
		return nil, errNotStored
	}
	out := map[string]uuid.UUID{}
	for k, f := range map[string]*form.SecretField{keyEndpoint: s.Subscription.Endpoint, keyP256DH: s.Subscription.Keys.P256DH,
		keyAuth: s.Subscription.Keys.Auth} {
		if f == nil || f.Ref == nil {
			return nil, errNotStored
		}
		out[k] = *f.Ref
	}
	return out, nil
}

// HostSecretKey is the secret whose URL is the destination host: the endpoint (notify.HostSecret).
func (n *Notifier) HostSecretKey() string { return keyEndpoint }

// HostOf is the destination host (#633, notify.HostOf): the endpoint secret's host, lowercase,
// without its port; "" without one.
func (n *Notifier) HostOf(_ json.RawMessage, secrets map[string][]byte) string {
	u, ok := secrets[keyEndpoint]
	if !ok {
		return ""
	}
	return notify.URLHost(string(u))
}
