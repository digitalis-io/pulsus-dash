package secrets

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func decode(raw []byte) (Input, error) {
	var in Input
	err := json.Unmarshal(raw, &in)
	return in, err
}

func TestInputDecode(t *testing.T) {
	var absent Input
	if absent.Op() != OpKeep {
		t.Errorf("absent: op %d, want keep", absent.Op())
	}
	ok := []struct {
		raw   string
		op    Op
		value string
	}{
		{`{"keep":true}`, OpKeep, ""},
		{`{"set":true,"last4":"ab12"}`, OpKeep, ""},
		{`{"set":false}`, OpKeep, ""},
		{`{"value":"x"}`, OpSet, "x"},
		{`null`, OpClear, ""},
	}
	for _, c := range ok {
		in, err := decode([]byte(c.raw))
		if err != nil || in.Op() != c.op || string(in.value) != c.value {
			t.Errorf("%s: op %d value %q err %v, want op %d", c.raw, in.Op(), in.value, err, c.op)
		}
	}
	long := []byte(`{"value":"` + strings.Repeat("a", 16385) + `"}`)
	max := []byte(`{"value":"` + strings.Repeat("a", 16384) + `"}`)
	if in, err := decode(max); err != nil || in.Op() != OpSet {
		t.Errorf("16384 B: %v", err)
	}
	badUTF8 := append(append([]byte(`{"value":"ab`), 0xff, 0xfe), []byte(`cd"}`)...)
	bad := []struct {
		raw []byte
		key string
	}{
		{[]byte(`{"value":"x","keep":true}`), "secret.invalid_form"},
		{[]byte(`{"set":"yes"}`), "secret.invalid_form"},
		{[]byte(`{"set":null}`), "secret.invalid_form"},
		{[]byte(`{"set":null,"last4":"ab12"}`), "secret.invalid_form"},
		{[]byte(`{"set":true,"last4":null}`), "secret.invalid_form"},
		{[]byte(`{"value":""}`), "secret.empty"},
		{long, "secret.too_long"},
		{badUTF8, "secret.not_utf8"},
		{[]byte(`{"value":"abcdefghijklmnop\u0000"}`), "secret.value.nul"},
		{[]byte(`{"value":"ab\u0000cd"}`), "secret.value.nul"},
		{[]byte(`{"keep":false}`), "secret.invalid_form"},
		{[]byte(`"x"`), "secret.invalid_form"},
		{[]byte(`{"value":3}`), "secret.invalid_form"},
	}
	for _, c := range bad {
		_, err := decode(c.raw)
		var ie *InputError
		if !errors.As(err, &ie) || ie.Key != c.key {
			t.Errorf("%.40q: err %v, want key %s", c.raw, err, c.key)
			continue
		}
		if want := "secrets: invalid input (" + c.key + ")"; err.Error() != want {
			t.Errorf("Error() = %q, want %q", err.Error(), want)
		}
		if bytes.Contains([]byte(err.Error()), []byte("abcdefghijklmnop")) {
			t.Error("error carries the value")
		}
	}
}

// TestSystemValue: a system value is a set whose row keeps no last4 (review r4 of #572); a decoded
// user value keeps it.
func TestSystemValue(t *testing.T) {
	in := SystemValue([]byte("0123456789abcdef0123456789abcdef"))
	if in.Op() != OpSet || !in.noLast4 || in.String() != "set([redacted])" {
		t.Errorf("SystemValue = %v (noLast4 %v), want a set without last4", in, in.noLast4)
	}
	var user Input
	if err := user.UnmarshalJSON([]byte(`{"value":"0123456789abcdef"}`)); err != nil || user.noLast4 {
		t.Errorf("a user value: %v, noLast4 %v; want last4 kept", err, user.noLast4)
	}
}
