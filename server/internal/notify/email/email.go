// Package email is the email integration (kind "email", T16 §4.9, ALR-055, #574): one RFC 5322
// message rendered once per job behind a frozen envelope frame (the stored body), and sent to the
// configured relay by an in-house, reply-bounded SMTP client over the egress client's Dial.
package email

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/netip"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
)

// Kind is the integration kind.
const Kind = "email"

// Options configure the notifier: AllowPlainSMTP accepts security none
// (egress.allow_plain_smtp); Logger takes the thread warning and Registerer its counter
// (dash_alerting_email_thread_invalid_total).
type Options struct {
	AllowPlainSMTP bool
	Logger         *slog.Logger
	Registerer     prometheus.Registerer
}

// Notifier is the email integration.
type Notifier struct {
	o             Options
	log           *slog.Logger
	threadInvalid prometheus.Counter
}

// New returns the notifier and registers its counter on o.Registerer (when set; a counter
// already registered there is reused).
func New(o Options) (*Notifier, error) {
	c := prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_email_thread_invalid_total",
		Help: "Email notifications whose payload thread was malformed: sent without In-Reply-To."})
	if o.Registerer != nil {
		if err := o.Registerer.Register(c); err != nil {
			var are prometheus.AlreadyRegisteredError
			if !errors.As(err, &are) {
				return nil, err
			}
			ec, ok := are.ExistingCollector.(prometheus.Counter)
			if !ok {
				return nil, err
			}
			c = ec
		}
	}
	log := o.Logger
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Notifier{o: o, log: log, threadInvalid: c}, nil
}

// Kind is "email".
func (n *Notifier) Kind() string { return Kind }

// Caps: email sends resolved notifications; later messages of a lineage reply to its first.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// Auth is SMTP authentication: the user name and the password, a secret.
type Auth struct {
	Username string            `json:"username"`
	Password *form.SecretField `json:"password,omitempty"`
	// Relay is written by the server, never taken from a request: "v2:" and the hex SHA-256 of the relay
	// identity the password was set for (BindSecrets). The password is used only with it.
	Relay string `json:"relay,omitempty"`
}

// Settings are an email integration's settings (§3.3).
type Settings struct {
	Host     string    `json:"host"`
	Port     *int      `json:"port,omitempty"`
	Security string    `json:"security,omitempty"`
	From     string    `json:"from"`
	To       []string  `json:"to"`
	Cc       []string  `json:"cc,omitempty"`
	Auth     *Auth     `json:"auth,omitempty"`
	TLS      *form.TLS `json:"tls,omitempty"`
	Helo     string    `json:"helo,omitempty"`
	// Digest is the digest mode (#633, ALR-055): nil sends every notification at once.
	Digest *Digest `json:"digest,omitempty"`
}

// The security modes.
const (
	secStartTLS = "starttls"
	secTLS      = "tls"
	secNone     = "none"
)

// The limits of §3.3.
const (
	maxRecipients = 50
	maxUsername   = 256
	maxPassword   = 1024
	defaultHelo   = "localhost"
	// The digest mode's bounds (#633 §3.3).
	maxSeverities  = 16
	maxSeverity    = 64
	minDigestEvery = 60
	maxDigestEvery = 86400
)

var (
	str = &form.Shape{Kind: form.KString}
	// settingsShape is the exact structure; required members and values are Validate's.
	settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{
		"host": str, "port": {Kind: form.KNumber}, "security": {Kind: form.KString, Enum: []string{secStartTLS, secTLS, secNone}},
		"from": str, "to": {Kind: form.KArray, Max: maxRecipients, Elem: str}, "cc": {Kind: form.KArray, Max: maxRecipients, Elem: str},
		"auth": {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{"username": str, "password": {Kind: form.KSecret}, "relay": str}},
		"tls":  {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{"caCertPem": str, "serverName": str}},
		"helo": str,
		"digest": {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{
			"severities": {Kind: form.KArray, Max: maxSeverities, Elem: str}, "intervalSeconds": {Kind: form.KNumber}}},
	}}
)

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

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("email: the settings are not a JSON object")

// SecretSlots lists the secret slots (notify.SecretLayout): /auth/password when auth is an
// object, none otherwise.
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	var auth map[string]json.RawMessage
	if json.Unmarshal(s["auth"], &auth) == nil && auth != nil {
		return []notify.SecretSlot{{Pointer: "/auth/password", Key: "auth.password"}}, nil
	}
	return []notify.SecretSlot{}, nil
}

var errNotStored = errors.New("email: the password is not a stored reference")

// SecretRefs maps auth.password to its stored ref (none without auth).
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	out := map[string]uuid.UUID{}
	if s.Auth != nil {
		if s.Auth.Password == nil || s.Auth.Password.Ref == nil {
			return nil, errNotStored
		}
		out["auth.password"] = *s.Auth.Password.Ref
	}
	return out, nil
}

// Wire is the payload the relay receives (notify.WirePayload): the MIME suffix of the stored
// body, or the body itself when its frame does not parse (Send then fails internal).
func (n *Notifier) Wire(body []byte) []byte {
	if _, _, mime, err := parseFrame(body); err == nil {
		return mime
	}
	return body
}

