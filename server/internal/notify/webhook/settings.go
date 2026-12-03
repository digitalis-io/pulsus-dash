package webhook

import (
	"bytes"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// SecretField is a secret setting: {"ref": "<uuid>"} as stored, or {"value": "…"} as written
// (#600 seals it through the secret store before storing).
type SecretField struct {
	Ref   *uuid.UUID `json:"ref,omitempty"`
	Value *string    `json:"value,omitempty"`
}

// Header is one custom header: a plain value or a secret one, exactly one of them.
type Header struct {
	Name        string       `json:"name"`
	Value       *string      `json:"value,omitempty"`
	SecretValue *SecretField `json:"secretValue,omitempty"`
}

// Auth is the request's authentication.
type Auth struct {
	Kind     string       `json:"kind"` // none | basic | bearer
	Username string       `json:"username,omitempty"`
	Password *SecretField `json:"password,omitempty"`
	Token    *SecretField `json:"token,omitempty"`
}

// Signing signs the body with HMAC-SHA256.
type Signing struct {
	Secret          SecretField `json:"secret"`
	Header          string      `json:"header,omitempty"`
	TimestampHeader string      `json:"timestampHeader,omitempty"`
}

// TLS are extra trusted CAs and the server name.
type TLS struct {
	CACertPEM  string `json:"caCertPem,omitempty"`
	ServerName string `json:"serverName,omitempty"`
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
}

// The limits of §3.6.
const (
	maxURL        = 2048
	maxHeaders    = 20
	maxHeaderVal  = 4096
	maxAlertsCap  = 1000
	minSigning    = 16
	maxCAPEM      = 64 << 10
	maxServerName = 253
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

// validator collects field errors: the key is contact.<pointer without indices>.invalid.
type validator struct{ fields []notify.FieldError }

func (v *validator) add(pointer string) {
	var parts []string
	for _, p := range strings.Split(strings.TrimPrefix(pointer, "/"), "/") {
		if _, err := strconv.Atoi(p); err != nil && p != "" {
			parts = append(parts, p)
		}
	}
	key := "contact.settings.invalid"
	if len(parts) > 0 {
		key = "contact." + strings.Join(parts, ".") + ".invalid"
	}
	v.fields = append(v.fields, notify.FieldError{Pointer: pointer, MessageKey: key})
}

// secret checks a secret field: exactly one form, and the value (when written) by check.
func (v *validator) secret(pointer string, f *SecretField, required bool, check func(string) bool) {
	switch {
	case f == nil:
		if required {
			v.add(pointer)
		}
	case (f.Ref == nil) == (f.Value == nil):
		v.add(pointer)
	case f.Value != nil && check != nil && !check(*f.Value):
		v.add(pointer)
	}
}

// checkURL reports whether s is an acceptable webhook URL.
func (n *Notifier) checkURL(s string) bool {
	if len(s) > maxURL {
		return false
	}
	u, err := url.Parse(s)
	if err != nil || !u.IsAbs() || u.Host == "" || u.User != nil {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && n.o.AllowHTTP)
}

func headerValueOK(s string) bool {
	return len(s) <= maxHeaderVal && !strings.ContainsAny(s, "\r\n\x00")
}

// Validate checks settings (§3.6). Secret fields may be stored references or written values;
// written values are checked too.
func (n *Notifier) Validate(raw json.RawMessage) error {
	s, err := parse(raw)
	if err != nil {
		return &notify.ConfigError{Fields: []notify.FieldError{{Pointer: "", MessageKey: "contact.settings.invalid"}}}
	}
	v := &validator{}
	v.secret("/url", &s.URL, true, n.checkURL)
	if s.Method != "" && s.Method != "POST" && s.Method != "PUT" {
		v.add("/method")
	}
	if s.MaxAlerts < 0 || s.MaxAlerts > maxAlertsCap {
		v.add("/maxAlerts")
	}
	withAuth := s.Auth != nil && s.Auth.Kind != "none" && s.Auth.Kind != ""
	sig, ts := s.Signing.names()
	if len(s.Headers) > maxHeaders {
		v.add("/headers")
	}
	seen := map[string]bool{}
	for i, h := range s.Headers {
		p := fmt.Sprintf("/headers/%d", i)
		lower := strings.ToLower(h.Name)
		switch {
		case !headerName.MatchString(h.Name), seen[lower], forbidden[lower], strings.HasPrefix(lower, "proxy-"),
			lower == strings.ToLower(sig), lower == strings.ToLower(ts), lower == "authorization" && withAuth:
			v.add(p + "/name")
		}
		seen[lower] = true
		switch {
		case (h.Value == nil) == (h.SecretValue == nil):
			v.add(p + "/value")
		case h.Value != nil && !headerValueOK(*h.Value):
			v.add(p + "/value")
		case h.SecretValue != nil:
			v.secret(p+"/secretValue", h.SecretValue, true, headerValueOK)
		}
	}
	if a := s.Auth; a != nil {
		switch a.Kind {
		case "", "none":
		case "basic":
			if a.Username == "" || strings.ContainsAny(a.Username, ":\r\n") {
				v.add("/auth/username")
			}
			v.secret("/auth/password", a.Password, true, headerValueOK)
		case "bearer":
			v.secret("/auth/token", a.Token, true, headerValueOK)
		default:
			v.add("/auth/kind")
		}
		// A secret-bearing field the kind does not use would be neither sealed nor listed by
		// SecretRefs: it is refused, never stored or ignored.
		if a.Password != nil && a.Kind != "basic" {
			v.add("/auth/password")
		}
		if a.Token != nil && a.Kind != "bearer" {
			v.add("/auth/token")
		}
	}
	if g := s.Signing; g != nil {
		v.secret("/signing/secret", &g.Secret, true, func(x string) bool { return len(x) >= minSigning })
		if g.Header != "" && !headerName.MatchString(g.Header) {
			v.add("/signing/header")
		}
		if g.TimestampHeader != "" && !headerName.MatchString(g.TimestampHeader) {
			v.add("/signing/timestampHeader")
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
			v.add("/signing/header")
		}
		if taken(ts) || strings.EqualFold(sig, ts) {
			v.add("/signing/timestampHeader")
		}
	}
	if t := s.TLS; t != nil {
		if t.CACertPEM != "" && !validPEM(t.CACertPEM) {
			v.add("/tls/caCertPem")
		}
		if len(t.ServerName) > maxServerName {
			v.add("/tls/serverName")
		}
	}
	if len(v.fields) > 0 {
		return &notify.ConfigError{Fields: v.fields}
	}
	return nil
}

// validPEM reports whether s is at most 64 KiB of PEM certificates that all parse.
func validPEM(s string) bool {
	if len(s) > maxCAPEM {
		return false
	}
	rest := []byte(s)
	n := 0
	for {
		var b *pem.Block
		b, rest = pem.Decode(rest)
		if b == nil {
			break
		}
		if b.Type != "CERTIFICATE" {
			return false
		}
		if _, err := x509.ParseCertificate(b.Bytes); err != nil {
			return false
		}
		n++
	}
	return n > 0 && len(bytes.TrimSpace(rest)) == 0
}

var errNotStored = errors.New("webhook: a secret setting is not a stored reference")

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
