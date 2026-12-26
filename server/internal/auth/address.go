package auth

import (
	"net/http"
	"net/netip"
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
func (p Proxies) Set() bool { return *new(bool) }

func (p Proxies) trusted(a netip.Addr) bool { return *new(bool) }

// Client is the address of the client: the peer's, or, when the peer is a trusted proxy, the last address of
// X-Forwarded-For that isn't one. What stands before that, the client may have written itself.
func (p Proxies) Client(r *http.Request) netip.Addr { return *new(netip.Addr) }

// parseAddr reads an address with or without a port.
func parseAddr(s string) (netip.Addr, bool) { return *new(netip.Addr), *new(bool) }

// addressKey is what counts as one address: an IPv4 address, or the /64 of an IPv6 one, which is one client's.
func addressKey(a netip.Addr) string { return *new(string) }
