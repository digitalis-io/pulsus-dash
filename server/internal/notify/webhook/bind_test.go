package webhook

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// certOpts are a generated client certificate's options.
type certOpts struct {
	notAfter time.Time
	eku      []x509.ExtKeyUsage
	rsaBits  int // 0: ECDSA P-256
}

// clientPair is a self-signed client certificate and its key, both PEM.
func clientPair(t *testing.T, o certOpts) (certPEM, keyPEM string) {
	t.Helper()
	if o.notAfter.IsZero() {
		o.notAfter = time.Now().Add(24 * time.Hour)
	}
	if o.eku == nil {
		o.eku = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}
	}
	var pub, priv any
	var keyBlock *pem.Block
	if o.rsaBits > 0 {
		k, err := rsa.GenerateKey(rand.Reader, o.rsaBits)
		if err != nil {
			t.Fatal(err)
		}
		pub, priv = &k.PublicKey, k
		keyBlock = &pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)}
	} else {
		k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		pub, priv = &k.PublicKey, k
		der, err := x509.MarshalPKCS8PrivateKey(k)
		if err != nil {
			t.Fatal(err)
		}
		keyBlock = &pem.Block{Type: "PRIVATE KEY", Bytes: der}
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "pulsus-a"},
		NotBefore: o.notAfter.Add(-48 * time.Hour), NotAfter: o.notAfter, ExtKeyUsage: o.eku, KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, pub, priv)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(keyBlock))
}

// fieldsOf is Validate's field errors ("" when valid).
func fieldsOf(t *testing.T, n *Notifier, settings string) []notify.FieldError {
	t.Helper()
	err := n.Validate(json.RawMessage(settings))
	if err == nil {
		return nil
	}
	var ce *notify.ConfigError
	if !errors.As(err, &ce) {
		t.Fatalf("Validate = %v, want *notify.ConfigError", err)
	}
	return ce.Fields
}

func hasField(fs []notify.FieldError, pointer, key string) bool {
	for _, f := range fs {
		if f.Pointer == pointer && f.MessageKey == key {
			return true
		}
	}
	return false
}

const oauthURL = `"url":{"value":"https://hook.example.test/x"}`

// oauth2 is OAuth2 settings with extra auth members.
func oauth2(extra string) string {
	auth := `"kind":"oauth2","tokenUrl":"https://idp.example.test/token","clientId":"dash","clientSecret":{"value":"s3cret"}`
	if extra != "" {
		auth += "," + extra
	}
	return `{` + oauthURL + `,"auth":{` + auth + `}}`
}

