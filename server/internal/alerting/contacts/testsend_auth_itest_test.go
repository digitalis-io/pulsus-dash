//go:build itest

package contacts_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The test send and the leakage checks of webhook client certificates and OAuth2 (#602, T16-028,
// T18-030), and the ordinary webhook left as it was.

// clientPairPEM is a self-signed client certificate (common name cn) and its key, both PEM.
func clientPairPEM(t *testing.T, cn string) (certPEM, keyPEM string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kd, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kd}))
}

// tokenEndpoint is a TLS token endpoint answering token with expires_in 3600 (code 200), or
// code with an OAuth2 error body; it counts its requests.
func tokenEndpoint(t *testing.T, code int, token string, n *atomic.Int64) *receiver {
	t.Helper()
	return newReceiver(t, func(_ int, w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		n.Add(1)
		if code != http.StatusOK {
			w.WriteHeader(code)
			_, _ = io.WriteString(w, `{"error":"invalid_client"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"`+token+`","token_type":"Bearer","expires_in":3600}`)
	})
}

// memberTree is every member name of a JSON value, as sorted "/path" strings (array indices
// dropped).
func memberTree(v any, prefix string, out *[]string) {
	switch x := v.(type) {
	case map[string]any:
		for k, c := range x {
			*out = append(*out, prefix+"/"+k)
			memberTree(c, prefix+"/"+k, out)
		}
	case []any:
		for _, c := range x {
			memberTree(c, prefix, out)
		}
	}
}

// sortedCSV sorts a comma-separated list.
func sortedCSV(s string) string {
	xs := strings.Split(s, ",")
	sort.Strings(xs)
	return strings.Join(xs, ",")
}

func membersOf(t *testing.T, raw string) string {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		t.Fatal(err)
	}
	var out []string
	memberTree(v, "", &out)
	sort.Strings(out)
	return strings.Join(out, ",")
}

// TestOrdinaryWebhookUnchanged (#602 §8 risk 2): a basic-auth, signed webhook with a CA is
// stored and read with exactly the members it had before, and its jobs are not hidden.
func TestOrdinaryWebhookUnchanged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.worker(t)
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			settings := hookTo(t, rc, map[string]any{"auth": map[string]any{"kind": "basic", "username": "alerts", "password": value("pw-0123")},
				"signing": map[string]any{"secret": value("0123456789abcdef")}})
			e.create(t, newCP("plain", 10, settings))
			const golden = "/disabled,/kind,/settings,/settings/auth,/settings/auth/kind,/settings/auth/password," +
				"/settings/auth/password/ref,/settings/auth/username,/settings/signing,/settings/signing/secret," +
				"/settings/signing/secret/ref,/settings/tls,/settings/tls/caCertPem,/settings/url,/settings/url/ref,/uid"
			if got := membersOf(t, e.stored(t, "plain")); got != sortedCSV(golden) {
				t.Errorf("stored members after create:\n%s\nwant\n%s", got, golden)
			}
			edit := newCP("plain", 10, map[string]any{"tls": map[string]any{"caCertPem": rc.pemOf()},
				"auth": map[string]any{"kind": "basic", "username": "alerts2"}, "signing": map[string]any{"header": "X-Sig"}})
			if r := e.do(t, http.MethodPut, cpRoute+"/plain", edit.json(t), "If-Match", `"1"`); r.status != http.StatusOK {
				t.Fatalf("edit: %d %s", r.status, r.raw)
			}
			want := strings.Replace(golden, "/settings/signing/secret/ref,", "/settings/signing/header,/settings/signing/secret/ref,", 1)
			want = strings.Replace(want, "/settings/signing,/settings/signing/header,", "/settings/signing,/settings/signing/header,", 1)
			if got := membersOf(t, e.stored(t, "plain")); got != sortedCSV(want) {
				t.Errorf("stored members after edit:\n%s\nwant\n%s", got, sortedCSV(want))
			}
			g := e.do(t, http.MethodGet, cpRoute+"/plain", "")
			if s := string(g.raw); strings.Contains(s, "urlScheme") || strings.Contains(s, "binding") || strings.Contains(s, "clientCert") {
				t.Errorf("read answer has a new member: %s", s)
			}
			r := e.test(t, "plain", "a1")
			if r.body["outcome"] != "success" {
				t.Fatalf("test send: %d %s", r.status, r.raw)
			}
			if n := e.count(t, "SELECT count(*) FROM delivery_jobs WHERE needs_webhook_auth"); n != 0 {
				t.Errorf("%d jobs need webhook_auth_v1, want 0", n)
			}
		})
	}
}

