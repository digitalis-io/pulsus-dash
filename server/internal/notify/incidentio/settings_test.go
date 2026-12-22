package incidentio

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

const (
	goodURL   = "https://api.incident.io/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W3"
	testToken = "tok_0123456789-abcdef.ghi+/=3f9a"
	refA      = `{"ref":"01890000-0000-7000-8000-0000000000aa"}`
)

func settings(url, token string) string { return `{"url":"` + url + `","token":` + token + `}` }

func value(v string) string {
	b, _ := json.Marshal(map[string]string{"value": v})
	return string(b)
}

// fields returns Validate's field errors (nil when valid).
func fields(t *testing.T, s string) []notify.FieldError {
	t.Helper()
	err := New(Options{}).Validate(json.RawMessage(s))
	if err == nil {
		return nil
	}
	var ce *notify.ConfigError
	if !errors.As(err, &ce) {
		t.Fatalf("Validate(%.200s) = %v, want *notify.ConfigError", s, err)
	}
	return ce.Fields
}

// TestIncidentioSettings (ALR-062, T18-021, #756): the URL is exactly one of incident.io's HTTP alert
// sources on its fixed host, whatever the options are; the token is 1 to 512 visible ASCII
// characters. Each is refused at its own pointer.
func TestIncidentioSettings(t *testing.T) {
	for _, s := range []string{settings(goodURL, value(testToken)), settings(goodURL, refA), settings(goodURL, value(strings.Repeat("~", 512))),
		settings("https://api.incident.io/v2/alert_events/http/a_b-C", value("!"))} {
		if f := fields(t, s); f != nil {
			t.Errorf("%.200s: %+v, want valid", s, f)
		}
	}
	const host = "https://api.incident.io"
	for _, u := range []string{"", "https://events.example.test/v2/alert_events/http/abc", "http://api.incident.io/v2/alert_events/http/abc",
		host + ":443/v2/alert_events/http/abc", "https://u:p@api.incident.io/v2/alert_events/http/abc", goodURL + "?token=x", goodURL + " ",
		" " + goodURL, goodURL + `\n`, goodURL + "/", goodURL + "#x", host + "/v2/alert_events/alertmanager/abc", host + "/v2/alert_events/http/",
		host + "/v2/alert_events/http/" + strings.Repeat("a", 65), host + "/v2/alert_events/http/a%2Fb", host + ".example.test/v2/alert_events/http/abc",
		"HTTPS://API.INCIDENT.IO/v2/alert_events/http/abc", "01J8Z3K4M5N6P7Q8R9S0T1V2W3"} {
		f := fields(t, settings(u, refA))
		if len(f) != 1 || f[0] != (notify.FieldError{Pointer: "/url", MessageKey: "contact.url.invalid"}) {
			t.Errorf("url %q: %+v, want contact.url.invalid at /url", u, f)
		}
	}
	for _, k := range []string{"", "Bearer x", "x ", "é", "a\nb", strings.Repeat("a", 513)} {
		f := fields(t, settings(goodURL, value(k)))
		if len(f) != 1 || f[0] != (notify.FieldError{Pointer: "/token", MessageKey: "contact.token.invalid"}) {
			t.Errorf("token %.20q: %+v, want contact.token.invalid at /token", k, f)
		}
	}
	if f := fields(t, `{}`); len(f) != 2 || f[0].Pointer != "/url" || f[1].Pointer != "/token" {
		t.Errorf("empty settings: %+v, want both fields", f)
	}
	n := New(Options{})
	for _, s := range []string{`{"url":"` + goodURL + `","token":` + refA + `,"severity":"info"}`, `{"URL":"` + goodURL + `","token":` + refA + `}`,
		`{"url":` + refA + `,"token":` + refA + `}`, `{"url":null,"token":` + refA + `}`} {
		if len(n.CheckShape(json.RawMessage(s))) == 0 || n.Validate(json.RawMessage(s)) == nil {
			t.Errorf("%.200s: valid, want its shape refused", s)
		}
	}
	if n.Validate(json.RawMessage(`null`)) == nil {
		t.Error("null settings are valid")
	}
	slots, err := n.SecretSlots(json.RawMessage(settings(goodURL, refA)))
	if err != nil || len(slots) != 1 || slots[0] != (notify.SecretSlot{Pointer: "/token", Key: "token"}) {
		t.Errorf("slots %+v, %v; want [{/token token}]", slots, err)
	}
	refs, err := n.SecretRefs(json.RawMessage(settings(goodURL, refA)))
	if err != nil || len(refs) != 1 || refs["token"].String() != "01890000-0000-7000-8000-0000000000aa" {
		t.Errorf("refs %v, %v", refs, err)
	}
	if _, err := n.SecretRefs(json.RawMessage(settings(goodURL, value(testToken)))); err == nil {
		t.Error("refs of an unsealed token, want an error")
	}
	if _, ok := any(n).(notify.Ordered); !ok {
		t.Error("the kind is not ordered")
	}
	if k, ok := any(n).(notify.IncidentKeyed); !ok || k.IncidentKeyPrefix() != "incidentio" {
		t.Error("the kind has no incident key of its own")
	}
	if !n.Caps().Resolve {
		t.Error("the kind does not resolve")
	}
}

// TestIncidentioHostOf (#633, T16-015): the destination is the fixed host; the test option replaces it.
func TestIncidentioHostOf(t *testing.T) {
	for s, want := range map[string]string{settings(goodURL, refA): "api.incident.io", settings("https://events.example.test/x", refA): "", `not json`: ""} {
		if got := New(Options{}).HostOf(json.RawMessage(s), nil); got != want {
			t.Errorf("HostOf(%s) = %q, want %q", s, got, want)
		}
	}
	if got := New(Options{Base: "http://127.0.0.1:9", AllowHTTP: true}).HostOf(json.RawMessage(settings(goodURL, refA)), nil); got != "127.0.0.1" {
		t.Errorf("host with a base %q, want 127.0.0.1", got)
	}
}

// TestIncidentioBind (#756): a token belongs to one source: a kept one is refused with another URL, a
// new one is not, and nothing is recorded.
func TestIncidentioBind(t *testing.T) {
	n := New(Options{})
	other := strings.TrimSuffix(goodURL, "3") + "4"
	kept, typed := map[string]any{"ref": "x"}, map[string]any{"value": "x"}
	for _, c := range []struct {
		url    string
		token  any
		stored map[string]any
		bad    bool
	}{
		{goodURL, kept, map[string]any{"url": goodURL, "token": kept}, false},
		{other, kept, map[string]any{"url": goodURL, "token": kept}, true},
		{other, typed, map[string]any{"url": goodURL, "token": kept}, false},
		{goodURL, typed, nil, false},
		{goodURL, kept, nil, true},
		{other, nil, map[string]any{"url": goodURL}, false},
	} {
		in := map[string]any{"url": c.url, "token": c.token}
		f := n.BindSecrets(in, c.stored)
		if (len(f) != 0) != c.bad || (c.bad && f[0] != (notify.FieldError{Pointer: "/token", MessageKey: "contact.secret.rebind_required"})) {
			t.Errorf("BindSecrets(%v, %v) = %+v, want refused %v", in, c.stored, f, c.bad)
		}
		if len(in) != 2 {
			t.Errorf("BindSecrets wrote %v", in)
		}
	}
	if !n.SecretsBound(json.RawMessage(settings(goodURL, refA))) {
		t.Error("stored settings are not bound")
	}
}
