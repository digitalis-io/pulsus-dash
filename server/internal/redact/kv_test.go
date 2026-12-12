package redact

import (
	"errors"
	"fmt"
	"maps"
	"testing"
)

// TestMapMemoSame (T16-019, #670 §3.2): MapMemo with one memo shared across 200 maps returns what
// Map returns for each, keys that mask alike ("#2") and protected keys included; an unusable
// policy fails both alike.
func TestMapMemoSame(t *testing.T) {
	d := DefaultDoc()
	d.Detectors.IP = true
	d.ProtectedKeys = []string{"tier"}
	p := mustCompile(t, d)
	memo := map[string]string{}
	for i := range 200 {
		m := map[string]string{
			"job":                        fmt.Sprintf("j%d", i),
			"instance":                   fmt.Sprintf("host-%d.example.net:9100", i%7),
			"a@b.io":                     "x",
			"c@d.io":                     fmt.Sprintf("owner%d@corp.test", i%3),
			"tier":                       "gold",
			"Password":                   "hunter2",
			fmt.Sprintf("k%d", i%11):     "10.0.0." + fmt.Sprint(i%250),
			fmt.Sprintf("e%d@x.io", i%5): "v",
		}
		if i%4 == 0 {
			m = map[string]string{}
		}
		want, wantErr := Map(p, m)
		got, gotErr := MapMemo(p, m, memo)
		if !errors.Is(gotErr, wantErr) || !maps.Equal(got, want) {
			t.Fatalf("map %d: MapMemo = %v, %v; Map = %v, %v", i, got, gotErr, want, wantErr)
		}
	}
	if len(memo) == 0 {
		t.Error("the memo stayed empty")
	}
	applyHook = func(string, string) { panic("boom") }
	t.Cleanup(func() { applyHook = nil })
	m := map[string]string{"job": "j"}
	if _, err := Map(p, m); !errors.Is(err, ErrPolicy) {
		t.Fatalf("Map with a failing policy: %v", err)
	}
	if got, err := MapMemo(p, m, map[string]string{}); !errors.Is(err, ErrPolicy) || got != nil {
		t.Errorf("MapMemo with a failing policy = %v, %v; want nil, ErrPolicy", got, err)
	}
}
