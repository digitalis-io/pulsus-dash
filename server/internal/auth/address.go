package auth

import (
	"net/http"
	"net/netip"
	"strings"
)

// Proxies are the reverse proxies whose X-Forwarded-For is believed (server.trusted_proxies). The zero value
// is "not set": the server can't tell whether all clients share a proxy's address, so sign-in doesn't run.
type Proxies struct {
	set   bool
	trust []netip.Prefix
}

// NewProxies is the setting as given; an empty list says that clients reach the server directly.
func NewProxies(trust []netip.Prefix) Proxies { return Proxies{set: true, trust: trust} }

// Set reports whether the setting was given.
func (p Proxies) Set() bool { return p.set }

func (p Proxies) trusted(a netip.Addr) bool {
	for _, t := range p.trust {
		if t.Contains(a) {
			return true
		}
	}
	return false
}

// Client is the address of the client: the peer's, or, when the peer is a trusted proxy, the last address of
// X-Forwarded-For that isn't one. What stands before that, the client may have written itself.
func (p Proxies) Client(r *http.Request) netip.Addr {
	client, ok := parseAddr(r.RemoteAddr)
	if !ok {
		return netip.Addr{}
	}
	hops := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	for i := len(hops) - 1; i >= 0 && p.trusted(client); i-- {
		a, ok := parseAddr(strings.TrimSpace(hops[i]))
		if !ok {
			break
		}
		client = a
	}
	return client
}

// parseAddr reads an address with or without a port.
func parseAddr(s string) (netip.Addr, bool) {
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().Unmap().WithZone(""), true
	}
	a, err := netip.ParseAddr(strings.Trim(s, "[]"))
	return a.Unmap().WithZone(""), err == nil
}

// addressKey is what counts as one address: an IPv4 address, or the /64 of an IPv6 one, which is one client's.
func addressKey(a netip.Addr) string {
	if a.Is6() {
		if p, err := a.Prefix(64); err == nil {
			return p.String()
		}
	}
	return a.String()
}
