//go:build itest

package contacts_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestPushContactPoint (#662 §3.2): a push integration saved through the API seals the endpoint
// and both keys (stored as refs, read as statuses), records the endpoint's host for the rate
// limits (notify.HostKey), keeps it on a save that keeps the endpoint, and refuses a bad key at
// its pointer.
func TestPushContactPoint(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, envOpts{})
			k, err := ecdh.P256().GenerateKey(rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			p256dh := base64.RawURLEncoding.EncodeToString(k.PublicKey().Bytes())
			auth := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 16))
			integ := func(sub map[string]any) map[string]any {
				return map[string]any{"uid": "p1", "kind": "push", "settings": map[string]any{"subscription": sub, "urgency": "auto"}}
			}
			body := cp{UID: "phone", Name: "Phone", Delivery: map[string]any{"timeoutSeconds": 10, "rateLimit": map[string]any{"count": 30, "intervalSeconds": 60}},
				Integrations: []map[string]any{integ(map[string]any{"endpoint": value("https://Push.Example.TEST/wpush/v2/abc"),
					"keys": map[string]any{"p256dh": value(p256dh), "auth": value(auth)}})}}
			r := e.create(t, body)
			stored := e.stored(t, "phone")
			slotsOnlyRefs(t, stored, "/subscription/endpoint", "/subscription/keys/p256dh", "/subscription/keys/auth")
			for _, plain := range []string{"wpush", p256dh, auth} {
				if strings.Contains(stored, plain) || strings.Contains(string(r.raw), plain) {
					t.Errorf("%q in the stored settings or the answer", plain)
				}
			}
			host := func() string {
				return storetest.QueryString(t, e.tdb.SuperURL, `SELECT coalesce(string_agg(h.integration_uid || '=' || h.host || '@' || (h.cp_version = c.version)::text, ','), '')
					FROM contact_points c LEFT JOIN notify_integration_hosts h ON h.org_id = c.org_id AND h.contact_point_id = c.id WHERE c.uid = 'phone'`)
			}
			if got := host(); got != "p1=push.example.test@true" {
				t.Errorf("host %q, want p1=push.example.test at the current version", got)
			}
			kept := body
			kept.Integrations = []map[string]any{integ(map[string]any{"keys": map[string]any{}})}
			if p := e.do(t, http.MethodPut, cpRoute+"/phone", kept.json(t), "If-Match", `"1"`); p.status != http.StatusOK {
				t.Fatalf("keep: %d %s", p.status, p.raw)
			}
			slotsOnlyRefs(t, e.stored(t, "phone"), "/subscription/endpoint", "/subscription/keys/p256dh", "/subscription/keys/auth")
			if got := host(); got != "p1=push.example.test@true" {
				t.Errorf("after a keeping save: host %q", got)
			}
			bad := body
			bad.Integrations = []map[string]any{integ(map[string]any{"endpoint": value("https://push.example.test/x"),
				"keys": map[string]any{"p256dh": value(p256dh[:10]), "auth": value(auth)}})}
			// The keeping save changed nothing, so the version is still 1.
			p := e.do(t, http.MethodPut, cpRoute+"/phone", bad.json(t), "If-Match", `"1"`)
			if p.status != http.StatusUnprocessableEntity || !strings.Contains(string(p.raw), "/integrations/0/settings/subscription/keys/p256dh") ||
				!strings.Contains(string(p.raw), "contact.subscription.keys.p256dh.invalid") {
				t.Errorf("bad key: %d %s", p.status, p.raw)
			}
		})
	}
}
