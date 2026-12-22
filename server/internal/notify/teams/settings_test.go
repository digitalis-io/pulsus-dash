package teams

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

const flowURL = "https://flows.example.test:443/workflows/0123/triggers/manual/paths/invoke?api-version=1&sig=SENTINEL-sig-9b7Q"

func fields(t *testing.T, n *Notifier, settings string) []notify.FieldError {
	t.Helper()
	err := n.Validate(json.RawMessage(settings))
	if err == nil {
		return nil
	}
	var ce *notify.ConfigError
	if !errors.As(err, &ce) {
		t.Fatalf("Validate(%s) = %v, want *notify.ConfigError", settings, err)
	}
	return ce.Fields
}

// TestTeamsSettings (ALR-062, #755): url is the only setting: a secret, absolute, https, no user
// info, at most 2048 bytes, any host. No error names the URL. Its slot keeps no last4: the URL ends
// in its signature.
func TestTeamsSettings(t *testing.T) {
	n := New(Options{})
	if n.Kind() != "teams" || !n.Caps().Resolve || n.Caps().TwoWay || n.Caps().UpdateInPlace {
		t.Errorf("kind %q caps %+v", n.Kind(), n.Caps())
	}
	long := "https://flows.example.test/" + strings.Repeat("x", 2049-len("https://flows.example.test/"))
	for _, s := range []string{`{}`, `{"url":{"value":"http://flows.example.test/SENTINEL"}}`, `{"url":{"value":"ftp://flows.example.test/SENTINEL"}}`,
		`{"url":{"value":"/SENTINEL"}}`, `{"url":{"value":"https://flows.example.test/x?sig=SENTINEL "}}`, `{"url":{"value":"https://u:SENTINEL@flows.example.test/x"}}`, `{"url":{"value":"` + long + `"}}`} {
		f := fields(t, n, s)
		if len(f) != 1 || f[0] != (notify.FieldError{Pointer: "/url", MessageKey: "contact.url.invalid"}) {
			t.Errorf("%.80s: %+v, want /url contact.url.invalid", s, f)
		}
		if err := n.Validate(json.RawMessage(s)); err == nil || strings.Contains(err.Error(), "SENTINEL") {
			t.Errorf("%.40s: the error names the value or is missing", s)
		}
	}
	for _, s := range []string{`{"url":{"value":"` + flowURL + `"}}`, `{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`} {
		if f := fields(t, n, s); f != nil {
			t.Errorf("%.80s: %+v, want valid", s, f)
		}
	}
	for _, s := range []string{`{"URL":{"value":"https://flows.example.test/x"}}`, `{"url":{"value":"https://flows.example.test/x"},"channel":"ops"}`} {
		f := n.CheckShape(json.RawMessage(s))
		if len(f) != 1 || f[0].MessageKey != "contact.settings.unknown" {
			t.Errorf("%s: shape %+v, want one contact.settings.unknown", s, f)
		}
	}
	if err := n.Validate(json.RawMessage(`null`)); err == nil {
		t.Error("null settings are valid")
	}
	slots, err := n.SecretSlots(json.RawMessage(`{}`))
	if err != nil || len(slots) != 1 || slots[0] != (notify.SecretSlot{Pointer: "/url", Key: "url", NoLast4: true}) {
		t.Errorf("slots %+v, %v; want /url url without last4", slots, err)
	}
	if _, err := n.SecretSlots(json.RawMessage(`null`)); err == nil {
		t.Error("slots of null settings")
	}
	refs, err := n.SecretRefs(json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`))
	if err != nil || len(refs) != 1 || refs["url"].String() != "01890000-0000-7000-8000-0000000000aa" {
		t.Errorf("refs %v, %v", refs, err)
	}
	if _, err := n.SecretRefs(json.RawMessage(`{"url":{"value":"` + flowURL + `"}}`)); err == nil || strings.Contains(err.Error(), "SENTINEL") {
		t.Errorf("refs of an unstored url: %v, want a fixed error", err)
	}
	if got := n.HostOf(nil, map[string][]byte{"url": []byte(strings.Replace(flowURL, "flows", "Flows", 1))}); got != "flows.example.test" {
		t.Errorf("HostOf = %q", got)
	}
}