// relayIdentity is the hex SHA-256 of what the password is entrusted to (#574 review r1 #1): the
// relay host (lower case), the effective port and security mode, the effective TLS verification
// name (the override, else the host) and the SHA-256 of the extra CAs. Changing any of them changes who could receive the credentials.
func relayIdentity(s *Settings) string {
	security := s.Security
	if security == "" {
		security = secStartTLS
	}
	port := 0
	switch {
	case s.Port != nil:
		port = *s.Port
	case security == secTLS:
		port = 465
	case security == secNone:
		port = 25
	default:
		port = 587
	}
	host := strings.ToLower(s.Host)
	serverName, ca := verifyName(s), ""
	if s.TLS != nil {
		if s.TLS.CACertPEM != "" {
			h := sha256.Sum256([]byte(s.TLS.CACertPEM))
			ca = hex.EncodeToString(h[:])
		}
	}
	h := sha256.New()
	for _, part := range []string{"relay-v1", host, strconv.Itoa(port), security, serverName, ca} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return relayVersion + hex.EncodeToString(h.Sum(nil))
}

// relayVersion prefixes the binding: a binding of any other version (an older derivation of the
// identity) never matches, so a password kept across it must be supplied again.
const relayVersion = "v2:"

// verifyName is the name the relay's certificate is verified against: the tls.serverName
// override as stored (Validate admits only its canonical form), else the relay host in lower
// case. It is the one source of that name: the relay binding hashes it and the TLS handshake
// verifies against it (an IP literal against an IP subject alternative name, any other name
// against a DNS one), so the two never disagree.
func verifyName(s *Settings) string {
	if s.TLS != nil && s.TLS.ServerName != "" {
		return s.TLS.ServerName
	}
	return strings.ToLower(s.Host)
}

// canonicalServerName reports whether a tls.serverName override is in the only form stored: an
// LDH name in lower case or an IP literal, without a trailing dot, so that verifyName needs no
// normalising and a different string always means a different verification.
func canonicalServerName(n string) bool {
	if a, err := netip.ParseAddr(n); err == nil {
		return a.Zone() == "" && a.String() == n
	}
	return ldh(n) && strings.ToLower(n) == n
}

// settingsOfTree decodes a settings tree (any secret form) for relayIdentity.
func settingsOfTree(tree map[string]any) (*Settings, bool) {
	raw, err := json.Marshal(tree)
	if err != nil {
		return nil, false
	}
	var s Settings
	if json.Unmarshal(raw, &s) != nil {
		return nil, false
	}
	return &s, true
}

// BindSecrets binds the password to the relay identity (notify.SecretBinder): a password set
// now records the new settings' identity; a kept password must have been recorded for exactly
// that identity, else the save is refused with contact.secret.rebind_required at /auth/password
// (supply the password again, or drop auth). A client's own relay member is never kept.
func (n *Notifier) BindSecrets(settings, stored map[string]any) []notify.FieldError {
	auth, ok := settings["auth"].(map[string]any)
	if !ok {
		return nil
	}
	delete(auth, "relay")
	pw, _ := auth["password"].(map[string]any)
	s, ok := settingsOfTree(settings)
	if !ok || pw == nil {
		return nil
	}
	id := relayIdentity(s)
	if _, set := pw["value"]; set {
		auth["relay"] = id
		return nil
	}
	if _, kept := pw["ref"]; !kept {
		return nil
	}
	var was string
	if sa, ok := stored["auth"].(map[string]any); ok {
		was, _ = sa["relay"].(string)
	}
	if was == "" || was != id {
		return []notify.FieldError{{Pointer: "/auth/password", MessageKey: "contact.secret.rebind_required"}}
	}
	auth["relay"] = id
	return nil
}

// SecretsBound reports whether stored settings' password is bound to their relay identity
// (true without auth).
func (n *Notifier) SecretsBound(raw json.RawMessage) bool {
	s, err := parse(raw)
	if err != nil {
		return false
	}
	return s.Auth == nil || (s.Auth.Relay != "" && s.Auth.Relay == relayIdentity(s))
}

// RelayIdentity is the relay identity of raw settings (any secret form): what BindSecrets records
// in auth.relay. Seeding code that writes settings outside the API uses it.
func RelayIdentity(raw json.RawMessage) (string, error) {
	var s Settings
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", err
	}
	return relayIdentity(&s), nil
}

// Digest is an email integration's digest mode (#633, ALR-055): the notifications whose alerts all
// carry one of Severities are collected and mailed together every IntervalSeconds.
type Digest struct {
	Severities      []string `json:"severities"`
	IntervalSeconds int      `json:"intervalSeconds"`
}

// DigestOf is the digest mode of settings: nil without one, or when the settings do not decode.
func DigestOf(settings json.RawMessage) *Digest {
	s, err := parse(settings)
	if err != nil || s.Digest == nil || len(s.Digest.Severities) == 0 {
		return nil
	}
	return s.Digest
}

// HostOf is the destination host (#633, notify.HostOf): the relay host, lowercase, without a
// trailing dot; "" when the settings do not decode.
func (n *Notifier) HostOf(settings json.RawMessage, _ map[string][]byte) string {
	s, err := parse(settings)
	if err != nil {
		return ""
	}
	return strings.TrimSuffix(strings.ToLower(s.Host), ".")
}

// checkDigest checks the digest mode (#633 §3.3): 1 to 16 distinct severities of 1 to 64 bytes, an
// interval of 60 s to 24 h.
func checkDigest(v *form.Validator, d *Digest) {
	if d == nil {
		return
	}
	seen := map[string]bool{}
	dup := false
	for i, s := range d.Severities {
		if s == "" || len(s) > maxSeverity {
			v.Add(fmt.Sprintf("/digest/severities/%d", i))
		}
		dup = dup || seen[s]
		seen[s] = true
	}
	if len(d.Severities) == 0 || len(d.Severities) > maxSeverities || dup {
		v.Add("/digest/severities")
	}
	if d.IntervalSeconds < minDigestEvery || d.IntervalSeconds > maxDigestEvery {
		v.Add("/digest/intervalSeconds")
	}
}
