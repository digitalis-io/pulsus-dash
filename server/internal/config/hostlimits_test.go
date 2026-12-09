package config

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// TestHostLimitsConfig (#633 §3.3, T16-015): alerting.delivery.host_limits is empty by default;
// each key is a lowercase LDH name without port or trailing dot, or an IP literal, with a count of
// 1–1000 per 1 s–1 h, at most 256 keys; anything else is refused naming the key.
func TestHostLimitsConfig(t *testing.T) {
	if hl := mustLoad(t, "").Alerting.Delivery.HostLimits; len(hl) != 0 {
		t.Errorf("default host_limits %v, want empty", hl)
	}
	yml := func(key, body string) string {
		return "alerting:\n  delivery:\n    host_limits:\n      " + key + ": " + body + "\n"
	}
	for _, ok := range []string{
		yml("hooks.example.net", "{count: 1, interval: 1s}"),
		yml("hooks.example.net", "{count: 1000, interval: 1h}"),
		yml("192.0.2.1", "{count: 60, interval: 1m}"),
		yml(`"2001:db8::1"`, "{count: 60, interval: 1m}"),
	} {
		if _, err := load(t, ok); err != nil {
			t.Errorf("Load(%q) = %v, want valid", ok, err)
		}
	}
	c := mustLoad(t, yml("hooks.example.net", "{count: 60, interval: 1m}"))
	if hl := c.Alerting.Delivery.HostLimits["hooks.example.net"]; hl.Count != 60 || time.Duration(hl.Interval) != time.Minute {
		t.Errorf("host_limits %+v", c.Alerting.Delivery.HostLimits)
	}
	cases := []struct{ yml, key string }{
		{yml("hooks.example.net", "{count: 0, interval: 1m}"), "hooks.example.net"},
		{yml("hooks.example.net", "{count: 1001, interval: 1m}"), "hooks.example.net"},
		{yml("hooks.example.net", "{count: 1, interval: 999ms}"), "hooks.example.net"},
		{yml("hooks.example.net", "{count: 1, interval: 1h1s}"), "hooks.example.net"},
		{yml("Hooks.x", "{count: 1, interval: 1m}"), "Hooks.x"},
		{yml("x.", "{count: 1, interval: 1m}"), "x."},
		{yml(`"x:443"`, "{count: 1, interval: 1m}"), "x:443"},
		{yml("bad_name", "{count: 1, interval: 1m}"), "bad_name"},
	}
	for _, tc := range cases {
		want := "config: alerting.delivery.host_limits." + tc.key + ": "
		if _, err := load(t, tc.yml); err == nil || !strings.HasPrefix(err.Error(), want) {
			t.Errorf("Load(%q) = %v, want %q…", tc.yml, err, want)
		}
	}
	var b strings.Builder
	b.WriteString("alerting:\n  delivery:\n    host_limits:\n")
	for i := range 257 {
		fmt.Fprintf(&b, "      h%d.example.net: {count: 1, interval: 1m}\n", i)
	}
	if _, err := load(t, b.String()); err == nil || !strings.HasPrefix(err.Error(), "config: alerting.delivery.host_limits: ") {
		t.Errorf("257 keys: %v, want alerting.delivery.host_limits refused", err)
	}
}
