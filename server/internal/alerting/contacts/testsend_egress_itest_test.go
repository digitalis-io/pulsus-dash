//go:build itest

package contacts_test

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets/secretstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// fakeResolver resolves the names it holds; any other does not exist.
type fakeResolver map[string][]netip.Addr

func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if a, ok := f[strings.ToLower(host)]; ok {
		return a, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

// The addresses the names below resolve to: never in an answer, a log or a row.
const (
	hiddenPrivate = "10.77.66.55"
	hiddenCluster = "198.18.7.9"
)

// refusingEgress is a client under p whose names resolve to blocked addresses. Loopback is
// excepted, for the token endpoints.
func (e *env) refusingEgress(p egress.Policy) *egress.Client {
	p.ClusterCIDRs = []netip.Prefix{netip.MustParsePrefix("198.18.0.0/15")}
	p.Exceptions = map[core.OrgID][]netip.Prefix{e.org: {netip.MustParsePrefix("127.0.0.0/8")}}
	return egress.New(p, egress.Options{Resolver: fakeResolver{
		"private.example.test": {netip.MustParseAddr(hiddenPrivate)},
		"cluster.example.test": {netip.MustParseAddr(hiddenCluster)},
		"token.example.test":   {netip.MustParseAddr(hiddenPrivate)},
	}})
}

func pushSettings(t *testing.T, endpoint string) map[string]any {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]any{"subscription": map[string]any{"endpoint": value(endpoint), "keys": map[string]any{
		"p256dh": value(base64.RawURLEncoding.EncodeToString(k.PublicKey().Bytes())),
		"auth":   value(base64.RawURLEncoding.EncodeToString(make([]byte, 16)))}}, "urgency": "auto"}
}

