package pagerduty

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
)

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

const (
	testKey = "R0123456789abcdefABCDEF012345678"
	refA    = `{"ref":"01890000-0000-7000-8000-0000000000aa"}`
)

// TestPagerDutySettings (ALR-055, ALR-062, #754): routingKey is a required secret of 32 letters and
// digits; region us or eu; severity auto or one of PagerDuty's four; up to 20 custom details with
// unique, unreserved keys of 1 to 64 bytes and values of at most 1024 bytes. Unknown members,
// case variants and null settings are refused.
func TestPagerDutySettings(t *testing.T) {
	n := New(Options{})
	valid := []string{
		`{"routingKey":{"value":"` + testKey + `"}}`,
		`{"routingKey":` + refA + `}`,
		`{"routingKey":` + refA + `,"region":"eu","severity":"warning"}`,
		`{"routingKey":` + refA + `,"region":"us","severity":"auto","customDetails":[{"key":"team","value":"sre"},{"key":"runbook","value":""}]}`,
	}
	for _, s := range valid {
		if f := fields(t, n, s); f != nil {
			t.Errorf("%.120s: %+v, want valid", s, f)
		}
	}
	bad := map[string]notify.FieldError{
		`{}`:                               {Pointer: "/routingKey", MessageKey: "contact.routingKey.invalid"},
		`{"routingKey":{"value":"short"}}`: {Pointer: "/routingKey", MessageKey: "contact.routingKey.invalid"},
		`{"routingKey":{"value":"` + testKey[:31] + `-"}}`:                         {Pointer: "/routingKey", MessageKey: "contact.routingKey.invalid"},
		`{"routingKey":{"value":"` + testKey + `0"}}`:                              {Pointer: "/routingKey", MessageKey: "contact.routingKey.invalid"},
		`{"routingKey":` + refA + `,"customDetails":[{"key":"","value":"x"}]}`:     {Pointer: "/customDetails/0/key", MessageKey: "contact.customDetails.key.invalid"},
		`{"routingKey":` + refA + `,"customDetails":[{"key":"text","value":"x"}]}`: {Pointer: "/customDetails/0/key", MessageKey: "contact.customDetails.key.invalid"},
		`{"routingKey":` + refA + `,"customDetails":[{"key":"` + strings.Repeat("k", 65) + `","value":"x"}]}`: {Pointer: "/customDetails/0/key",
			MessageKey: "contact.customDetails.key.invalid"},
		`{"routingKey":` + refA + `,"customDetails":[{"key":"a","value":"x"},{"key":"a","value":"y"}]}`: {Pointer: "/customDetails/1/key",
			MessageKey: "contact.customDetails.key.invalid"},
		`{"routingKey":` + refA + `,"customDetails":[{"key":"a","value":"` + strings.Repeat("v", 1025) + `"}]}`: {Pointer: "/customDetails/0/value",
			MessageKey: "contact.customDetails.value.invalid"},
	}
	for s, want := range bad {
		f := fields(t, n, s)
		if len(f) != 1 || f[0] != want {
			t.Errorf("%.120s: %+v, want [%+v]", s, f, want)
		}
	}
	for _, s := range []string{`{"routingKey":` + refA + `,"region":"apac"}`, `{"routingKey":` + refA + `,"severity":"page"}`,
		`{"RoutingKey":` + refA + `}`, `{"routingKey":` + refA + `,"url":"https://events.example.test"}`,
		`{"routingKey":` + refA + `,"customDetails":[` + strings.TrimSuffix(strings.Repeat(`{"key":"k","value":"v"},`, 21), ",") + `]}`,
		`{"routingKey":` + refA + `,"customDetails":[{"key":"k"}]}`} {
		if f := n.CheckShape(json.RawMessage(s)); len(f) == 0 {
			t.Errorf("%.120s: shape valid, want refused", s)
		}
		if n.Validate(json.RawMessage(s)) == nil {
			t.Errorf("%.120s: valid, want refused", s)
		}
	}
	if n.Validate(json.RawMessage(`null`)) == nil {
		t.Error("null settings are valid")
	}
	slots, err := n.SecretSlots(json.RawMessage(`{"routingKey":` + refA + `}`))
	if err != nil || len(slots) != 1 || slots[0] != (notify.SecretSlot{Pointer: "/routingKey", Key: "routing_key"}) {
		t.Errorf("slots %+v, %v; want [{/routingKey routing_key}]", slots, err)
	}
	refs, err := n.SecretRefs(json.RawMessage(`{"routingKey":` + refA + `}`))
	if err != nil || len(refs) != 1 || refs["routing_key"].String() != "01890000-0000-7000-8000-0000000000aa" {
		t.Errorf("refs %v, %v", refs, err)
	}
	if _, err := n.SecretRefs(json.RawMessage(`{"routingKey":{"value":"` + testKey + `"}}`)); err == nil {
		t.Error("refs of an unsealed value, want an error")
	}
}

// TestPagerDutyHostOf (#633, T16-015): the destination host is the region's endpoint host, from
// the settings alone; the test override replaces the endpoint.
func TestPagerDutyHostOf(t *testing.T) {
	n := New(Options{})
	us, eu := notify.URLHost(endpoints["us"]), notify.URLHost(endpoints["eu"])
	if us == "" || eu == "" || us == eu {
		t.Fatalf("region hosts %q and %q", us, eu)
	}
	for s, want := range map[string]string{
		`{"routingKey":` + refA + `}`:                 us,
		`{"routingKey":` + refA + `,"region":"us"}`:   us,
		`{"routingKey":` + refA + `,"region":"eu"}`:   eu,
		`{"routingKey":` + refA + `,"region":"mars"}`: "",
		`not json`: "",
	} {
		if got := n.HostOf(json.RawMessage(s), nil); got != want {
			t.Errorf("HostOf(%s) = %q, want %q", s, got, want)
		}
	}
	o := New(Options{URLs: map[string]string{"us": "http://127.0.0.1:9/v2/enqueue"}, AllowHTTP: true})
	if got := o.HostOf(json.RawMessage(`{"routingKey":`+refA+`}`), nil); got != "127.0.0.1" {
		t.Errorf("override host %q, want 127.0.0.1", got)
	}
}
