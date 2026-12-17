package webhook

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// The binding of an OAuth2 client secret (#602 §3, T18-030): the secret is used only with the
// token endpoint and the CAs it was given for, so a row write that moves the token URL cannot send
// it elsewhere. The read-only members (auth.binding, urlScheme, tls.clientCertNotAfter) are
// written here from the written values, or copied from the stored settings when kept; a client's
// own values are dropped.

// Binding is the binding of a client secret to tokenURL and the CAs caCertPEM:
// "v1:" + hex(SHA-256(len(tokenURL) ‖ tokenURL ‖ SHA-256(caCertPEM))).
func Binding(tokenURL, caCertPEM string) string {
	h := sha256.New()
	var n [8]byte
	binary.BigEndian.PutUint64(n[:], uint64(len(tokenURL)))
	h.Write(n[:])
	h.Write([]byte(tokenURL))
	ca := sha256.Sum256([]byte(caCertPEM))
	h.Write(ca[:])
	return "v1:" + hex.EncodeToString(h.Sum(nil))
}

// ClientCertNotAfter is the leaf's expiry (RFC 3339, UTC) of a PEM certificate chain.
func ClientCertNotAfter(certPEM string) (string, error) {
	leaf, err := parseChain(certPEM)
	if err != nil {
		return "", err
	}
	return leaf.NotAfter.UTC().Format(time.RFC3339), nil
}

// obj is m's member k as an object (nil when it is not one).
func obj(m map[string]any, k string) map[string]any {
	o, _ := m[k].(map[string]any)
	return o
}

// slot reports whether a secret slot's node is written ({"value"}) or kept ({"ref"}).
func slot(node any) (value string, set, kept bool) {
	m, ok := node.(map[string]any)
	if !ok {
		return "", false, false
	}
	if v, ok := m["value"].(string); ok {
		return v, true, false
	}
	_, kept = m["ref"]
	return "", false, kept
}

// BindSecrets binds an OAuth2 client secret to its token endpoint and CAs (notify.SecretBinder,
// #602): a secret written now records the binding; a kept one must have been bound to exactly
// these settings, else contact.secret.rebind_required at /auth/clientSecret. With OAuth2 it also
// records urlScheme from a written url (copied when kept), and with a client certificate its
// leaf's expiry as tls.clientCertNotAfter (copied when kept). A client's values of these members
// are never kept; ordinary settings gain no member.
func (n *Notifier) BindSecrets(settings, stored map[string]any) []notify.FieldError {
	delete(settings, "urlScheme")
	auth := obj(settings, "auth")
	if auth != nil {
		delete(auth, "binding")
	}
	t := obj(settings, "tls")
	if t != nil {
		delete(t, "clientCertNotAfter")
		switch v, set, kept := slot(t["clientCert"]); {
		case set:
			if na, err := ClientCertNotAfter(v); err == nil {
				t["clientCertNotAfter"] = na
			}
		case kept:
			if na, ok := obj(stored, "tls")["clientCertNotAfter"].(string); ok {
				t["clientCertNotAfter"] = na
			}
		}
	}
	if auth == nil || auth["kind"] != "oauth2" {
		return nil
	}
	switch v, set, kept := slot(settings["url"]); {
	case set:
		if u, err := url.Parse(v); err == nil {
			settings["urlScheme"] = strings.ToLower(u.Scheme)
		}
	case kept:
		if s, ok := stored["urlScheme"].(string); ok {
			settings["urlScheme"] = s
		}
	}
	tokenURL, _ := auth["tokenUrl"].(string)
	ca := ""
	if t != nil {
		ca, _ = t["caCertPem"].(string)
	}
	id := Binding(tokenURL, ca)
	switch _, set, kept := slot(auth["clientSecret"]); {
	case set:
		auth["binding"] = id
	case kept:
		if was, _ := obj(stored, "auth")["binding"].(string); was == "" || was != id {
			return []notify.FieldError{{Pointer: "/auth/clientSecret", MessageKey: "contact.secret.rebind_required"}}
		}
		auth["binding"] = id
	}
	return nil
}

// SecretsBound reports whether stored settings' client secret is still bound to their token
// endpoint and CAs (true without OAuth2).
func (n *Notifier) SecretsBound(raw json.RawMessage) bool {
	s, err := parse(raw)
	if err != nil {
		return false
	}
	return bound(s)
}

func bound(s *Settings) bool {
	if s.Auth == nil || s.Auth.Kind != "oauth2" {
		return true
	}
	ca := ""
	if s.TLS != nil {
		ca = s.TLS.CACertPEM
	}
	return s.Auth.Binding != "" && s.Auth.Binding == Binding(s.Auth.TokenURL, ca)
}
