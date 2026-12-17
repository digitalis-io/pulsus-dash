package webhook

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
)

// SecretField is a secret setting (form.SecretField).
type SecretField = form.SecretField

// Header is one custom header: a plain value or a secret one, exactly one of them.
type Header struct {
	Name        string       `json:"name"`
	Value       *string      `json:"value,omitempty"`
	SecretValue *SecretField `json:"secretValue,omitempty"`
}

// Auth is the request's authentication: none, basic, bearer, or OAuth2 client credentials (#602).
type Auth struct {
	Kind     string       `json:"kind"` // none | basic | bearer | oauth2
	Username string       `json:"username,omitempty"`
	Password *SecretField `json:"password,omitempty"`
	Token    *SecretField `json:"token,omitempty"`
	// OAuth2 client credentials (#602): the token endpoint, the client, the client secret (a
	// secret), the scopes, the audience and how the client authenticates (basic, the default, or
	// body). Binding is written by BindSecrets, never taken from a request.
	TokenURL     string       `json:"tokenUrl,omitempty"`
	ClientID     string       `json:"clientId,omitempty"`
	ClientSecret *SecretField `json:"clientSecret,omitempty"`
	Scopes       []string     `json:"scopes,omitempty"`
	Audience     string       `json:"audience,omitempty"`
	ClientAuth   string       `json:"clientAuth,omitempty"`
	Binding      string       `json:"binding,omitempty"`
}

// Signing signs the body with HMAC-SHA256.
type Signing struct {
	Secret          SecretField `json:"secret"`
	Header          string      `json:"header,omitempty"`
	TimestampHeader string      `json:"timestampHeader,omitempty"`
}

// TLS are extra trusted CAs, the server name and a client certificate with its key (#602, both
// secrets). ClientCertNotAfter is written by BindSecrets from the certificate, never taken from a
// request.
type TLS struct {
	CACertPEM          string       `json:"caCertPem,omitempty"`
	ServerName         string       `json:"serverName,omitempty"`
	ClientCert         *SecretField `json:"clientCert,omitempty"`
	ClientKey          *SecretField `json:"clientKey,omitempty"`
	ClientCertNotAfter string       `json:"clientCertNotAfter,omitempty"`
}

// Settings are a webhook integration's settings (T16 §4.9, ALR-055).
type Settings struct {
	URL       SecretField `json:"url"`
	Method    string      `json:"method,omitempty"`
	MaxAlerts int         `json:"maxAlerts,omitempty"`
	Headers   []Header    `json:"headers,omitempty"`
	Auth      *Auth       `json:"auth,omitempty"`
	Signing   *Signing    `json:"signing,omitempty"`
	TLS       *TLS        `json:"tls,omitempty"`
	// URLScheme is the url's scheme as written, kept for an OAuth2 webhook only (#602): written by
	// BindSecrets, never taken from a request.
	URLScheme string `json:"urlScheme,omitempty"`
}

// The limits of §3.6.
const (
	maxHeaders   = 20
	maxHeaderVal = 4096
	maxAlertsCap = 1000
	minSigning   = 16
	// DefaultSignatureHeader and DefaultTimestampHeader carry the signature.
	DefaultSignatureHeader = "X-Pulsus-Signature"
	DefaultTimestampHeader = "X-Pulsus-Timestamp"
)

var headerName = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// forbidden are the header names a custom header may not set (lower case); Proxy-* and the
// signing headers are checked apart.
var forbidden = map[string]bool{"host": true, "content-length": true, "content-type": true, "transfer-encoding": true,
	"connection": true, "upgrade": true, "te": true, "trailer": true, "idempotency-key": true}

// parse decodes settings strictly (unknown fields are refused).
func parse(raw json.RawMessage) (*Settings, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var s Settings
	if err := dec.Decode(&s); err != nil {
		return nil, err
	}
	return &s, nil
}

// names are the signing headers of s (the defaults when unset).
func (s *Signing) names() (sig, ts string) {
	sig, ts = DefaultSignatureHeader, DefaultTimestampHeader
	if s != nil && s.Header != "" {
		sig = s.Header
	}
	if s != nil && s.TimestampHeader != "" {
		ts = s.TimestampHeader
	}
	return sig, ts
}

// checkURL reports whether s is an acceptable webhook URL.
func (n *Notifier) checkURL(s string) bool { return form.CheckURL(s, n.o.AllowHTTP) }

func headerValueOK(s string) bool {
	return len(s) <= maxHeaderVal && !strings.ContainsAny(s, "\r\n\x00")
}