// TestTestSendEgressRefused (#767, T16-028, T18-021): a test the egress policy refused answers
// class internal, the rule that refused it and the host that was saved, for every kind and for
// the OAuth2 token URL. A cluster address reads as any other blocked one, and neither the
// resolved address nor the rest of the URL is in an answer, a log or a row.
func TestTestSendEgressRefused(t *testing.T) {
	const path = "path-SENTINEL-0123"
	oauth := func(url, token string) map[string]any {
		return map[string]any{"url": value(url), "auth": map[string]any{"kind": "oauth2", "tokenUrl": token, "clientId": "dash",
			"clientSecret": value("client-secret-0123")}}
	}
	mail := map[string]any{"host": "Private.example.test", "port": 465, "security": "tls", "from": "alerts@example.test", "to": []any{"ops@example.test"}}
	pd := func() map[string]any { return map[string]any{"routingKey": value(strings.Repeat("ab", 16))} }
	open := egress.Policy{Mode: egress.ModeOpen}
	listed := egress.Policy{Mode: egress.ModeAllowlist, AllowHosts: []string{"private.example.test"}}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.setActivation(t, "active", -1)
			for _, tc := range []struct {
				name         string
				policy       egress.Policy
				kind         string
				settings     map[string]any
				reason, host string
			}{
				{"literal", open, "webhook", map[string]any{"url": value("https://10.77.66.44:8443/" + path)}, "egress_address", "10.77.66.44"},
				{"name", open, "webhook", map[string]any{"url": value("https://private.example.test/" + path)}, "egress_address", "private.example.test"},
				{"cluster", open, "webhook", map[string]any{"url": value("https://cluster.example.test/" + path)}, "egress_address", "cluster.example.test"},
				{"listed", listed, "webhook", map[string]any{"url": value("https://private.example.test/" + path)}, "egress_address", "private.example.test"},
				{"unlisted", listed, "webhook", map[string]any{"url": value("https://other.example.test/" + path)}, "egress_host", "other.example.test"},
				{"off", egress.Policy{Mode: egress.ModeDeny}, "webhook", map[string]any{"url": value("https://other.example.test/" + path)}, "egress_mode", "other.example.test"},
				{"slack", open, "slack", map[string]any{"url": value("https://private.example.test/" + path)}, "egress_address", "private.example.test"},
				{"http", open, "slack", map[string]any{"url": value("http://private.example.test/" + path)}, "egress_scheme", "private.example.test"},
				{"teams", open, "teams", map[string]any{"url": value("https://private.example.test/" + path)}, "egress_address", "private.example.test"},
				{"push", open, "push", pushSettings(t, "https://private.example.test/"+path), "egress_address", "private.example.test"},
				{"email", open, "email", mail, "egress_address", "private.example.test"},
				{"pagerduty", egress.Policy{Mode: egress.ModeAllowlist, AllowHTTP: true}, "pagerduty", pd(), "egress_host", "127.0.0.1"},
				{"token", open, "webhook", oauth("https://other.example.test/"+path, "https://token.example.test/"+path), "egress_address", "token.example.test"},
				{"unlisted-token", listed, "webhook", oauth("https://private.example.test/"+path, "https://token.example.test/"+path), "egress_host", "token.example.test"},
			} {
				w := e.workerWith(t, e.db, 2, nil, e.refusingEgress(tc.policy))
				e.create(t, cp{UID: tc.name, Name: tc.name, Delivery: map[string]any{"timeoutSeconds": 10},
					Integrations: []map[string]any{{"uid": "a1", "kind": tc.kind, "settings": tc.settings}}})
				r := e.test(t, tc.name, "a1")
				only(t, r)
				if r.status != http.StatusOK || r.body["outcome"] != "failed" || r.body["class"] != "internal" || r.body["reason"] != tc.reason || r.body["host"] != tc.host {
					t.Errorf("%s: %d %s, want failed internal %s with host %s", tc.name, r.status, r.raw, tc.reason, tc.host)
				}
				if n := e.count(t, "SELECT count(*) FROM delivery_jobs WHERE status = 'pending'"); n != 0 {
					t.Errorf("%s: %d jobs pending, want the refusal final", tc.name, n)
				}
				w.stop()
			}
			hay := e.dump(t)
			for _, hidden := range []string{hiddenPrivate, hiddenCluster} {
				secretstest.AssertAbsent(t, []byte(hidden), hay...)
			}
			// hay is the rows, the logs, then the answers. The URL's path is sealed; a token URL is a
			// plain setting, so only the logs and the test answers must not hold it.
			secretstest.AssertAbsent(t, []byte(path), hay[1])
			for _, h := range hay[2:] {
				if bytes.Contains(h, []byte(`"outcome"`)) && (bytes.Contains(h, []byte(path)) || bytes.Contains(h, []byte("cidr"))) {
					t.Errorf("answer %s names the URL's path or the address rule", h)
				}
			}
			// Another failure names no host: an unknown name is class dns, as before.
			w := e.workerWith(t, e.db, 2, nil, e.refusingEgress(open))
			defer w.stop()
			e.create(t, newCP("unknown", 10, map[string]any{"url": value("https://nowhere.example.test/x")}))
			r := e.test(t, "unknown", "a1")
			if _, ok := r.body["host"]; ok || r.body["class"] != "dns" || r.body["reason"] != nil {
				t.Errorf("unknown name: %s, want class dns with no reason or host", r.raw)
			}
		})
	}
}

// TestTestSendRefusedHostOfThatVersion (#767): a contact point saved while its test was in flight
// may have another host than the one refused, so the answer has none.
func TestTestSendRefusedHostOfThatVersion(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			e.create(t, newCP("moved", 10, map[string]any{"url": value("https://private.example.test/x")}))
			first := make(chan resp, 1)
			go func() { first <- e.test(t, "moved", "a1") }()
			waitFor(t, 5*time.Second, "the test job", func() bool { return e.jobs(t) == 1 })
			put := newCP("moved", 10, map[string]any{"url": value("https://cluster.example.test/x")})
			if r := e.do(t, http.MethodPut, cpRoute+"/moved", put.json(t), "If-Match", `"1"`); r.status != http.StatusOK {
				t.Fatalf("save: %d %s", r.status, r.raw)
			}
			w := e.workerWith(t, e.db, 2, nil, e.refusingEgress(egress.Policy{Mode: egress.ModeOpen}))
			defer w.stop()
			r := <-first
			if _, ok := r.body["host"]; ok || r.body["reason"] != "egress_address" {
				t.Errorf("answer %s, want egress_address without a host", r.raw)
			}
		})
	}
}
