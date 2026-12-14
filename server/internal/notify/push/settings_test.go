package push

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// written is a written subscription's settings with optional extra members.
func written(t *testing.T, endpoint, p256dh, auth string, extra map[string]any) json.RawMessage {
	t.Helper()
	s := map[string]any{"subscription": map[string]any{"endpoint": map[string]any{"value": endpoint},
		"keys": map[string]any{"p256dh": map[string]any{"value": p256dh}, "auth": map[string]any{"value": auth}}}}
	for k, v := range extra {
		s[k] = v
	}
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func uaKey(t *testing.T) string {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(k.PublicKey().Bytes())
}

// TestPushValidate (§3.2): valid settings pass; each rule fails with exactly its pointer and key;
// the stored settings have the three secret slots.
func TestPushValidate(t *testing.T) {
	n := New(Options{PublicURL: "https://dash.example.test"})
	key := uaKey(t)
	auth := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 16))
	ep := "https://push.example.test/wpush/v2/abc"
	ok := written(t, ep, key, auth, map[string]any{"ttlSeconds": 60, "urgency": "high"})
	if err := n.Validate(ok); err != nil {
		t.Fatalf("valid: %v", err)
	}
	if err := n.Validate(written(t, ep, key, auth, nil)); err != nil {
		t.Fatalf("valid without the optional members: %v", err)
	}
	raw, _ := base64.RawURLEncoding.DecodeString(key)
	padded := base64.URLEncoding.EncodeToString(raw)
	offCurve := base64.RawURLEncoding.EncodeToString(append([]byte{4}, bytes.Repeat([]byte{1}, 64)...))
	cases := []struct {
		name     string
		n        *Notifier
		settings json.RawMessage
		pointer  string
		key      string
	}{
		{"ftp endpoint", n, written(t, "ftp://push.example.test/x", key, auth, nil), "/subscription/endpoint", "contact.subscription.endpoint.invalid"},
		{"2049-byte endpoint", n, written(t, "https://push.example.test/"+strings.Repeat("a", 2049-len("https://push.example.test/")), key, auth, nil),
			"/subscription/endpoint", "contact.subscription.endpoint.invalid"},
		{"padded p256dh", n, written(t, ep, padded, auth, nil), "/subscription/keys/p256dh", "contact.subscription.keys.p256dh.invalid"},
		{"64-byte p256dh", n, written(t, ep, base64.RawURLEncoding.EncodeToString(raw[:64]), auth, nil), "/subscription/keys/p256dh",
			"contact.subscription.keys.p256dh.invalid"},
		{"off-curve p256dh", n, written(t, ep, offCurve, auth, nil), "/subscription/keys/p256dh", "contact.subscription.keys.p256dh.invalid"},
		{"15-byte auth", n, written(t, ep, key, base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 15)), nil), "/subscription/keys/auth",
			"contact.subscription.keys.auth.invalid"},
		{"ttl -1", n, written(t, ep, key, auth, map[string]any{"ttlSeconds": -1}), "/ttlSeconds", "contact.ttlSeconds.invalid"},
		{"ttl 2419201", n, written(t, ep, key, auth, map[string]any{"ttlSeconds": 2419201}), "/ttlSeconds", "contact.ttlSeconds.invalid"},
		{"ttl 1.5", n, written(t, ep, key, auth, map[string]any{"ttlSeconds": 1.5}), "/ttlSeconds", "contact.ttlSeconds.invalid"},
		{"urgency urgent", n, written(t, ep, key, auth, map[string]any{"urgency": "urgent"}), "/urgency", "contact.urgency.invalid"},
		{"member extra", n, written(t, ep, key, auth, map[string]any{"extra": true}), "/extra", "contact.settings.unknown"},
		{"no public URL", New(Options{}), ok, "", "contact.push.public_url_required"},
	}
	for _, c := range cases {
		var ce *notify.ConfigError
		err := c.n.Validate(c.settings)
		if !errors.As(err, &ce) || len(ce.Fields) != 1 || ce.Fields[0].Pointer != c.pointer || ce.Fields[0].MessageKey != c.key {
			t.Errorf("%s: %v, want exactly %q %s", c.name, err, c.pointer, c.key)
		}
	}
	refs := []uuid.UUID{uuid.New(), uuid.New(), uuid.New()}
	stored, _ := json.Marshal(map[string]any{"subscription": map[string]any{"endpoint": map[string]any{"ref": refs[0]},
		"keys": map[string]any{"p256dh": map[string]any{"ref": refs[1]}, "auth": map[string]any{"ref": refs[2]}}}, "ttlSeconds": 0})
	if err := n.Validate(stored); err != nil {
		t.Errorf("stored: %v", err)
	}
	slots, err := n.SecretSlots(stored)
	want := []notify.SecretSlot{{Pointer: "/subscription/endpoint", Key: "endpoint"}, {Pointer: "/subscription/keys/p256dh", Key: "p256dh"},
		{Pointer: "/subscription/keys/auth", Key: "auth"}}
	if err != nil || !slices.Equal(slots, want) {
		t.Errorf("SecretSlots = %v, %v", slots, err)
	}
	got, err := n.SecretRefs(stored)
	if err != nil || len(got) != 3 || got["endpoint"] != refs[0] || got["p256dh"] != refs[1] || got["auth"] != refs[2] {
		t.Errorf("SecretRefs = %v, %v", got, err)
	}
	if h := n.HostOf(stored, map[string][]byte{"endpoint": []byte("https://Push.Example.TEST:8443/x")}); h != "push.example.test" {
		t.Errorf("HostOf = %q", h)
	}
}