// TestValidateOAuth2 (#602 §3): every OAuth2 member's rule, at its pointer with its key.
func TestValidateOAuth2(t *testing.T) {
	n := New(Options{})
	scopes := make([]string, 21)
	for i := range scopes {
		scopes[i] = `"s` + string(rune('a'+i)) + `"`
	}
	cases := []struct{ name, settings, pointer, key string }{
		{"no tokenUrl", `{` + oauthURL + `,"auth":{"kind":"oauth2","clientId":"dash","clientSecret":{"value":"s"}}}`, "/auth/tokenUrl", "contact.auth.tokenUrl.invalid"},
		{"http tokenUrl", strings.Replace(oauth2(""), "https://idp", "http://idp", 1), "/auth/tokenUrl", "contact.auth.tokenUrl.invalid"},
		{"fragment", strings.Replace(oauth2(""), "/token", "/token#f", 1), "/auth/tokenUrl", "contact.auth.tokenUrl.invalid"},
		{"userinfo", strings.Replace(oauth2(""), "https://idp", "https://u:p@idp", 1), "/auth/tokenUrl", "contact.auth.tokenUrl.invalid"},
		{"no clientId", strings.Replace(oauth2(""), `"clientId":"dash",`, "", 1), "/auth/clientId", "contact.auth.clientId.invalid"},
		{"clientId control", strings.Replace(oauth2(""), `"clientId":"dash"`, `"clientId":"da\u0001sh"`, 1), "/auth/clientId", "contact.auth.clientId.invalid"},
		{"clientId 257", strings.Replace(oauth2(""), `"clientId":"dash"`, `"clientId":"`+strings.Repeat("c", 257)+`"`, 1), "/auth/clientId", "contact.auth.clientId.invalid"},
		{"no clientSecret", strings.Replace(oauth2(""), `,"clientSecret":{"value":"s3cret"}`, "", 1), "/auth/clientSecret", "contact.auth.clientSecret.invalid"},
		{"clientSecret CR", strings.Replace(oauth2(""), `s3cret`, `s3\rcret`, 1), "/auth/clientSecret", "contact.auth.clientSecret.invalid"},
		{"clientSecret 4097", strings.Replace(oauth2(""), `s3cret`, strings.Repeat("s", 4097), 1), "/auth/clientSecret", "contact.auth.clientSecret.invalid"},
		{"21 scopes", oauth2(`"scopes":[` + strings.Join(scopes, ",") + `]`), "/auth/scopes", "contact.auth.scopes.invalid"},
		{"duplicate scope", oauth2(`"scopes":["a","a"]`), "/auth/scopes", "contact.auth.scopes.invalid"},
		{"scope with a quote", oauth2(`"scopes":["a\"b"]`), "/auth/scopes", "contact.auth.scopes.invalid"},
		{"scope with a space", oauth2(`"scopes":["a b"]`), "/auth/scopes", "contact.auth.scopes.invalid"},
		{"audience control", oauth2(`"audience":"a\nb"`), "/auth/audience", "contact.auth.audience.invalid"},
		{"audience 2049", oauth2(`"audience":"` + strings.Repeat("a", 2049) + `"`), "/auth/audience", "contact.auth.audience.invalid"},
		{"clientAuth", oauth2(`"clientAuth":"jwt"`), "/auth/clientAuth", "contact.auth.clientAuth.invalid"},
		{"kind", `{` + oauthURL + `,"auth":{"kind":"oauth3"}}`, "/auth/kind", "contact.auth.kind.invalid"},
		{"username with oauth2", oauth2(`"username":"u"`), "/auth/username", "secret.inactive"},
		{"password with oauth2", oauth2(`"password":{"value":"p"}`), "/auth/password", "secret.inactive"},
		{"token with oauth2", oauth2(`"token":{"value":"t0123456789"}`), "/auth/token", "secret.inactive"},
		{"clientSecret with bearer", `{` + oauthURL + `,"auth":{"kind":"bearer","token":{"value":"t0123456789"},"clientSecret":{"value":"s"}}}`, "/auth/clientSecret", "secret.inactive"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if fs := fieldsOf(t, n, tc.settings); !hasField(fs, tc.pointer, tc.key) {
				t.Errorf("fields %+v, want {%s %s}", fs, tc.pointer, tc.key)
			}
		})
	}
	for _, ok := range []string{oauth2(""), oauth2(`"scopes":["read:alerts","write"],"audience":"https://api.example.test","clientAuth":"body"`),
		strings.Replace(oauth2(""), `{"value":"s3cret"}`, `{"ref":"01890000-0000-7000-8000-0000000000a2"}`, 1)} {
		if fs := fieldsOf(t, n, ok); len(fs) > 0 {
			t.Errorf("valid settings %s: %+v", ok, fs)
		}
	}
}

// tlsSettings is settings with a tls object of the given members.
func tlsSettings(members string) string {
	return `{` + oauthURL + `,"tls":{` + members + `}}`
}

func pemMember(name, v string) string {
	b, _ := json.Marshal(v)
	return `"` + name + `":{"value":` + string(b) + `}`
}

