package slack

import "testing"

// TestHostOf (#633 §4.6): the url secret's host, lowercase, without its port.
func TestHostOf(t *testing.T) {
	if got := New(Options{}).HostOf(nil, map[string][]byte{"url": []byte("https://Hooks.Example.NET:8443/x")}); got != "hooks.example.net" {
		t.Errorf("HostOf = %q, want hooks.example.net", got)
	}
}
