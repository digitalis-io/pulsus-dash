package email

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// with returns the base settings with the given members replaced (nil deletes).
func with(kv ...any) map[string]any {
	s := baseSettings()
	for i := 0; i+1 < len(kv); i += 2 {
		if kv[i+1] == nil {
			delete(s, kv[i].(string))
			continue
		}
		s[kv[i].(string)] = kv[i+1]
	}
	return s
}

func addrs(n int) []any {
	out := make([]any, n)
	for i := range out {
		out[i] = fmt.Sprintf("ops%d@example.test", i)
	}
	return out
}

// problems returns the field errors of Validate (shape first, as the contact-point service runs
// them), nil when valid.
func problems(t *testing.T, nt *Notifier, s map[string]any) []notify.FieldError {
	t.Helper()
	r := raw(t, s)
	if f := nt.CheckShape(r); len(f) > 0 {
		return f
	}
	err := nt.Validate(r)
	if err == nil {
		return nil
	}
	var ce *notify.ConfigError
	if !errors.As(err, &ce) {
		t.Fatalf("Validate = %v, want *notify.ConfigError", err)
	}
	return ce.Fields
}

// TestEmailSettings (ALR-062): every invalid setting is one field error at its pointer; local
// parts compare exactly and domains case-insensitively; IDNA and address literals are valid; the
// only secret slot is the password, and only with auth.
func TestEmailSettings(t *testing.T) {
	strict := newNotifier(t)
	lax, err := New(Options{AllowPlainSMTP: true})
	if err != nil {
		t.Fatal(err)
	}
	auth := map[string]any{"username": "relay", "password": map[string]any{"value": "pw"}}
	cases := []struct {
		name     string
		nt       *Notifier
		settings map[string]any
		pointer  string
		key      string
	}{
		{"no host", strict, with("host", nil), "/host", "contact.host.invalid"},
		{"host with a space", strict, with("host", "a b"), "/host", "contact.host.invalid"},
		{"port 0", strict, with("port", 0), "/port", "contact.port.invalid"},
		{"port 65536", strict, with("port", 65536), "/port", "contact.port.invalid"},
		{"none without the flag", strict, with("security", "none"), "/security", "contact.security.invalid"},
		{"unknown security", strict, with("security", "ssl"), "/security", "contact.security.invalid"},
		{"from with CR LF", strict, with("from", "\"x\r\nBcc: y@example.test\" <a@example.test>"), "/from", "contact.from.invalid"},
		{"51 to", strict, with("to", addrs(51)), "/to", "contact.to.invalid"},
		{"no to", strict, with("to", []any{}), "/to", "contact.to.invalid"},
		{"51 cc", strict, with("cc", addrs(51)), "/cc", "contact.cc.invalid"},
		{"underscore domain", strict, with("to", []any{"ops@bad_domain.example"}), "/to/0", "contact.to.invalid"},
		{"65-octet local part", strict, with("to", []any{strings.Repeat("l", 65) + "@example.test"}), "/to/0", "contact.to.invalid"},
		{"non-ASCII local part", strict, with("to", []any{"öps@example.test"}), "/to/0", "contact.to.invalid"},
		{"domain case duplicate", strict, with("to", []any{"ops@example.test"}, "cc", []any{"ops@EXAMPLE.test"}), "/cc/0", "contact.cc.invalid"},
		{"exact duplicate in to", strict, with("to", []any{"ops@example.test", "ops@example.test"}), "/to/1", "contact.to.invalid"},
		{"auth with none", lax, with("security", "none", "auth", auth), "/auth", "contact.auth.invalid"},
		{"tls with none", lax, with("security", "none", "tls", map[string]any{"serverName": "relay.example.test"}), "/tls", "contact.tls.invalid"},
		{"1025-byte password", strict, with("auth", map[string]any{"username": "relay", "password": map[string]any{"value": strings.Repeat("p", 1025)}}),
			"/auth/password", "contact.auth.password.invalid"},
		{"257-byte username", strict, with("auth", map[string]any{"username": strings.Repeat("u", 257), "password": map[string]any{"value": "pw"}}),
			"/auth/username", "contact.auth.username.invalid"},
		{"bad helo", strict, with("helo", "not a name"), "/helo", "contact.helo.invalid"},
		{"unknown member", strict, with("replyTo", "x@example.test"), "/replyTo", "contact.settings.unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := problems(t, tc.nt, tc.settings)
			if len(f) != 1 || f[0] != (notify.FieldError{Pointer: tc.pointer, MessageKey: tc.key}) {
				t.Errorf("%+v, want [{%s %s}]", f, tc.pointer, tc.key)
			}
		})
	}
	valid := []map[string]any{
		with("to", []any{"Ops@example.test", "ops@example.test"}),
		with("to", []any{"ops@bücher.example.test", "ops@[192.0.2.1]", "ops@[IPv6:2001:db8::1]"}),
		with("security", "tls", "port", 465, "auth", auth, "tls", map[string]any{"serverName": "relay.example.test"}, "helo", "pulsus.example.test"),
		with("host", "192.0.2.25"),
		with("from", "Pager <alerts@example.test>"),
	}
	for _, s := range valid {
		if f := problems(t, strict, s); f != nil {
			t.Errorf("%v: %+v, want valid", s, f)
		}
	}
	if f := problems(t, lax, with("security", "none")); f != nil {
		t.Errorf("none with the flag: %+v", f)
	}
	slots, err := strict.SecretSlots(raw(t, with("auth", auth)))
	if err != nil || len(slots) != 1 || slots[0] != (notify.SecretSlot{Pointer: "/auth/password", Key: "auth.password"}) {
		t.Errorf("slots with auth: %+v, %v", slots, err)
	}
	for _, s := range []map[string]any{baseSettings(), with("auth", nil)} {
		if slots, err := strict.SecretSlots(raw(t, s)); err != nil || len(slots) != 0 {
			t.Errorf("slots without auth: %+v, %v", slots, err)
		}
	}
	ref := with("auth", map[string]any{"username": "relay", "password": map[string]any{"ref": "01890000-0000-7000-8000-0000000000ab"}})
	if refs, err := strict.SecretRefs(raw(t, ref)); err != nil || len(refs) != 1 || refs["auth.password"].String() != "01890000-0000-7000-8000-0000000000ab" {
		t.Errorf("refs %v, %v", refs, err)
	}
	if err := strict.Validate(json.RawMessage(`null`)); err == nil {
		t.Error("null settings are valid")
	}
}