// TestValidateClientCert (#602 §3): a written client certificate and key are checked; the pair is
// both or neither.
func TestValidateClientCert(t *testing.T) {
	n := New(Options{})
	cert, key := clientPair(t, certOpts{})
	cert2, key2 := clientPair(t, certOpts{})
	expired, expiredKey := clientPair(t, certOpts{notAfter: time.Now().Add(-time.Hour)})
	server, serverKey := clientPair(t, certOpts{eku: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}})
	anyEKU, anyKey := clientPair(t, certOpts{eku: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}})
	weak, weakKey := clientPair(t, certOpts{rsaBits: 1024})
	rsaCert, rsaKey := clientPair(t, certOpts{rsaBits: 2048})
	blk, _ := pem.Decode([]byte(key))
	encrypted := string(pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: blk.Bytes}))
	legacyEnc := string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Headers: map[string]string{"Proc-Type": "4,ENCRYPTED",
		"DEK-Info": "AES-256-CBC,00000000000000000000000000000000"}, Bytes: blk.Bytes}))
	cases := []struct{ name, settings, pointer, key string }{
		{"mismatched pair", tlsSettings(pemMember("clientCert", cert) + "," + pemMember("clientKey", key2)), "/tls/clientKey", "contact.tls.clientKey.mismatch"},
		{"expired leaf", tlsSettings(pemMember("clientCert", expired) + "," + pemMember("clientKey", expiredKey)), "/tls/clientCert", "contact.tls.clientCert.expired"},
		{"serverAuth EKU", tlsSettings(pemMember("clientCert", server) + "," + pemMember("clientKey", serverKey)), "/tls/clientCert", "contact.tls.clientCert.invalid"},
		{"encrypted key", tlsSettings(pemMember("clientCert", cert) + "," + pemMember("clientKey", encrypted)), "/tls/clientKey", "contact.tls.clientKey.invalid"},
		{"legacy encrypted key", tlsSettings(pemMember("clientCert", cert) + "," + pemMember("clientKey", legacyEnc)), "/tls/clientKey", "contact.tls.clientKey.invalid"},
		{"RSA 1024", tlsSettings(pemMember("clientCert", weak) + "," + pemMember("clientKey", weakKey)), "/tls/clientKey", "contact.tls.clientKey.invalid"},
		{"two keys", tlsSettings(pemMember("clientCert", cert) + "," + pemMember("clientKey", key+key)), "/tls/clientKey", "contact.tls.clientKey.invalid"},
		{"not a certificate", tlsSettings(pemMember("clientCert", testPEMBad) + "," + pemMember("clientKey", key)), "/tls/clientCert", "contact.tls.clientCert.invalid"},
		{"over 16 KiB", tlsSettings(pemMember("clientCert", strings.Repeat(cert, 1+maxClientPEM/len(cert))) + "," + pemMember("clientKey", key)), "/tls/clientCert", "contact.tls.clientCert.invalid"},
		{"half pair", tlsSettings(pemMember("clientCert", cert)), "/tls/clientKey", "contact.secret.pair_required"},
		{"half pair, key kept", tlsSettings(pemMember("clientCert", cert) + `,"clientKey":{"ref":"01890000-0000-7000-8000-0000000000a3"}`), "/tls/clientKey", "contact.secret.pair_required"},
		{"key only", tlsSettings(pemMember("clientKey", key)), "/tls/clientCert", "contact.secret.pair_required"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if fs := fieldsOf(t, n, tc.settings); !hasField(fs, tc.pointer, tc.key) {
				t.Errorf("fields %+v, want {%s %s}", fs, tc.pointer, tc.key)
			}
		})
	}
	for _, ok := range []string{tlsSettings(pemMember("clientCert", cert) + "," + pemMember("clientKey", key)),
		tlsSettings(pemMember("clientCert", cert2+cert) + "," + pemMember("clientKey", key2)),
		tlsSettings(pemMember("clientCert", anyEKU) + "," + pemMember("clientKey", anyKey)),
		tlsSettings(pemMember("clientCert", rsaCert) + "," + pemMember("clientKey", rsaKey)),
		tlsSettings(`"clientCert":{"ref":"01890000-0000-7000-8000-0000000000a2"},"clientKey":{"ref":"01890000-0000-7000-8000-0000000000a3"}`)} {
		if fs := fieldsOf(t, n, ok); len(fs) > 0 {
			t.Errorf("valid settings: %+v", fs)
		}
	}
}

