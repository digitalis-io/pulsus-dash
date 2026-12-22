// Package egress is the only path of outbound requests to user-configured receivers (T18-021):
// contact point deliveries go through Client.Do, which checks the scheme, the mode and host
// allowlist, and the connected address against a fixed deny list, the cluster CIDRs and the
// organisation's own private-range exceptions. No proxy is used and no redirect is followed.
package egress

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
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

// TLSOptions are a request's TLS settings: extra trusted CAs (PEM), the server name and a client
// certificate (#602). A request with ClientCert is sent on its own transport: no keep-alive,
// HTTP/1.1, never kept in the transport LRU, so the key lives no longer than the request.
// TLSConfig (SMTP) ignores ClientCert.
type TLSOptions struct {
	RootCAsPEM []byte
	ServerName string
	ClientCert *tls.Certificate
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
	// Peek (0 to MaxPeek) is how many leading body bytes the response keeps in Response.Peek.
	Peek int
	// Keep (0 to MaxKeep) is how many leading body bytes the response keeps in Response.Body
	// (#602: a token answer). Peek and Keep together are refused.
	Keep int
}

// Response is the answer: the status, the headers, the number of body bytes drained (at most
// MaxDrain; the body itself is never kept) and the latency. Truncated is true when reading the
// body failed after the status and headers arrived: the answer still counts as received.
type Response struct {
	Status    int
	Header    http.Header
	Length    int64
	Latency   time.Duration
	Truncated bool
	// Peek is the first Request.Peek body bytes (the caller clears them when done).
	Peek []byte
	// Body is the first Request.Keep body bytes (the caller clears them when done); Overflow is
	// true when the body was longer.
	Body     []byte
	Overflow bool
}

// MaxPeek is the most body bytes a response keeps (Request.Peek).
const MaxPeek = 64

// MaxKeep is the most body bytes a response keeps in Response.Body (Request.Keep, #602).
const MaxKeep = 64 << 10

// DialRequest is one outbound TCP connection (an SMTP relay, #574): the organisation, the host
// (a name or an IP literal) and the port.
type DialRequest struct {
	Org  core.OrgID
	Host string
	Port uint16
}

// Dial opens a TCP connection under the policy (T18-021, #574): Do's mode, allowlist, resolver
// and address rule, and the 5 s connect timeout; a refusal is the same DeniedError, before any
// dial, and the error names no host or address. No proxy is used.
func (c *Client) Dial(ctx context.Context, r DialRequest) (net.Conn, error) {
	if c.p.Mode == ModeDeny || (c.p.Mode != ModeOpen && c.p.Mode != ModeAllowlist) {
		return nil, c.deny(ReasonMode)
	}
	if r.Host == "" || r.Port == 0 {
		return nil, errors.New("egress: no host or port to dial")
	}
	if !c.hostAllowed(r.Host) {
		return nil, c.deny(ReasonHost)
	}
	conn, err := c.dial(r.Org)(ctx, "tcp", net.JoinHostPort(r.Host, strconv.Itoa(int(r.Port))))
	if err != nil {
		return nil, c.unwrap(err)
	}
	return conn, nil
}

// TLSConfig is the TLS configuration Do uses for host (#574): TLS 1.2 or later, the system pool
// plus o's CAs, and o's server name (else host).
func (c *Client) TLSConfig(host string, o *TLSOptions) (*tls.Config, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: host}
	if o == nil {
		return cfg, nil
	}
	if o.ServerName != "" {
		cfg.ServerName = o.ServerName
	}
	if len(o.RootCAsPEM) > 0 {
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(o.RootCAsPEM) {
			return nil, errors.New("egress: no certificate in the CA PEM")
		}
		cfg.RootCAs = pool
	}
	return cfg, nil
}

// DeniedError is a request the policy refused. Reason is scheme, host, mode, denied_cidr or
// cluster_cidr; it carries no URL or address.
type DeniedError struct{ Reason string }

func (e *DeniedError) Error() string { return "egress: request denied (" + e.Reason + ")" }

// Refusal is the reason as the delivery records it (#615): one of core.DeliveryRefusals.
func (e *DeniedError) Refusal() string { return e.Reason }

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

// Limits (T18-021): connect and TLS handshake 5 s each, a request at most 30 s, and at most
// MaxDrain bytes of a response body read (and counted, never kept).
const (
	connectTimeout = 5 * time.Second
	tlsTimeout     = 5 * time.Second
	maxTimeout     = 30 * time.Second
	MaxDrain       = 10 << 20
	transportCap   = 64
)

