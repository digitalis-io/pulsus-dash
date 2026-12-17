package webhook

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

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

// The limits of §3.6, and of OAuth2 and the client certificate (#602 §3).
const (
	maxScopes       = 20
	maxClientID     = 256
	maxClientSecret = 4096
	maxAudience     = 2048
	maxClientPEM    = 16 << 10
	maxHeaders      = 20
	maxHeaderVal    = 4096
	maxAlertsCap    = 1000
	minSigning      = 16
	// DefaultSignatureHeader and DefaultTimestampHeader carry the signature.
	DefaultSignatureHeader = "X-Pulsus-Signature"
	DefaultTimestampHeader = "X-Pulsus-Timestamp"
)

var headerName = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// scopeToken is one OAuth2 scope (RFC 6749 §3.3: NQCHAR without space).
var scopeToken = regexp.MustCompile(`^[\x21\x23-\x5B\x5D-\x7E]{1,256}$`)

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
		case "oauth2":
			checkOAuth2(v, s)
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
		checkClientCert(v, s.TLS)
	}
	return v.Err()
}

// noControl reports whether s has no control character.
func noControl(s string) bool {
	return !strings.ContainsFunc(s, func(r rune) bool { return r < 0x20 || r == 0x7f })
}

// checkOAuth2 checks an OAuth2 webhook's members (#602 §3): the token URL is https without a
// fragment, the client id, secret, scopes and audience are bounded, and the receiver is https
// whatever allow_http says (a written url by its scheme, a kept one by urlScheme).
func checkOAuth2(v *form.Validator, s *Settings) {
	a := s.Auth
	if !form.CheckURL(a.TokenURL, false) || strings.Contains(a.TokenURL, "#") {
		v.Add("/auth/tokenUrl")
	}
	if a.ClientID == "" || len(a.ClientID) > maxClientID || !noControl(a.ClientID) {
		v.Add("/auth/clientId")
	}
	v.Secret("/auth/clientSecret", a.ClientSecret, true, func(x string) bool {
		return x != "" && len(x) <= maxClientSecret && headerValueOK(x)
	})
	seen := map[string]bool{}
	for _, sc := range a.Scopes {
		if !scopeToken.MatchString(sc) || seen[sc] {
			v.Add("/auth/scopes")
			break
		}
		seen[sc] = true
	}
	if len(a.Scopes) > maxScopes {
		v.Add("/auth/scopes")
	}
	if len(a.Audience) > maxAudience || !noControl(a.Audience) {
		v.Add("/auth/audience")
	}
	if a.ClientAuth != "" && a.ClientAuth != "basic" && a.ClientAuth != "body" {
		v.Add("/auth/clientAuth")
	}
	https := false
	switch {
	case s.URL.Value != nil:
		u, err := url.Parse(*s.URL.Value)
		https = err == nil && u.Scheme == "https"
	case s.URL.Ref != nil:
		https = s.URLScheme == "https"
	}
	if !https && (s.URL.Value != nil || s.URL.Ref != nil) {
		v.Fields = append(v.Fields, notify.FieldError{Pointer: "/url", MessageKey: "contact.url.https_required"})
	}
}

// written is a secret slot's written value ("", false when kept, cleared or absent).
func written(f *SecretField) (string, bool) {
	if f == nil || f.Value == nil {
		return "", false
	}
	return *f.Value, true
}

// checkClientCert checks the client certificate and key (#602 §3): both or neither; written
// values are PEM certificates of at most 16 KiB whose leaf is unexpired and for client
// authentication, and one unencrypted key of an accepted type that pairs with them.
func checkClientCert(v *form.Validator, t *TLS) {
	certSet, keySet := t.ClientCert != nil, t.ClientKey != nil
	cert, certW := written(t.ClientCert)
	key, keyW := written(t.ClientKey)
	switch {
	case certSet != keySet, certW != keyW:
		missing := "/tls/clientKey"
		if !certSet || (keyW && !certW) {
			missing = "/tls/clientCert"
		}
		v.Fields = append(v.Fields, notify.FieldError{Pointer: missing, MessageKey: "contact.secret.pair_required"})
		return
	case !certW:
		return
	}
	certOK := true
	switch leaf, err := parseChain(cert); {
	case err != nil:
		v.Add("/tls/clientCert")
		certOK = false
	case !time.Now().Before(leaf.NotAfter):
		v.Fields = append(v.Fields, notify.FieldError{Pointer: "/tls/clientCert", MessageKey: "contact.tls.clientCert.expired"})
		certOK = false
	case !clientEKU(leaf):
		v.Add("/tls/clientCert")
		certOK = false
	}
	if !keyOK(key) {
		v.Add("/tls/clientKey")
		return
	}
	if _, err := tls.X509KeyPair([]byte(cert), []byte(key)); certOK && err != nil {
		v.Fields = append(v.Fields, notify.FieldError{Pointer: "/tls/clientKey", MessageKey: "contact.tls.clientKey.mismatch"})
	}
}

