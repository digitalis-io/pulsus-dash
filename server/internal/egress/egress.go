// Package egress is the only path of outbound requests to user-configured receivers (T18-021):
// contact point deliveries go through Client.Do, which checks the scheme, the mode and host
// allowlist, and the connected address against a fixed deny list, the cluster CIDRs and the
// organisation's own private-range exceptions. No proxy is used and no redirect is followed.
package egress

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The modes of Policy.Mode.
const (
	ModeOpen      = "open"
	ModeAllowlist = "allowlist"
	ModeDeny      = "deny"
)

// Policy is the deployment's egress policy. ClusterCIDRs are always denied; Exceptions open
// private ranges for one organisation only.
type Policy struct {
	Mode         string // open | allowlist | deny
	AllowHosts   []string
	AllowHTTP    bool
	ClusterCIDRs []netip.Prefix
	Exceptions   map[core.OrgID][]netip.Prefix
}

// TLSOptions are a request's TLS settings: extra trusted CAs (PEM) and the server name.
type TLSOptions struct {
	RootCAsPEM []byte
	ServerName string
}

// Request is one outbound request. Org selects the organisation's exceptions and transports.
type Request struct {
	Org     core.OrgID
	Method  string
	URL     string
	Header  http.Header
	Body    []byte
	Timeout time.Duration
	TLS     *TLSOptions
}

// Response is the answer: the status, the headers, the number of body bytes drained (at most
// MaxDrain; the body itself is never kept) and the latency.
type Response struct {
	Status  int
	Header  http.Header
	Length  int64
	Latency time.Duration
}

// DeniedError is a request the policy refused. Reason is scheme, host, address or mode; it
// carries no URL or address.
type DeniedError struct{ Reason string }

func (e *DeniedError) Error() string { return "egress: request denied (" + e.Reason + ")" }

// Resolver resolves host names (net.DefaultResolver in production).
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Options are the client's collaborators. Denied, when set, is called with the reason of each
// denied request (the dash_egress_denied_total counter).
type Options struct {
	Resolver Resolver
	Denied   func(reason string)
	// onDial is a test hook called with each address about to be dialled.
	onDial func(netip.AddrPort)
}

// Client sends requests under a Policy. It is safe for concurrent use.
type Client struct {
	p Policy
	o Options
}

var errNotImplemented = errors.New("egress: not implemented")

// New returns a client.
func New(p Policy, o Options) *Client { return &Client{p: p, o: o} }

// Do sends r.
func (c *Client) Do(ctx context.Context, r Request) (*Response, error) {
	return nil, errNotImplemented
}
