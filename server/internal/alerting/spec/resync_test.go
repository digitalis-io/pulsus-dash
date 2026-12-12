package spec

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

// TestParseResync is the re-sync body's checks (#674 §3.1): an empty body and one without expect
// are no expectation; expect needs both members, a version ≥ 1 and a sha256 panel hash; the
// object is closed.
func TestParseResync(t *testing.T) {
	hash := "sha256:" + strings.Repeat("ab", 32)
	fieldsOf := func(err error) []string {
		var ve *ValidationError
		if !errors.As(err, &ve) {
			return nil
		}
		out := make([]string, 0, len(ve.Fields))
		for _, f := range ve.Fields {
			out = append(out, f.Pointer+" "+f.MessageKey)
		}
		return out
	}
	for _, body := range []string{"", "  \n", "{}"} {
		got, err := ParseResync([]byte(body))
		if err != nil || got != nil {
			t.Errorf("%q: %+v %v, want nil, nil", body, got, err)
		}
	}
	got, err := ParseResync([]byte(`{"expect":{"boardVersion":43,"panelHash":"` + hash + `"}}`))
	if err != nil || got == nil || got.BoardVersion != 43 || got.PanelHash != hash {
		t.Errorf("valid: %+v %v, want {43 %s}", got, err, hash)
	}
	for _, tc := range []struct {
		name, body string
		want       []string
	}{
		{"extra key", `{"expect":{"boardVersion":43,"panelHash":"` + hash + `"},"x":1}`, []string{"/x rule.json.unknownKey"}},
		{"extra key in expect", `{"expect":{"boardVersion":43,"panelHash":"` + hash + `","y":2}}`, []string{"/expect/y rule.json.unknownKey"}},
		{"bad hash", `{"expect":{"boardVersion":43,"panelHash":"sha256:XYZ"}}`, []string{"/expect/panelHash rule.json.type"}},
		{"version 0", `{"expect":{"boardVersion":0,"panelHash":"` + hash + `"}}`, []string{"/expect/boardVersion rule.json.type"}},
		{"version not integer", `{"expect":{"boardVersion":4.5,"panelHash":"` + hash + `"}}`, []string{"/expect/boardVersion rule.json.type"}},
		{"hash required", `{"expect":{"boardVersion":43}}`, []string{"/expect/panelHash rule.json.required"}},
		{"not JSON", `{"expect":`, []string{" rule.json.invalid"}},
	} {
		got, err := ParseResync([]byte(tc.body))
		if f := fieldsOf(err); got != nil || !slices.Equal(f, tc.want) {
			t.Errorf("%s: %+v %v (%v), want %v", tc.name, got, err, f, tc.want)
		}
	}
}
