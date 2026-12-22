package slack

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

// wrapPolicy wraps every value it is given in R(…), so the body shows which fields passed it.
type wrapPolicy struct{}

func (wrapPolicy) Apply(_, v string) (string, error) { return "R(" + v + ")", nil }

// TestSlackFieldsClosed (T16-019): every field of the body is on exactly one closed list:
// Rendered (the template engine's finished, redacted outputs, copied unchanged but for the
// title's escaping) or Exempt (fixed values of this server). Nothing in the body passes the
// policy here, and a new field fails until it is classified. The only setting, url, is secret and
// never in the body.
func TestSlackFieldsClosed(t *testing.T) {
	rendered := map[string]bool{"text": true, "attachments[].blocks[].text.text": true}
	exempt := map[string]bool{"attachments[].color": true, "attachments[].blocks[].type": true, "attachments[].blocks[].text.type": true}
	n := rn("firing", "finished title", "finished text", alert("firing", "firing"))
	res, err := New(Options{}).Render(n, renderCtx(), wrapPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	var b any
	if err := json.Unmarshal(res.Body, &b); err != nil {
		t.Fatalf("body %q: %v", res.Body, err)
	}
	seen := map[string]bool{}
	var walk func(path string, v any)
	walk = func(path string, v any) {
		switch x := v.(type) {
		case map[string]any:
			for k, c := range x {
				p := k
				if path != "" {
					p = path + "." + k
				}
				walk(p, c)
			}
		case []any:
			for _, c := range x {
				walk(path+"[]", c)
			}
		default:
			seen[path] = true
			s, _ := x.(string)
			switch {
			case rendered[path]:
				if s != "finished title" && s != "finished text" {
					t.Errorf("%s = %q, want the engine's output unchanged", path, s)
				}
			case exempt[path]:
				if strings.HasPrefix(s, "R(") {
					t.Errorf("exempt %s passed the policy: %q", path, s)
				}
			default:
				t.Errorf("body field %s is on no closed list", path)
			}
		}
	}
	walk("", b)
	for k := range rendered {
		if !seen[k] {
			t.Errorf("rendered field %s is not in the body", k)
		}
	}
	for k := range exempt {
		if !seen[k] {
			t.Errorf("exempt field %s is not in the body", k)
		}
	}
	slots, err := New(Options{}).SecretSlots(json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`))
	if err != nil || len(slots) != 1 || slots[0] != (notify.SecretSlot{Pointer: "/url", Key: "url"}) {
		t.Errorf("slots %+v, %v; want [{/url url}]", slots, err)
	}
}

// fields returns Validate's field errors (nil when valid).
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

// TestSlackSettings (ALR-062): url is the only setting: an absolute https URL (http with
// egress.allow_http), no user info, at most 2048 bytes, any host. Other members, case variants
// and null settings are refused.
func TestSlackSettings(t *testing.T) {
	strict, lax := New(Options{}), New(Options{AllowHTTP: true})
	long := "https://hooks.example.test/" + strings.Repeat("x", 2049-len("https://hooks.example.test/"))
	for _, s := range []string{`{}`, `{"url":{"value":"ftp://hooks.example.test/x"}}`, `{"url":{"value":"http://hooks.example.test/x"}}`,
		`{"url":{"value":"https://u:p@hooks.example.test/x"}}`, `{"url":{"value":"https://hooks.example.test/x "}}`, `{"url":{"value":"` + long + `"}}`} {
		f := fields(t, strict, s)
		if len(f) != 1 || f[0] != (notify.FieldError{Pointer: "/url", MessageKey: "contact.url.invalid"}) {
			t.Errorf("%.80s: %+v, want /url contact.url.invalid", s, f)
		}
	}
	for _, s := range []string{`{"url":{"value":"http://hooks.example.test/x"}}`, `{"url":{"value":"https://chat.example.test/` + strings.Repeat("y", 2000) + `"}}`,
		`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`} {
		if f := fields(t, lax, s); f != nil {
			t.Errorf("%.80s: %+v, want valid", s, f)
		}
	}
	for _, s := range []string{`{"URL":{"value":"https://hooks.example.test/x"}}`, `{"url":{"value":"https://hooks.example.test/x"},"channel":"#ops"}`} {
		f := strict.CheckShape(json.RawMessage(s))
		if len(f) != 1 || f[0].MessageKey != "contact.settings.unknown" {
			t.Errorf("%s: shape %+v, want one contact.settings.unknown", s, f)
		}
	}
	if f := strict.CheckShape(json.RawMessage(`null`)); len(f) != 1 || f[0].MessageKey != "contact.settings.invalid" {
		t.Errorf("null: shape %+v, want contact.settings.invalid", f)
	}
	if err := strict.Validate(json.RawMessage(`null`)); err == nil {
		t.Error("null settings are valid")
	}
	refs, err := strict.SecretRefs(json.RawMessage(`{"url":{"ref":"01890000-0000-7000-8000-0000000000aa"}}`))
	if err != nil || len(refs) != 1 || refs["url"].String() != "01890000-0000-7000-8000-0000000000aa" {
		t.Errorf("refs %v, %v", refs, err)
	}
}
