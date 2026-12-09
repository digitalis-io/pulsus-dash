package webhook

import "testing"

// TestHostOf (#633 §4.6): the url secret's host, lowercase, without its port; "" when unparsable.
func TestHostOf(t *testing.T) {
	n := New(Options{})
	for in, want := range map[string]string{"https://Hooks.Example.NET:8443/x": "hooks.example.net", "http://[::1]:9/x": "::1", "::": ""} {
		if got := n.HostOf(nil, map[string][]byte{"url": []byte(in)}); got != want {
			t.Errorf("HostOf(%q) = %q, want %q", in, got, want)
		}
	}
	if got := n.HostOf(nil, nil); got != "" {
		t.Errorf("HostOf without a url = %q", got)
	}
}