// parseChain parses at most 16 KiB of PEM certificates and returns the first (the leaf).
func parseChain(s string) (*x509.Certificate, error) {
	if len(s) > maxClientPEM {
		return nil, errors.New("webhook: client certificate over 16 KiB")
	}
	var leaf *x509.Certificate
	rest := []byte(s)
	for {
		var b *pem.Block
		b, rest = pem.Decode(rest)
		if b == nil {
			break
		}
		if b.Type != "CERTIFICATE" {
			return nil, errors.New("webhook: not a certificate")
		}
		c, err := x509.ParseCertificate(b.Bytes)
		if err != nil {
			return nil, err
		}
		if leaf == nil {
			leaf = c
		}
	}
	if leaf == nil || len(bytes.TrimSpace(rest)) > 0 {
		return nil, errors.New("webhook: no certificate")
	}
	return leaf, nil
}

// clientEKU reports whether the leaf may authenticate a client: no extended key usage, client
// authentication, or any.
func clientEKU(c *x509.Certificate) bool {
	if len(c.ExtKeyUsage) == 0 && len(c.UnknownExtKeyUsage) == 0 {
		return true
	}
	for _, u := range c.ExtKeyUsage {
		if u == x509.ExtKeyUsageClientAuth || u == x509.ExtKeyUsageAny {
			return true
		}
	}
	return false
}

// keyOK reports whether s is one unencrypted PEM private key: RSA of at least 2048 bits, ECDSA
// on P-256, P-384 or P-521, or Ed25519.
func keyOK(s string) bool {
	if len(s) > maxClientPEM {
		return false
	}
	b, rest := pem.Decode([]byte(s))
	if b == nil || len(bytes.TrimSpace(rest)) > 0 || b.Headers["Proc-Type"] != "" || strings.Contains(b.Type, "ENCRYPTED") {
		return false
	}
	var k any
	var err error
	switch b.Type {
	case "PRIVATE KEY":
		k, err = x509.ParsePKCS8PrivateKey(b.Bytes)
	case "RSA PRIVATE KEY":
		k, err = x509.ParsePKCS1PrivateKey(b.Bytes)
	case "EC PRIVATE KEY":
		k, err = x509.ParseECPrivateKey(b.Bytes)
	default:
		return false
	}
	if err != nil {
		return false
	}
	switch k := k.(type) {
	case *rsa.PrivateKey:
		return k.N.BitLen() >= 2048
	case *ecdsa.PrivateKey:
		n := k.Curve.Params().Name
		return n == "P-256" || n == "P-384" || n == "P-521"
	case ed25519.PrivateKey:
		return true
	}
	return false
}

var errNotStored = errors.New("webhook: a secret setting is not a stored reference")

// errNotObject is SecretSlots' error for settings that are not a JSON object.
var errNotObject = errors.New("webhook: the settings are not a JSON object")

// SecretSlots lists the secret slots the shape of raw implies (#600, notify.SecretLayout): url
// always; /headers/<i>/secretValue (header.<lower name>) for each header object without a plain
// value; /auth/password for basic, /auth/token for bearer and /auth/clientSecret
// (auth.client_secret) for oauth2 auth; /signing/secret when signing is an object; /tls/clientCert
// (tls.cert) and /tls/clientKey (tls.key) when tls is an object (#602). A slot's content is never
// read.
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
		case "oauth2":
			out = append(out, notify.SecretSlot{Pointer: "/auth/clientSecret", Key: "auth.client_secret"})
		}
	}
	var signing map[string]json.RawMessage
	if json.Unmarshal(s["signing"], &signing) == nil && signing != nil {
		out = append(out, notify.SecretSlot{Pointer: "/signing/secret", Key: "signing.secret"})
	}
	var tlsM map[string]json.RawMessage
	if json.Unmarshal(s["tls"], &tlsM) == nil && tlsM != nil {
		out = append(out, notify.SecretSlot{Pointer: "/tls/clientCert", Key: "tls.cert"}, notify.SecretSlot{Pointer: "/tls/clientKey", Key: "tls.key"})
	}
	return out, nil
}

// SecretRefs maps each secret key to its stored ref: url, header.<lower name>, auth.password,
// auth.token, auth.client_secret, signing.secret, tls.cert and tls.key.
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
		case "oauth2":
			if err := put("auth.client_secret", a.ClientSecret); err != nil {
				return nil, err
			}
		}
	}
	if s.Signing != nil {
		if err := put("signing.secret", &s.Signing.Secret); err != nil {
			return nil, err
		}
	}
	if t := s.TLS; t != nil && (t.ClientCert != nil || t.ClientKey != nil) {
		if err := put("tls.cert", t.ClientCert); err != nil {
			return nil, err
		}
		if err := put("tls.key", t.ClientKey); err != nil {
			return nil, err
		}
	}
	return out, nil
}
