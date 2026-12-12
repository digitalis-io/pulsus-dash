package spec

import (
	"slices"
	"strings"
	"testing"
)

// unit:rule-batch-envelope (#527 §3.1): the batch body's envelope checks, pointers relative to the
// body.
func TestCheckBatchEnvelope(t *testing.T) {
	items := func(n int) string {
		parts := make([]string, n)
		for i := range parts {
			parts[i] = `{"spec":{}}`
		}
		return `{"rules":[` + strings.Join(parts, ",") + `]}`
	}
	keys := func(fs []FieldError) []string {
		var out []string
		for _, f := range fs {
			out = append(out, f.Pointer+" "+f.MessageKey)
		}
		return out
	}
	for _, c := range []struct {
		name, body string
		want       []string
	}{
		{"no rules", `{}`, []string{"/rules rule.json.required"}},
		{"none", items(0), []string{"/rules rule.batch.count"}},
		{"nine", items(MaxBatch + 1), []string{"/rules rule.batch.count"}},
		{"unknown key", `{"rules":[{"spec":{},"x":1}]}`, []string{"/rules/0/x rule.json.unknownKey"}},
		{"item without spec", `{"rules":[{}]}`, []string{"/rules/0/spec rule.json.required"}},
		{"not an array", `{"rules":{}}`, []string{"/rules rule.json.type"}},
		{"malformed", "\xef\xbb\xbf{}", []string{" rule.text.malformed"}},
		{"one", items(1), nil},
		{"eight", items(MaxBatch), nil},
	} {
		if got := keys(CheckBatchEnvelope([]byte(c.body))); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	if MaxBatch != 8 {
		t.Errorf("MaxBatch %d, want 8", MaxBatch)
	}
}

// unit:rule-batch-hash (#527 §3.2): the batch's request hash depends on every spec and their
// order, and never equals a single create's hash of the same canonical spec.
func TestBatchHash(t *testing.T) {
	a, b := []byte(`{"title":"a"}`), []byte(`{"title":"b"}`)
	hashes := map[string][32]byte{
		"[a,b]":  BatchHash([][]byte{a, b}),
		"[b,a]":  BatchHash([][]byte{b, a}),
		"[a]":    BatchHash([][]byte{a}),
		"create": ContentHash(a),
	}
	seen := map[[32]byte]string{}
	for name, h := range hashes {
		if h == ([32]byte{}) {
			t.Errorf("%s: zero hash", name)
		}
		if other, ok := seen[h]; ok {
			t.Errorf("%s and %s hash the same", name, other)
		}
		seen[h] = name
	}
	if again := BatchHash([][]byte{a, b}); again != hashes["[a,b]"] {
		t.Error("BatchHash is not deterministic")
	}
	// The documented form: SHA-256 of "batch\n[" ‖ the canonical specs joined by "," ‖ "]".
	if got, want := BatchHash([][]byte{a, b}), ContentHash([]byte("batch\n["+string(a)+","+string(b)+"]")); got != want {
		t.Errorf("BatchHash %x, want %x", got, want)
	}
}
