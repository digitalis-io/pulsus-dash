// Package form holds the settings helpers shared by the integrations (#572, #600, moved here
// unchanged for #574): secret fields, the field validator, URL and PEM checks, the TLS settings
// and the exact-shape checker.
package form

import (
	"bytes"
	"crypto/x509"
	"encoding/pem"
	"net/url"
	"strconv"
	"strings"
	"unicode"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// SecretField is a secret setting: {"ref": "<uuid>"} as stored, or {"value": "…"} as written
// (#600 seals it through the secret store before storing).
type SecretField struct {
	Ref   *uuid.UUID `json:"ref,omitempty"`
	Value *string    `json:"value,omitempty"`
}

// TLS are extra trusted CAs and the server name.
type TLS struct {
	CACertPEM  string `json:"caCertPem,omitempty"`
	ServerName string `json:"serverName,omitempty"`
}

// The limits of the shared settings.
const (
	MaxURL        = 2048
	MaxCAPEM      = 64 << 10
	MaxServerName = 253
)

// Validator collects field errors: the key is contact.<pointer without indices>.invalid.
type Validator struct{ Fields []notify.FieldError }

// Add records an invalid setting at pointer.
func (v *Validator) Add(pointer string) {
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
	v.Fields = append(v.Fields, notify.FieldError{Pointer: pointer, MessageKey: key})
}

// Secret checks a secret field: exactly one form, and the value (when written) by check.
func (v *Validator) Secret(pointer string, f *SecretField, required bool, check func(string) bool) {
	switch {
	case f == nil:
		if required {
			v.Add(pointer)
		}
	case (f.Ref == nil) == (f.Value == nil):
		v.Add(pointer)
	case f.Value != nil && check != nil && !check(*f.Value):
		v.Add(pointer)
	}
}

// Err is the collected errors as a *notify.ConfigError, or nil.
func (v *Validator) Err() error {
	if len(v.Fields) == 0 {
		return nil
	}
	return &notify.ConfigError{Fields: v.Fields}
}

// CheckURL reports whether s is an acceptable receiver URL: absolute, https (or http with
// allowHTTP), a host, no user info, at most 2048 bytes, and no whitespace (#755: a pasted trailing
// space makes a malformed request, and the user never sees the stored URL again).
func CheckURL(s string, allowHTTP bool) bool {
	return !strings.ContainsFunc(s, unicode.IsSpace) && CheckStoredURL(s, allowHTTP)
}

// CheckStoredURL is CheckURL without the whitespace rule, for the send of a URL that a save before
// that rule may have stored: one with a space in its path is sent as %20 and keeps working.
func CheckStoredURL(s string, allowHTTP bool) bool {
	if len(s) > MaxURL {
		return false
	}
	u, err := url.Parse(s)
	if err != nil || !u.IsAbs() || u.Host == "" || u.User != nil {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && allowHTTP)
}

// StoredURLError is the error of a stored URL that failed a notifier's check at send time (#767):
// the egress policy's scheme refusal when only its http scheme is wrong (it was saved while
// egress.allow_http was on), else bad, the notifier's own fixed error.
func StoredURLError(eg *egress.Client, s string, bad error) error {
	if CheckStoredURL(s, true) && !CheckStoredURL(s, false) {
		return eg.RefuseScheme()
	}
	return bad
}

// ValidPEM reports whether s is at most 64 KiB of PEM certificates that all parse.
func ValidPEM(s string) bool {
	if len(s) > MaxCAPEM {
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

// CheckTLS validates a TLS object at pointer prefix p (e.g. "/tls").
func CheckTLS(v *Validator, p string, t *TLS) {
	if t == nil {
		return
	}
	if t.CACertPEM != "" && !ValidPEM(t.CACertPEM) {
		v.Add(p + "/caCertPem")
	}
	if len(t.ServerName) > MaxServerName {
		v.Add(p + "/serverName")
	}
}