// The denial reasons (#615): fixed tokens, the delivery's refusal reasons (core.DeliveryRefusals).
// The address rule refuses with denied_cidr (the fixed deny list, no exception) or cluster_cidr.
const (
	ReasonScheme      = string(core.RefusalScheme)
	ReasonHost        = string(core.RefusalHost)
	ReasonMode        = string(core.RefusalMode)
	ReasonDeniedCIDR  = string(core.RefusalDeniedCIDR)
	ReasonClusterCIDR = string(core.RefusalClusterCIDR)
)

// fixedDenied are the ranges no delivery reaches unless the request's organisation has an
// exception covering the address (T18-021).
var fixedDenied = prefixes("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
	"192.168.0.0/16", "224.0.0.0/4", "255.255.255.255/32", "::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8", "64:ff9b::/96")

// ExceptionParents are the ranges an exception must lie inside: private, CGNAT, unique-local and
// loopback. Link-local (cloud metadata), multicast and the rest of the fixed list are never
// excepted.
var ExceptionParents = prefixes("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7", "127.0.0.0/8")

func prefixes(ss ...string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(ss))
	for _, s := range ss {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}

func covered(ps []netip.Prefix, a netip.Addr) bool {
	for _, p := range ps {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// transportKey selects a transport: one per organisation and TLS settings, so a connection opened
// under one organisation's exception is never reused for another.
type transportKey struct {
	org        core.OrgID
	ca         [32]byte
	serverName string
}

type transportEntry struct {
	key transportKey
	tr  *http.Transport
}

// Client sends requests under a Policy. It is safe for concurrent use.
type Client struct {
	p   Policy
	o   Options
	res Resolver

	mu    sync.Mutex
	lru   *list.List // of *transportEntry, most recent first
	byKey map[transportKey]*list.Element
}

// New returns a client.
func New(p Policy, o Options) *Client {
	if p.Mode == "" {
		p.Mode = ModeOpen
	}
	res := o.Resolver
	if res == nil {
		res = net.DefaultResolver
	}
	return &Client{p: p, o: o, res: res, lru: list.New(), byKey: map[transportKey]*list.Element{}}
}

func (c *Client) deny(reason string) error {
	if c.o.Denied != nil {
		c.o.Denied(reason)
	}
	return &DeniedError{Reason: reason}
}

// RefuseScheme is the refusal of a URL the caller found to be http where only https is accepted: a
// notifier that checks its stored URL before Do, or one that is https whatever AllowHTTP says
// (#767). It is what Do answers for such a URL, counted alike: mode deny comes first.
func (c *Client) RefuseScheme() error {
	if c.p.Mode == ModeDeny {
		return c.deny(ReasonMode)
	}
	return c.deny(ReasonScheme)
}

// check is the address rule: cluster CIDRs are denied; the fixed list is allowed only where the
// organisation's exceptions cover the address; anything else is allowed. It returns "" for an
// allowed address, else the reason.
func (c *Client) check(org core.OrgID, a netip.Addr) string {
	a = a.Unmap()
	if covered(c.p.ClusterCIDRs, a) {
		return ReasonClusterCIDR
	}
	if covered(fixedDenied, a) && !covered(c.p.Exceptions[org], a) {
		return ReasonDeniedCIDR
	}
	return ""
}

func (c *Client) hostAllowed(host string) bool {
	if c.p.Mode != ModeAllowlist {
		return true
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	for _, h := range c.p.AllowHosts {
		h = strings.ToLower(h)
		if h == host || (strings.HasPrefix(h, "*.") && strings.HasSuffix(host, h[1:])) {
			return true
		}
	}
	return false
}

// addressDenied marks a dial refused by the address rule, with its reason; Do maps it to a
// DeniedError. It names no address.
type addressDenied struct{ reason string }

func (e *addressDenied) Error() string { return "egress: address denied (" + e.reason + ")" }

// dial resolves addr's host and dials the first allowed address. The rule is applied before the
// dial and again in Control on the connected address, so the checked address is the dialled one.
func (c *Client) dial(org core.OrgID) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		var addrs []netip.Addr
		if a, err := netip.ParseAddr(host); err == nil {
			addrs = []netip.Addr{a}
		} else {
			if addrs, err = c.res.LookupNetIP(ctx, "ip", host); err != nil {
				return nil, err
			}
		}
		p, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return nil, err
		}
		d := net.Dialer{Timeout: connectTimeout, Control: func(_, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil {
				return &addressDenied{reason: ReasonDeniedCIDR}
			}
			if r := c.check(org, ap.Addr()); r != "" {
				return &addressDenied{reason: r}
			}
			return nil
		}}
		// A failed dial's error wins; with every answer refused, the first refused address's
		// reason is returned (an empty answer is denied_cidr, as before: nothing may be dialled).
		var dialErr error
		var refused *addressDenied
		for _, a := range addrs {
			if r := c.check(org, a); r != "" {
				if refused == nil {
					refused = &addressDenied{reason: r}
				}
				continue
			}
			ap := netip.AddrPortFrom(a.Unmap(), uint16(p))
			if c.o.onDial != nil {
				c.o.onDial(ap)
			}
			conn, err := d.DialContext(ctx, network, ap.String())
			if err == nil {
				return conn, nil
			}
			dialErr = err
		}
		switch {
		case dialErr != nil:
			return nil, dialErr
		case refused != nil:
			return nil, refused
		}
		return nil, &addressDenied{reason: ReasonDeniedCIDR}
	}
}

