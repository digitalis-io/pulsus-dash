// Package email is the email integration (kind "email", T16 §4.9, ALR-055, #574): one RFC 5322
// message rendered once per job behind a frozen envelope frame (the stored body), and sent to the
// configured relay by an in-house, reply-bounded SMTP client over the egress client's Dial.
package email

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"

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
)

var (
	str = &form.Shape{Kind: form.KString}
	// settingsShape is the exact structure; required members and values are Validate's.
	settingsShape = &form.Shape{Kind: form.KObject, Fields: map[string]*form.Shape{
		"host": str, "port": {Kind: form.KNumber}, "security": {Kind: form.KString, Enum: []string{secStartTLS, secTLS, secNone}},
		"from": str, "to": {Kind: form.KArray, Max: maxRecipients, Elem: str}, "cc": {Kind: form.KArray, Max: maxRecipients, Elem: str},
		"auth": {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{"username": str, "password": {Kind: form.KSecret}}},
		"tls":  {Kind: form.KObject, Nullable: true, Fields: map[string]*form.Shape{"caCertPem": str, "serverName": str}},
		"helo": str,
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