// tree decodes settings JSON into the map BindSecrets gets.
func tree(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func memberAt(m map[string]any, path ...string) any {
	var v any = m
	for _, p := range path {
		mm, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = mm[p]
	}
	return v
}

// TestBindSecretsOAuth2 (#602 §3, T18-030): a written client secret is bound to its token
// endpoint and CAs; a kept one must still match; urlScheme and clientCertNotAfter are derived from
// written values and copied when kept, never taken from a client.
func TestBindSecretsOAuth2(t *testing.T) {
	n := New(Options{})
	want := Binding("https://idp.example.test/token", "")
	if !strings.HasPrefix(want, "v1:") || len(want) != 3+64 {
		t.Fatalf("Binding %q, want v1: and 64 hex digits", want)
	}
	if Binding("https://idp.example.test/token", "x") == want || Binding("https://idp.example.test/token2", "") == want {
		t.Error("the binding does not depend on the token URL and the CAs")
	}
	// A written secret and url: bound; the client's own read-only values are dropped.
	s := tree(t, `{"url":{"value":"https://hook.example.test/x"},"urlScheme":"http",
		"auth":{"kind":"oauth2","tokenUrl":"https://idp.example.test/token","clientId":"dash","clientSecret":{"value":"s"},"binding":"v1:forged"}}`)
	if bad := n.BindSecrets(s, nil); len(bad) > 0 {
		t.Fatalf("BindSecrets: %+v", bad)
	}
	if memberAt(s, "auth", "binding") != want || memberAt(s, "urlScheme") != "https" {
		t.Errorf("binding %v urlScheme %v, want %s and https", memberAt(s, "auth", "binding"), memberAt(s, "urlScheme"), want)
	}
	stored := s
	// Kept with the same token URL: the stored binding and scheme are kept.
	kept := tree(t, `{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"},
		"auth":{"kind":"oauth2","tokenUrl":"https://idp.example.test/token","clientId":"dash","clientSecret":{"ref":"01890000-0000-7000-8000-0000000000a2"}}}`)
	if bad := n.BindSecrets(kept, stored); len(bad) > 0 {
		t.Fatalf("BindSecrets kept: %+v", bad)
	}
	if memberAt(kept, "auth", "binding") != want || memberAt(kept, "urlScheme") != "https" {
		t.Errorf("kept: binding %v urlScheme %v", memberAt(kept, "auth", "binding"), memberAt(kept, "urlScheme"))
	}
	raw, _ := json.Marshal(kept)
	if !n.SecretsBound(raw) {
		t.Error("SecretsBound false for bound settings")
	}
	// The token URL changed with the secret kept: rebind_required.
	moved := tree(t, `{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"},
		"auth":{"kind":"oauth2","tokenUrl":"https://evil.example.test/token","clientId":"dash","clientSecret":{"ref":"01890000-0000-7000-8000-0000000000a2"}}}`)
	if bad := n.BindSecrets(moved, stored); len(bad) != 1 || bad[0].Pointer != "/auth/clientSecret" || bad[0].MessageKey != "contact.secret.rebind_required" {
		t.Errorf("BindSecrets moved: %+v, want rebind_required at /auth/clientSecret", bad)
	}
	// A row write that moved the token URL: no longer bound.
	raw, _ = json.Marshal(map[string]any{"url": map[string]any{"ref": "01890000-0000-7000-8000-0000000000a1"}, "urlScheme": "https",
		"auth": map[string]any{"kind": "oauth2", "tokenUrl": "https://evil.example.test/token", "clientId": "dash", // #nosec G101 -- test settings
			"clientSecret": map[string]any{"ref": "01890000-0000-7000-8000-0000000000a2"}, "binding": want}})
	if n.SecretsBound(raw) {
		t.Error("SecretsBound true after the token URL moved")
	}
	if !n.SecretsBound(json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"}}`)) {
		t.Error("SecretsBound false without OAuth2")
	}
	// Ordinary settings gain no member.
	plain := tree(t, `{"url":{"value":"https://hook.example.test/x"},"auth":{"kind":"bearer","token":{"value":"t0123456789"}},"tls":{"caCertPem":""}}`)
	if bad := n.BindSecrets(plain, nil); len(bad) > 0 || memberAt(plain, "urlScheme") != nil || memberAt(plain, "auth", "binding") != nil ||
		memberAt(plain, "tls", "clientCertNotAfter") != nil {
		t.Errorf("ordinary settings after BindSecrets: %v, %+v", plain, bad)
	}
	// The client certificate's expiry: from the written leaf, copied when kept.
	cert, key := clientPair(t, certOpts{notAfter: time.Date(2027, 6, 1, 0, 0, 0, 0, time.UTC)})
	c := tree(t, `{"url":{"value":"https://hook.example.test/x"},"tls":{`+pemMember("clientCert", cert)+","+pemMember("clientKey", key)+
		`,"clientCertNotAfter":"2099-01-01T00:00:00Z"}}`)
	if bad := n.BindSecrets(c, nil); len(bad) > 0 || memberAt(c, "tls", "clientCertNotAfter") != "2027-06-01T00:00:00Z" {
		t.Errorf("clientCertNotAfter %v (%+v), want 2027-06-01T00:00:00Z", memberAt(c, "tls", "clientCertNotAfter"), bad)
	}
	ck := tree(t, `{"url":{"ref":"01890000-0000-7000-8000-0000000000a1"},"tls":{"clientCert":{"ref":"01890000-0000-7000-8000-0000000000a4"},"clientKey":{"ref":"01890000-0000-7000-8000-0000000000a5"}}}`)
	if bad := n.BindSecrets(ck, c); len(bad) > 0 || memberAt(ck, "tls", "clientCertNotAfter") != "2027-06-01T00:00:00Z" {
		t.Errorf("kept clientCertNotAfter %v (%+v)", memberAt(ck, "tls", "clientCertNotAfter"), bad)
	}
}

// TestOAuth2SecretSlots (#602 §3): the client secret is a slot with OAuth2, the client
// certificate and key whenever tls is an object.
func TestOAuth2SecretSlots(t *testing.T) {
	n := New(Options{})
	slots, err := n.SecretSlots(json.RawMessage(`{"url":{},"auth":{"kind":"oauth2"},"tls":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, s := range slots {
		got[s.Pointer] = s.Key
	}
	if got["/auth/clientSecret"] != "auth.client_secret" || got["/tls/clientCert"] != "tls.cert" || got["/tls/clientKey"] != "tls.key" {
		t.Errorf("slots %v, want auth.client_secret, tls.cert and tls.key", got)
	}
	slots, _ = n.SecretSlots(json.RawMessage(`{"url":{},"auth":{"kind":"bearer"}}`))
	for _, s := range slots {
		if s.Key == "auth.client_secret" || strings.HasPrefix(s.Key, "tls.") {
			t.Errorf("slot %+v without OAuth2 or tls", s)
		}
	}
	if keys := n.TokenKeys(json.RawMessage(oauth2(""))); strings.Join(keys, ",") != "url,auth.client_secret" {
		t.Errorf("TokenKeys %v, want url and auth.client_secret", keys)
	}
	if keys := n.TokenKeys(json.RawMessage(`{` + oauthURL + `}`)); keys != nil {
		t.Errorf("TokenKeys without OAuth2 %v, want none", keys)
	}
}