// TestEmailRelayBinding (#574 review r1 #1): a password set at save records the relay identity;
// a kept password is refused (contact.secret.rebind_required) when the host, port, security, TLS
// server name or CAs change, or nothing was recorded; a client's relay member is never kept; and
// Send never authenticates to a relay other than the recorded one: it fails before any dial.
func TestEmailRelayBinding(t *testing.T) {
	nt := newNotifier(t)
	tree := func(kv ...any) map[string]any {
		var m map[string]any
		_ = json.Unmarshal(raw(t, with(kv...)), &m)
		return m
	}
	auth := func(pw map[string]any) map[string]any { return map[string]any{"username": "relay", "password": pw} }
	set := map[string]any{"value": "pw"}
	kept := map[string]any{"ref": "01890000-0000-7000-8000-0000000000ab"}
	first := tree("auth", auth(set))
	first["auth"].(map[string]any)["relay"] = "forged"
	if bad := nt.BindSecrets(first, nil); bad != nil {
		t.Fatalf("set: %v", bad)
	}
	recorded, _ := first["auth"].(map[string]any)["relay"].(string)
	if recorded == "" || recorded == "forged" {
		t.Fatalf("set: relay %q, want the identity", recorded)
	}
	stored := first
	if bad := nt.BindSecrets(tree("auth", auth(kept), "to", []any{"other@example.test"}), stored); bad != nil {
		t.Errorf("kept, same relay: %v", bad)
	}
	for name, s := range map[string]map[string]any{
		"host":       tree("auth", auth(kept), "host", "evil.example.test"),
		"port":       tree("auth", auth(kept), "port", 2525),
		"security":   tree("auth", auth(kept), "security", "tls"),
		"serverName": tree("auth", auth(kept), "tls", map[string]any{"serverName": "evil.example.test"}),
		"CA":         tree("auth", auth(kept), "tls", map[string]any{"caCertPem": "x"}),
	} {
		bad := nt.BindSecrets(s, stored)
		if len(bad) != 1 || bad[0] != (notify.FieldError{Pointer: "/auth/password", MessageKey: "contact.secret.rebind_required"}) {
			t.Errorf("kept, %s changed: %v, want rebind_required", name, bad)
		}
		if bad := nt.BindSecrets(tree("auth", auth(set), "host", "evil.example.test"), stored); bad != nil {
			t.Errorf("set again, %s changed: %v", name, bad)
		}
	}
	// The verification name is the effective one: naming the relay host explicitly, or dropping
	// that explicit name again, changes nothing (#574 review r2 #7).
	explicit := tree("auth", auth(kept), "tls", map[string]any{"serverName": "SMTP.example.test"})
	if bad := nt.BindSecrets(explicit, stored); bad != nil {
		t.Errorf("kept, the host named explicitly: %v", bad)
	}
	if bad := nt.BindSecrets(tree("auth", auth(kept)), explicit); bad != nil {
		t.Errorf("kept, the explicit name dropped: %v", bad)
	}
	if bad := nt.BindSecrets(tree("auth", auth(kept)), tree("auth", auth(kept))); len(bad) != 1 {
		t.Errorf("kept with nothing recorded: %v, want rebind_required", bad)
	}

	// Send: settings edited outside the API (the host moved) keep the old relay: no dial.
	srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPImplicitTLS})
	s := relaySettings(srv, "tls")
	s["auth"] = map[string]any{"username": "relay", "password": kept, "relay": recorded}
	_, rawErr, err := send(t, nt, s, firing(""), nil)
	if !errors.Is(rawErr, errRelayUnbound) || notify.Classify(err, false).Class != secrets.ClassInternal || srv.Conns() != 0 {
		t.Errorf("unbound relay: %v (%v), %d connections; want internal and none", rawErr, err, srv.Conns())
	}
	if nt.SecretsBound(raw(t, s)) {
		t.Error("SecretsBound is true for another relay")
	}
}
