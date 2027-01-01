package auth

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
)

// The address counts guesses, so nobody may choose theirs (#60 §3).
func TestClientAddress(t *testing.T) {
	proxies := NewProxies([]netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("fd00::/8")})
	for _, c := range []struct {
		name  string
		p     Proxies
		peer  string
		sent  []string
		wants string
	}{
		{"direct", NewProxies(nil), "192.0.2.7:5000", nil, "192.0.2.7"},
		{"direct, sent", NewProxies(nil), "192.0.2.7:5000", []string{"203.0.113.9"}, "192.0.2.7"},
		{"not a trusted proxy", proxies, "192.0.2.7:5000", []string{"203.0.113.9"}, "192.0.2.7"},
		{"proxy", proxies, "10.0.0.1:5000", []string{"203.0.113.9"}, "203.0.113.9"},
		{"proxy, more sent by the client", proxies, "10.0.0.1:5000", []string{"198.51.100.1, 203.0.113.9"}, "203.0.113.9"},
		{"two headers", proxies, "10.0.0.1:5000", []string{"198.51.100.1", "203.0.113.9"}, "203.0.113.9"},
		{"two proxies", proxies, "10.0.0.1:5000", []string{"198.51.100.1, 203.0.113.9, 10.0.0.2"}, "203.0.113.9"},
		{"rubbish", proxies, "10.0.0.1:5000", []string{"203.0.113.9, unknown"}, "10.0.0.1"},
		{"proxy without the header", proxies, "10.0.0.1:5000", nil, "10.0.0.1"},
		{"only proxies", proxies, "10.0.0.1:5000", []string{"10.0.0.3, 10.0.0.2"}, "10.0.0.3"},
		{"mapped peer", proxies, "[::ffff:10.0.0.1]:5000", []string{"[2001:db8::1]:443"}, "2001:db8::1"},
		{"a port beside an IPv4 address", proxies, "10.0.0.1:5000", []string{"198.51.100.1, 203.0.113.9:4711, 10.0.0.2:80"}, "203.0.113.9"},
		{"a zone", proxies, "10.0.0.1:5000", []string{"fe80::1%eth0"}, "fe80::1"},
		{"a mapped client", proxies, "10.0.0.1:5000", []string{"::ffff:203.0.113.9"}, "203.0.113.9"},
		{"nothing behind the comma", proxies, "10.0.0.1:5000", []string{"203.0.113.9,"}, "10.0.0.1"},
		{"rubbish before the client", proxies, "10.0.0.1:5000", []string{"<script>, 203.0.113.9"}, "203.0.113.9"},
		{"a proxy's address sent by a client", proxies, "192.0.2.7:5000", []string{"10.0.0.1"}, "192.0.2.7"},
		{"a proxy's address sent through the proxy", proxies, "10.0.0.1:5000", []string{"198.51.100.1, 10.0.0.1, 203.0.113.9"}, "203.0.113.9"},
		{"IPv6 proxy", proxies, "[fd00::1]:5000", []string{"203.0.113.9:1234"}, "203.0.113.9"},
	} {
		r := &http.Request{RemoteAddr: c.peer, Header: http.Header{"X-Forwarded-For": c.sent}}
		if got := c.p.Client(r).String(); got != c.wants {
			t.Errorf("%s: %s, want %s", c.name, got, c.wants)
		}
		if got := c.p.Known(r).String(); got != c.wants {
			t.Errorf("%s: known as %s, want %s", c.name, got, c.wants)
		}
		if got := (Proxies{}).Known(r); got.IsValid() {
			t.Errorf("%s: %s without the setting", c.name, got)
		}
	}
	if a, b := addressKey(netip.MustParseAddr("2001:db8:1:2::3")), addressKey(netip.MustParseAddr("2001:db8:1:2:ffff::9")); a != b || a != "2001:db8:1:2::/64" {
		t.Errorf("one /64 counts as %s and %s", a, b)
	}
	if addressKey(netip.MustParseAddr("192.0.2.7")) != "192.0.2.7" {
		t.Error("an IPv4 address counts as something else")
	}
	if (Proxies{}).Set() || !NewProxies(nil).Set() {
		t.Error("an empty list isn't told from a missing setting")
	}
}

// What sign-in status is told of a proxy that isn't as server.trusted_proxies says (#60 part E).
func TestForwarding(t *testing.T) {
	set := NewProxies([]netip.Prefix{netip.MustParsePrefix("10.0.4.0/30")})
	for _, x := range []struct {
		name, peer, header string
		p                  Proxies
		missing, unlisted  bool
	}{
		{"the proxy as it should be", "10.0.4.1:9", "192.0.2.4", set, false, false},
		{"the proxy adds nothing", "10.0.4.1:9", "", set, true, false},
		{"an empty header", "10.0.4.1:9", " ", set, true, false},
		{"a client by itself", "192.0.2.4:9", "", set, false, false},
		{"a proxy that isn't listed", "10.0.9.9:9", "192.0.2.4", set, false, true},
		{"a proxy where none should be", "10.0.9.9:9", "192.0.2.4", NewProxies(nil), false, true},
		{"the setting is missing", "10.0.9.9:9", "192.0.2.4", Proxies{}, false, false},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = x.peer
		if x.header != "" {
			r.Header.Set("X-Forwarded-For", x.header)
		}
		if m, u := x.p.Forwarding(r); m != x.missing || u != x.unlisted {
			t.Errorf("%s: missing %v, unlisted %v", x.name, m, u)
		}
	}
}

// Where browsers keep the Secure cookies: https, and the computer they run on.
func TestPlainHTTP(t *testing.T) {
	for public, want := range map[string]bool{"": false, "https://dash.example.org": false, "http://dash.example.org": true, "http://10.0.0.5:8080": true, "http://localhost:8080": false,
		"http://LOCALHOST": false, "http://dash.localhost": false, "http://127.0.0.1:8080": false, "http://[::1]:8080": false, "http://localhost.example.org": true} {
		if got := PlainHTTP(public); got != want {
			t.Errorf("%q: %v", public, got)
		}
	}
}