// Validate checks settings (§3.6). Secret fields may be stored references or written values;
// written values are checked too. Member names must match exactly: what passes is exactly what
// the typed checks saw.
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
	if s.Method != "" && s.Method != "POST" && s.Method != "PUT" {
		v.Add("/method")
	}
	if s.MaxAlerts < 0 || s.MaxAlerts > maxAlertsCap {
		v.Add("/maxAlerts")
	}
	withAuth := s.Auth != nil && s.Auth.Kind != "none" && s.Auth.Kind != ""
	sig, ts := s.Signing.names()
	if len(s.Headers) > maxHeaders {
		v.Add("/headers")
	}
	seen := map[string]bool{}
	for i, h := range s.Headers {
		p := fmt.Sprintf("/headers/%d", i)
		lower := strings.ToLower(h.Name)
		switch {
		case !headerName.MatchString(h.Name), seen[lower], forbidden[lower], strings.HasPrefix(lower, "proxy-"),
			lower == strings.ToLower(sig), lower == strings.ToLower(ts), lower == "authorization" && withAuth:
			v.Add(p + "/name")
		}
		seen[lower] = true
		switch {
		case (h.Value == nil) == (h.SecretValue == nil):
			v.Add(p + "/value")
		case h.Value != nil && !headerValueOK(*h.Value):
			v.Add(p + "/value")
		case h.SecretValue != nil:
			v.Secret(p+"/secretValue", h.SecretValue, true, headerValueOK)
		}
	}
	if a := s.Auth; a != nil {
		switch a.Kind {
		case "", "none":
		case "basic":
			if a.Username == "" || strings.ContainsAny(a.Username, ":\r\n") {
				v.Add("/auth/username")
			}
			v.Secret("/auth/password", a.Password, true, headerValueOK)
		case "bearer":
			v.Secret("/auth/token", a.Token, true, headerValueOK)
		default:
			v.Add("/auth/kind")
		}
		// A secret-bearing field the kind does not use would be neither sealed nor listed by
		// SecretRefs: it is refused, never stored or ignored.
		if a.Password != nil && a.Kind != "basic" {
			v.Add("/auth/password")
		}
		if a.Token != nil && a.Kind != "bearer" {
			v.Add("/auth/token")
		}
	}
	if g := s.Signing; g != nil {
		v.Secret("/signing/secret", &g.Secret, true, func(x string) bool { return len(x) >= minSigning })
		if g.Header != "" && !headerName.MatchString(g.Header) {
			v.Add("/signing/header")
		}
		if g.TimestampHeader != "" && !headerName.MatchString(g.TimestampHeader) {
			v.Add("/signing/timestampHeader")
		}
		// The signing headers must not collide with each other, a request header the webhook
		// sets (Idempotency-Key, Content-Type, User-Agent, Authorization) or a custom header:
		// Send would overwrite one with the other (case-insensitively).
		custom := map[string]bool{}
		for _, h := range s.Headers {
			custom[strings.ToLower(h.Name)] = true
		}
		taken := func(name string) bool {
			l := strings.ToLower(name)
			return forbidden[l] || l == "authorization" || l == "user-agent" || strings.HasPrefix(l, "proxy-") || custom[l]
		}
		if taken(sig) {
			v.Add("/signing/header")
		}
		if taken(ts) || strings.EqualFold(sig, ts) {
			v.Add("/signing/timestampHeader")
		}
	}
	if s.TLS != nil {
		form.CheckTLS(v, "/tls", &form.TLS{CACertPEM: s.TLS.CACertPEM, ServerName: s.TLS.ServerName})
	}
	return v.Err()
}

var errNotStored = errors.New("webhook: a secret setting is not a stored reference")

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("webhook: the settings are not a JSON object")

// SecretSlots lists the secret slots the shape of raw implies (#600, notify.SecretLayout): url
// always; /headers/<i>/secretValue (header.<lower name>) for each header object without a plain
// value; /auth/password for basic and /auth/token for bearer auth; /signing/secret when signing is
// an object. A slot's content is never read.
func (n *Notifier) SecretSlots(raw json.RawMessage) ([]notify.SecretSlot, error) {
	var s map[string]json.RawMessage
	if err := json.Unmarshal(raw, &s); err != nil || s == nil {
		return nil, errNotObject
	}
	out := []notify.SecretSlot{{Pointer: "/url", Key: "url"}}
	var headers []json.RawMessage
	if json.Unmarshal(s["headers"], &headers) == nil {
		for i, h := range headers {
			var x map[string]json.RawMessage
			if json.Unmarshal(h, &x) != nil || x == nil {
				continue
			}
			if v, ok := x["value"]; ok && string(bytes.TrimSpace(v)) != "null" {
				continue
			}
			var name string
			_ = json.Unmarshal(x["name"], &name)
			out = append(out, notify.SecretSlot{Pointer: fmt.Sprintf("/headers/%d/secretValue", i), Key: "header." + strings.ToLower(name)})
		}
	}
	var auth struct {
		Kind any `json:"kind"`
	}
	if json.Unmarshal(s["auth"], &auth) == nil {
		switch auth.Kind {
		case "basic":
			out = append(out, notify.SecretSlot{Pointer: "/auth/password", Key: "auth.password"})
		case "bearer":
			out = append(out, notify.SecretSlot{Pointer: "/auth/token", Key: "auth.token"})
		}
	}
	var signing map[string]json.RawMessage
	if json.Unmarshal(s["signing"], &signing) == nil && signing != nil {
		out = append(out, notify.SecretSlot{Pointer: "/signing/secret", Key: "signing.secret"})
	}
	return out, nil
}

// SecretRefs maps each secret key to its stored ref: url, header.<lower name>, auth.password,
// auth.token and signing.secret.
func (n *Notifier) SecretRefs(raw json.RawMessage) (map[string]uuid.UUID, error) {
	s, err := parse(raw)
	if err != nil {
		return nil, err
	}
	out := map[string]uuid.UUID{}
	put := func(key string, f *SecretField) error {
		if f == nil || f.Ref == nil {
			return errNotStored
		}
		out[key] = *f.Ref
		return nil
	}
	if err := put("url", &s.URL); err != nil {
		return nil, err
	}
	for _, h := range s.Headers {
		if h.SecretValue != nil {
			if err := put("header."+strings.ToLower(h.Name), h.SecretValue); err != nil {
				return nil, err
			}
		}
	}
	if a := s.Auth; a != nil {
		switch a.Kind {
		case "basic":
			if err := put("auth.password", a.Password); err != nil {
				return nil, err
			}
		case "bearer":
			if err := put("auth.token", a.Token); err != nil {
				return nil, err
			}
		}
	}
	if s.Signing != nil {
		if err := put("signing.secret", &s.Signing.Secret); err != nil {
			return nil, err
		}
	}
	return out, nil
}