// TestTestSendOAuth2 (#602, T16-028): a test send requests a fresh token even with one cached; a
// token failure answers class oauth2_token; a token URL moved by a row write needs the secret
// again.
func TestTestSendOAuth2(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.setActivation(t, "active", -1)
			e.worker(t)
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			var good, bad atomic.Int64
			ok := tokenEndpoint(t, http.StatusOK, "tok-0123", &good)
			e.create(t, newCP("oauth", 10, oauthSettings(t, rc, ok.URL+"/token")))
			for i := 1; i <= 2; i++ {
				r := e.test(t, "oauth", "a1")
				if r.body["outcome"] != "success" || good.Load() != int64(i) {
					t.Errorf("test send %d: %s after %d token requests, want success on a fresh token", i, r.raw, good.Load())
				}
			}
			if reqs := rc.all(); len(reqs) != 2 || reqs[0].header.Get("Authorization") != "Bearer tok-0123" {
				t.Errorf("%d receiver requests, want 2 with the token", len(reqs))
			}
			refuse := tokenEndpoint(t, http.StatusUnauthorized, "", &bad)
			e.create(t, newCP("bad", 10, oauthSettings(t, rc, refuse.URL+"/token")))
			r := e.test(t, "bad", "a1")
			if r.body["outcome"] != "failed" || r.body["class"] != "oauth2_token" {
				t.Errorf("test send with a refused secret: %s, want failed oauth2_token", r.raw)
			}
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,settings,auth,tokenUrl}',
				'"https://elsewhere.example.test/token"') WHERE uid = 'oauth'`)
			r = e.test(t, "oauth", "a1")
			if r.status != http.StatusUnprocessableEntity || !contains(fields(r), "/integrations/0/settings/auth/clientSecret contact.secret.rebind_required") {
				t.Errorf("test send after the token URL moved: %d %v, want rebind_required", r.status, fields(r))
			}
			if good.Load() != 2 {
				t.Errorf("%d token requests, want none after the token URL moved", good.Load())
			}
		})
	}
}

// TestWebhookAuthNoLeak (#602, T18-030): the client secret, the client key and the access token
// are in no log, row or answer.
func TestWebhookAuthNoLeak(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.setActivation(t, "active", -1)
			e.worker(t)
			rc := newReceiver(t, func(int, http.ResponseWriter, *http.Request) {})
			var n atomic.Int64
			const secret, token = "client-SECRET-MARKER-0123", "access-TOKEN-MARKER-0123"
			ep := tokenEndpoint(t, http.StatusOK, token, &n)
			certPEM, keyPEM := clientPairPEM(t, "pulsus-a")
			settings := hookTo(t, rc, map[string]any{"auth": map[string]any{"kind": "oauth2", "tokenUrl": ep.URL + "/token", "clientId": "dash",
				"clientSecret": value(secret)}, "tls": map[string]any{"caCertPem": rc.pemOf(), "clientCert": value(certPEM), "clientKey": value(keyPEM)}})
			e.create(t, newCP("both", 10, settings))
			if r := e.test(t, "both", "a1"); r.body["outcome"] != "success" {
				t.Fatalf("test send: %s", r.raw)
			}
			g := e.do(t, http.MethodGet, cpRoute+"/both", "")
			if g.status != http.StatusOK {
				t.Fatalf("read: %d %s", g.status, g.raw)
			}
			keyBody := strings.Split(keyPEM, "\n")[1]
			for _, marker := range []string{secret, token, keyBody} {
				secretstest.AssertAbsent(t, []byte(marker), e.dump(t)...)
			}
		})
	}
}