// rootPool is the system pool plus pemCAs (nil without extra CAs).
func rootPool(pemCAs []byte) (*x509.CertPool, error) {
	if len(pemCAs) == 0 {
		return nil, nil
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pemCAs) {
		return nil, errors.New("egress: no certificate in the CA PEM")
	}
	return pool, nil
}

// oneShot is the transport of one request with a client certificate (#602): HTTP/1.1, no
// keep-alive, never in the LRU; the caller closes it.
func (c *Client) oneShot(org core.OrgID, o *TLSOptions) (*http.Transport, error) {
	pool, err := rootPool(o.RootCAsPEM)
	if err != nil {
		return nil, err
	}
	return &http.Transport{
		Proxy:       nil, // never a proxy (T18-021)
		DialContext: c.dial(org),
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool, ServerName: o.ServerName,
			Certificates: []tls.Certificate{*o.ClientCert}},
		TLSHandshakeTimeout:   tlsTimeout,
		DisableKeepAlives:     true,
		ForceAttemptHTTP2:     false,
		TLSNextProto:          map[string]func(string, *tls.Conn) http.RoundTripper{}, // HTTP/1.1 only
		ResponseHeaderTimeout: maxTimeout,
	}, nil
}

// transport returns the transport of (org, TLS settings), creating it in the LRU.
func (c *Client) transport(org core.OrgID, o *TLSOptions) (*http.Transport, error) {
	k := transportKey{org: org}
	var pool *x509.CertPool
	if o != nil {
		k.serverName = o.ServerName
		if len(o.RootCAsPEM) > 0 {
			k.ca = sha256.Sum256(o.RootCAsPEM)
			var err error
			if pool, err = x509.SystemCertPool(); err != nil || pool == nil {
				pool = x509.NewCertPool()
			}
			if !pool.AppendCertsFromPEM(o.RootCAsPEM) {
				return nil, errors.New("egress: no certificate in the CA PEM")
			}
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.byKey[k]; ok {
		c.lru.MoveToFront(el)
		return el.Value.(*transportEntry).tr, nil
	}
	tr := &http.Transport{
		Proxy:                 nil, // never a proxy (T18-021; #602 adds one with destination pinning)
		DialContext:           c.dial(org),
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool, ServerName: k.serverName},
		TLSHandshakeTimeout:   tlsTimeout,
		ForceAttemptHTTP2:     true,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: maxTimeout,
	}
	c.byKey[k] = c.lru.PushFront(&transportEntry{key: k, tr: tr})
	for c.lru.Len() > transportCap {
		old := c.lru.Back()
		e := old.Value.(*transportEntry)
		c.lru.Remove(old)
		delete(c.byKey, e.key)
		e.tr.CloseIdleConnections()
	}
	return tr, nil
}

// Do sends r. It refuses, without dialling, a scheme other than https (or http with AllowHTTP),
// a host outside the allowlist, and mode deny; an address the rule refuses is a DeniedError too.
// Redirects are returned as the answer, never followed. The response body is drained up to
// MaxDrain and counted. Errors carry no URL: a *url.Error is unwrapped.
func (c *Client) Do(ctx context.Context, r Request) (*Response, error) {
	if c.p.Mode == ModeDeny {
		return nil, c.deny(ReasonMode)
	}
	u, err := url.Parse(r.URL)
	if err != nil {
		return nil, errors.New("egress: the URL does not parse")
	}
	if u.Scheme != "https" && (u.Scheme != "http" || !c.p.AllowHTTP) {
		return nil, c.deny(ReasonScheme)
	}
	if u.Host == "" || u.User != nil {
		return nil, errors.New("egress: the URL has no host or has credentials")
	}
	if c.p.Mode != ModeOpen && c.p.Mode != ModeAllowlist {
		return nil, c.deny(ReasonMode)
	}
	if !c.hostAllowed(u.Hostname()) {
		return nil, c.deny(ReasonHost)
	}
	if r.Keep < 0 || r.Keep > MaxKeep || (r.Keep > 0 && r.Peek > 0) {
		return nil, errors.New("egress: Keep out of range or with Peek")
	}
	var tr *http.Transport
	if r.TLS != nil && r.TLS.ClientCert != nil {
		// A client certificate's request has its own transport, closed when it returns: the key
		// is never kept past the request (T18-021, #602).
		if tr, err = c.oneShot(r.Org, r.TLS); err != nil {
			return nil, err
		}
		defer tr.CloseIdleConnections()
	} else if tr, err = c.transport(r.Org, r.TLS); err != nil {
		return nil, err
	}
	timeout := r.Timeout
	if timeout <= 0 || timeout > maxTimeout {
		timeout = maxTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	method := r.Method
	if method == "" {
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(r.Body))
	if err != nil {
		return nil, errors.New("egress: the request cannot be built")
	}
	for k, vs := range r.Header {
		req.Header[k] = vs
	}
	// Not replayable: without GetBody the transport never resends the request on a reused
	// connection (it would, for a body it can rewind and an Idempotency-Key), so one call is at
	// most one send (ADR-0074: one send mark, one HTTP attempt).
	req.GetBody = nil
	hc := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	start := time.Now()
	resp, err := hc.Do(req)
	if err != nil {
		return nil, c.unwrap(err)
	}
	defer func() { _ = resp.Body.Close() }()
	// A body that fails mid-read keeps the status and headers already received (a 2xx is
	// delivered; a 429 keeps its Retry-After). The first Peek (or Keep) bytes are kept for the
	// caller; a kept body one byte longer than Keep is an overflow.
	var peek, kept []byte
	var n int64
	overflow := false
	if p := min(max(r.Peek, 0), MaxPeek); p > 0 {
		buf := make([]byte, p)
		k, perr := io.ReadFull(resp.Body, buf)
		peek, n = buf[:k], int64(k)
		if perr != nil && !errors.Is(perr, io.EOF) && !errors.Is(perr, io.ErrUnexpectedEOF) {
			return &Response{Status: resp.StatusCode, Header: resp.Header, Length: n, Latency: time.Since(start), Truncated: true, Peek: peek}, nil
		}
	}
	if r.Keep > 0 {
		buf := make([]byte, r.Keep+1)
		k, kerr := io.ReadFull(resp.Body, buf)
		n, overflow = int64(k), k > r.Keep
		kept = buf[:min(k, r.Keep)]
		clear(buf[len(kept):])
		if kerr != nil && !errors.Is(kerr, io.EOF) && !errors.Is(kerr, io.ErrUnexpectedEOF) {
			return &Response{Status: resp.StatusCode, Header: resp.Header, Length: n, Latency: time.Since(start), Truncated: true, Body: kept,
				Overflow: overflow}, nil
		}
	}
	m, err := io.Copy(io.Discard, io.LimitReader(resp.Body, MaxDrain-n))
	return &Response{Status: resp.StatusCode, Header: resp.Header, Length: n + m, Latency: time.Since(start), Truncated: err != nil, Peek: peek,
		Body: kept, Overflow: overflow}, nil
}

// unwrap drops the *url.Error wrapper (it holds the URL) and maps a refused address to a
// DeniedError with the address rule's reason.
func (c *Client) unwrap(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		err = ue.Err
	}
	var ad *addressDenied
	if errors.As(err, &ad) {
		return c.deny(ad.reason)
	}
	return err
}
