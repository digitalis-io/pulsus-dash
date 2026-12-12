package history

import (
	"encoding/json"
	"errors"
	"maps"
	"testing"
)

// labelInputs are stored label texts: jsonb's own text, escapes, odd whitespace and invalid
// documents (#670 §3.3).
var labelInputs = []string{
	`{}`, `{"job": "a"}`, `{"job":"a"}`, `{"instance": "host-1.example.net:9100", "job": "j1"}`, ` { "a" : "b" , "c" : "d" } `,
	"{\t\"a\":\r\n\"b\"}", `null`, ``, `[]`, `{"a": 1}`, `{"a": null}`, `{"a": {"b": "c"}}`, `{"a": ["b"]}`, `{"a": true}`,
	`{"a": "\u0000"}`, `{"a": "😀"}`, `{"a": "\ud83d"}`, `{"a": "\"\\\/\b\f\n\r\t"}`, `{"é": "é"}`,
	`{"a": "b", "a": "c"}`, `{"a": "b"} x`, `{"a": "b"}}`, `{"a": "b",}`, `{"a" "b"}`, `{"a": "b"`, `{a: "b"}`, `{"a": 'b'}`,
	"{\"a\": \"\xff\"}", "{\"\xc3\": \"b\"}", "{\"a\":\v\"b\"}", "{\"a\":\f\"b\"}", "{\"a\": \"b\"}", "{\"a\": \"b\"}",
	"{\"a\": \"tab\there\"}", "{\"a\": \"nl\nhere\"}", `{"a": "é 東京  "}`, `{"": ""}`, `{"a": "b", "c": "d", "e": "f"}`,
	`{"a":"<b>&amp;</b>"}`, ` {}`, `{} `, "{\n}", `{"a": "b"}` + "\n", `{"a": "\u00"}`, `{"a": "\x"}`, `{"a"}`, `{"a":}`, `{,}`,
	`{"a": "b" "c": "d"}`, `{"A": "1", "a": "2"}`, `{"k\u0041": "v", "kA": "w"}`,
	`{"a": "\ud83d\ude00"}`, `{"\u00e9": "\u00e9"}`, `{"a": "\u2028 \u003c"}`, `{"a": "\uD83D\uDE00x"}`,
}

// sameDecode checks decodeLabels against json.Unmarshal into a map of strings: both fail, or both
// give the same map.
func sameDecode(t *testing.T, raw string) {
	t.Helper()
	want := map[string]string{}
	wantErr := json.Unmarshal([]byte(raw), &want)
	got, err := decodeLabels([]byte(raw))
	switch {
	case wantErr != nil && err == nil:
		t.Errorf("decodeLabels(%q) = %v, nil; json.Unmarshal fails: %v", raw, got, wantErr)
	case wantErr != nil && !errors.Is(err, errBadLabels):
		t.Errorf("decodeLabels(%q) error %v, want errBadLabels", raw, err)
	case wantErr == nil && err != nil:
		t.Errorf("decodeLabels(%q): %v; json.Unmarshal gives %v", raw, err, want)
	case wantErr == nil && !maps.Equal(got, want):
		t.Errorf("decodeLabels(%q) = %v, want %v", raw, got, want)
	}
}

// TestDecodeLabelsSame (#670): decodeLabels equals json.Unmarshal into map[string]string.
func TestDecodeLabelsSame(t *testing.T) {
	for _, raw := range labelInputs {
		sameDecode(t, raw)
	}
}

// FuzzDecodeLabels (#670): the same for any input.
func FuzzDecodeLabels(f *testing.F) {
	for _, raw := range labelInputs {
		f.Add(raw)
	}
	f.Fuzz(func(t *testing.T, raw string) { sameDecode(t, raw) })
}
