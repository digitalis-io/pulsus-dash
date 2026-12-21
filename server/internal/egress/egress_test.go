package egress

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// fakeResolver maps host names to addresses; any other name does not resolve.
type fakeResolver map[string][]netip.Addr

func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if a, ok := f[host]; ok {
		return a, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

func org(t *testing.T) core.OrgID {
	t.Helper()
	o, err := core.NewOrgID()
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	return c
}

// dialCounter counts the addresses the client dials.
type dialCounter struct {
	mu sync.Mutex
	n  int
}

func (d *dialCounter) hook(netip.AddrPort) { d.mu.Lock(); d.n++; d.mu.Unlock() }
func (d *dialCounter) count() int          { d.mu.Lock(); defer d.mu.Unlock(); return d.n }

func wantDenied(t *testing.T, err error, reason string) {
	t.Helper()
	var de *DeniedError
	if !errors.As(err, &de) {
		t.Fatalf("error %v, want *DeniedError{%s}", err, reason)
	}
	if de.Reason != reason || de.Refusal() != reason {
		t.Fatalf("denied reason %q (refusal %q), want %q", de.Reason, de.Refusal(), reason)
	}
	if !core.ValidRefusal(de.Refusal()) {
		t.Fatalf("refusal %q is not one of core.DeliveryRefusals", de.Refusal())
	}
}

// countingServer is an HTTP test server that counts new connections and requests.
type countingServer struct {
	*httptest.Server
	conns, reqs atomic.Int64
}

func newCountingServer(t *testing.T, h http.HandlerFunc) *countingServer {
	t.Helper()
	cs := &countingServer{}
	cs.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cs.reqs.Add(1)
		h(w, r)
	}))
	cs.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			cs.conns.Add(1)
		}
	}
	cs.Start()
	t.Cleanup(cs.Close)
	return cs
}

func port(t *testing.T, raw string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Port()
}

// TestEgressDenies: without an exception, loopback, private, link-local, CGNAT and mapped
// addresses are refused before any dial; plain http is refused without allow_http (T18-021).
func TestEgressDenies(t *testing.T) {
	dc := &dialCounter{}
	c := New(Policy{Mode: ModeOpen}, Options{onDial: dc.hook})
	o := org(t)
	for _, host := range []string{"127.0.0.2", "localhost", "10.1.2.3", "169.254.169.254", "[::1]", "[::ffff:127.0.0.2]", "100.64.0.1"} {
		_, err := c.Do(ctx(t), Request{Org: o, Method: http.MethodPost, URL: "https://" + host + ":8443/hook", Timeout: 2 * time.Second})
		wantDenied(t, err, "denied_cidr")
	}
	_, err := c.Do(ctx(t), Request{Org: o, Method: http.MethodPost, URL: "http://hook.example.test/x", Timeout: 2 * time.Second})
	wantDenied(t, err, "scheme")
	if n := dc.count(); n != 0 {
		t.Errorf("%d dials, want 0", n)
	}
}

// TestEgressExceptionIsPerOrg: org A's loopback exception lets A reach the server; org B is
// refused and A's pooled connection is not reused for B.
func TestEgressExceptionIsPerOrg(t *testing.T) {
	srv := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	a, b := org(t), org(t)
	c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
	resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL + "/a", Timeout: 2 * time.Second})
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("org A: %v, %v; want 200", resp, err)
	}
	before := srv.conns.Load()
	_, err = c.Do(ctx(t), Request{Org: b, Method: http.MethodPost, URL: srv.URL + "/b", Timeout: 2 * time.Second})
	wantDenied(t, err, "denied_cidr")
	if got := srv.conns.Load(); got != before {
		t.Errorf("connections %d after B, want %d (none accepted for B)", got, before)
	}
	if got := srv.reqs.Load(); got != 1 {
		t.Errorf("server saw %d requests, want 1 (A only)", got)
	}
}

// TestEgressClusterCIDR: cluster CIDRs are denied before dialling, and never excepted.
func TestEgressClusterCIDR(t *testing.T) {
	dc := &dialCounter{}
	res := fakeResolver{"hook.example.test": {netip.MustParseAddr("203.0.113.5")}}
	c := New(Policy{Mode: ModeOpen, ClusterCIDRs: []netip.Prefix{netip.MustParsePrefix("203.0.113.0/24")}}, Options{Resolver: res, onDial: dc.hook})
	_, err := c.Do(ctx(t), Request{Org: org(t), Method: http.MethodPost, URL: "https://hook.example.test/x", Timeout: 2 * time.Second})
	wantDenied(t, err, "cluster_cidr")
	if n := dc.count(); n != 0 {
		t.Errorf("%d dials, want 0", n)
	}
	a := org(t)
	c = New(Policy{Mode: ModeOpen, AllowHTTP: true, ClusterCIDRs: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/24")},
		Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{onDial: dc.hook})
	_, err = c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: "http://127.0.0.2:9/x", Timeout: 2 * time.Second})
	wantDenied(t, err, "cluster_cidr")
	if n := dc.count(); n != 0 {
		t.Errorf("%d dials, want 0", n)
	}
}

// TestEgressNoRedirects: a 302 or 307 is returned as the answer; its target gets nothing.
func TestEgressNoRedirects(t *testing.T) {
	second := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	for _, code := range []int{http.StatusFound, http.StatusTemporaryRedirect} {
		first := newCountingServer(t, func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, second.URL+"/x?token=t", code)
		})
		a := org(t)
		c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
		resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: first.URL + "/hook", Body: []byte("{}"), Timeout: 2 * time.Second})
		if err != nil || resp.Status != code {
			t.Fatalf("redirect %d: %v, %v; want the %d answer", code, resp, err, code)
		}
	}
	if n := second.reqs.Load(); n != 0 {
		t.Errorf("redirect target saw %d requests, want 0", n)
	}
}

// TestEgressIgnoresProxyEnv: the proxy variables are never used.
func TestEgressIgnoresProxyEnv(t *testing.T) {
	proxy := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	target := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)
	t.Setenv("NO_PROXY", "")
	a := org(t)
	res := fakeResolver{"hook.example.test": {netip.MustParseAddr("127.0.0.1")}}
	c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{Resolver: res})
	resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: "http://hook.example.test:" + port(t, target.URL) + "/x", Timeout: 2 * time.Second})
	if err != nil || resp.Status != http.StatusNoContent {
		t.Fatalf("request: %v, %v; want 204 from the target", resp, err)
	}
	if n := proxy.conns.Load(); n != 0 {
		t.Errorf("proxy saw %d connections, want 0", n)
	}
}

// TestEgressModes: allowlist refuses other hosts, deny refuses everything, both before dialling.
func TestEgressModes(t *testing.T) {
	dc := &dialCounter{}
	srv := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	a := org(t)
	res := fakeResolver{"ok.example.test": {netip.MustParseAddr("127.0.0.1")}, "other.example.test": {netip.MustParseAddr("127.0.0.1")}}
	exc := map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}
	c := New(Policy{Mode: ModeAllowlist, AllowHosts: []string{"ok.example.test"}, AllowHTTP: true, Exceptions: exc}, Options{Resolver: res, onDial: dc.hook})
	_, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: "http://other.example.test:" + port(t, srv.URL) + "/x", Timeout: 2 * time.Second})
	wantDenied(t, err, "host")
	if n := dc.count(); n != 0 {
		t.Errorf("allowlist: %d dials, want 0", n)
	}
	resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: "http://ok.example.test:" + port(t, srv.URL) + "/x", Timeout: 2 * time.Second})
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("allowlisted host: %v, %v; want 200", resp, err)
	}
	dc = &dialCounter{}
	c = New(Policy{Mode: ModeDeny, AllowHTTP: true, Exceptions: exc}, Options{Resolver: res, onDial: dc.hook})
	_, err = c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: "http://ok.example.test:" + port(t, srv.URL) + "/x", Timeout: 2 * time.Second})
	wantDenied(t, err, "mode")
	if n := dc.count(); n != 0 {
		t.Errorf("deny: %d dials, want 0", n)
	}
}

// TestEgressErrorHasNoPath: a transport error carries no part of the URL's path or query.
func TestEgressErrorHasNoPath(t *testing.T) {
	a := org(t)
	res := fakeResolver{"h": {netip.MustParseAddr("127.0.0.1")}}
	c := New(Policy{Mode: ModeOpen, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{Resolver: res})
	_, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: "https://h:1/secret/p?token=t", Timeout: 2 * time.Second})
	if !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("error %v, want the connection refused", err)
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		t.Errorf("error is a *url.Error; want it unwrapped")
	}
	for _, s := range []string{"secret", "token"} {
		if strings.Contains(err.Error(), s) {
			t.Errorf("error %q contains %q", err.Error(), s)
		}
	}
}

// truncating answers code with Retry-After and a body cut short of its Content-Length.
func truncating(code int) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "7200")
		w.Header().Set("Content-Length", "100")
		w.WriteHeader(code)
		_, _ = w.Write([]byte("short"))
	}
}

// TestEgressTruncatedBodyKeepsStatus: a body that fails mid-read keeps the status and headers
// already received (review r1 #3).
func TestEgressTruncatedBodyKeepsStatus(t *testing.T) {
	a := org(t)
	c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
	for _, code := range []int{http.StatusOK, http.StatusTooManyRequests} {
		srv := newCountingServer(t, truncating(code))
		resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL + "/x", Timeout: 2 * time.Second})
		if err != nil {
			t.Fatalf("%d with a truncated body: %v, want the answer", code, err)
		}
		if resp.Status != code || resp.Header.Get("Retry-After") != "7200" || !resp.Truncated || resp.Length != 5 {
			t.Errorf("%d: response %+v, want the status, Retry-After 7200, truncated, length 5", code, resp)
		}
	}
}

// TestEgressNoTransportReplay: a request on a reused connection that fails after it was written
// is not resent by the transport, even with an Idempotency-Key and a rewindable body (review r1
// #4): one call is at most one send.
func TestEgressNoTransportReplay(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	var reqs atomic.Int64
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer func() { _ = conn.Close() }()
				br := bufio.NewReader(conn)
				for {
					r, err := http.ReadRequest(br)
					if err != nil {
						return
					}
					_, _ = io.Copy(io.Discard, r.Body)
					if reqs.Add(1) == 2 {
						return // the second request, on the reused connection: closed unanswered
					}
					_, _ = conn.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"))
				}
			}()
		}
	}()
	a := org(t)
	c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
	h := http.Header{"Idempotency-Key": {`"k"`}}
	u := "http://" + ln.Addr().String() + "/hook"
	if resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: u, Header: h, Body: []byte("{}"), Timeout: 2 * time.Second}); err != nil || resp.Status != 200 {
		t.Fatalf("first request: %v, %v", resp, err)
	}
	if _, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: u, Header: h, Body: []byte("{}"), Timeout: 2 * time.Second}); err == nil {
		t.Error("the second request succeeded; want the failure of its one send")
	}
	time.Sleep(200 * time.Millisecond)
	if n := reqs.Load(); n != 2 {
		t.Errorf("the receiver read %d requests, want 2 (no transport replay)", n)
	}
}

// TestEgressRefusalReasons (#615): a host whose answers are all refused carries the first refused
// address's reason; the error text names the reason only, never the host or the address.
func TestEgressRefusalReasons(t *testing.T) {
	res := fakeResolver{
		"private.example.test": {netip.MustParseAddr("10.20.30.40")},
		"cluster.example.test": {netip.MustParseAddr("203.0.113.7"), netip.MustParseAddr("10.20.30.41")},
		"mixed.example.test":   {netip.MustParseAddr("10.20.30.42"), netip.MustParseAddr("203.0.113.8")},
	}
	var denied []string
	c := New(Policy{Mode: ModeOpen, ClusterCIDRs: []netip.Prefix{netip.MustParsePrefix("203.0.113.0/24")}},
		Options{Resolver: res, Denied: func(r string) { denied = append(denied, r) }})
	for host, want := range map[string]string{"private.example.test": "denied_cidr", "cluster.example.test": "cluster_cidr",
		"mixed.example.test": "denied_cidr"} {
		denied = nil
		_, err := c.Do(ctx(t), Request{Org: org(t), Method: http.MethodPost, URL: "https://" + host + "/p?token=x", Timeout: 2 * time.Second})
		wantDenied(t, err, want)
		for _, s := range []string{host, "10.20.30", "203.0.113", "token"} {
			if strings.Contains(err.Error(), s) {
				t.Errorf("%s: error %q names %q", host, err.Error(), s)
			}
		}
		if len(denied) != 1 || denied[0] != want {
			t.Errorf("%s: Denied called with %v, want [%s]", host, denied, want)
		}
	}
}

// TestDialPolicy (#574, T18-021): Dial applies Do's policy to a TCP connection: mode deny, an
// allowlist miss, link-local, loopback without and with the organisation's exception, and a
// cluster CIDR, each with its reason and no dial when refused; an allowed address connects.
func TestDialPolicy(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	p := uint16(ln.Addr().(*net.TCPAddr).Port) //nolint:gosec // a listener port
	a := org(t)
	exc := map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}
	res := fakeResolver{"relay.example.test": {netip.MustParseAddr("127.0.0.1")}, "meta.example.test": {netip.MustParseAddr("169.254.169.254")},
		"cluster.example.test": {netip.MustParseAddr("203.0.113.9")}}
	cluster := []netip.Prefix{netip.MustParsePrefix("203.0.113.0/24")}
	cases := []struct {
		name   string
		policy Policy
		org    core.OrgID
		host   string
		reason string
	}{
		{"deny", Policy{Mode: ModeDeny, Exceptions: exc}, a, "relay.example.test", ReasonMode},
		{"allowlist miss", Policy{Mode: ModeAllowlist, AllowHosts: []string{"other.example.test"}, Exceptions: exc}, a, "relay.example.test", ReasonHost},
		{"link-local", Policy{Mode: ModeOpen, Exceptions: exc}, a, "meta.example.test", ReasonDeniedCIDR},
		{"loopback without an exception", Policy{Mode: ModeOpen, Exceptions: exc}, org(t), "relay.example.test", ReasonDeniedCIDR},
		{"loopback literal without an exception", Policy{Mode: ModeOpen}, a, "127.0.0.1", ReasonDeniedCIDR},
		{"cluster", Policy{Mode: ModeOpen, ClusterCIDRs: cluster, Exceptions: exc}, a, "cluster.example.test", ReasonClusterCIDR},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var dc dialCounter
			c := New(tc.policy, Options{Resolver: res, onDial: dc.hook})
			conn, err := c.Dial(ctx(t), DialRequest{Org: tc.org, Host: tc.host, Port: p})
			if conn != nil {
				_ = conn.Close()
			}
			wantDenied(t, err, tc.reason)
			if dc.count() != 0 {
				t.Errorf("%d dials, want none", dc.count())
			}
			if strings.Contains(err.Error(), tc.host) || strings.Contains(err.Error(), "127.0.0") {
				t.Errorf("error %q names the host or the address", err.Error())
			}
		})
	}
	for _, host := range []string{"relay.example.test", "127.0.0.1"} {
		var dc dialCounter
		c := New(Policy{Mode: ModeAllowlist, AllowHosts: []string{"relay.example.test", "127.0.0.1"}, Exceptions: exc}, Options{Resolver: res, onDial: dc.hook})
		conn, err := c.Dial(ctx(t), DialRequest{Org: a, Host: host, Port: p})
		if err != nil {
			t.Fatalf("%s: dial with the exception: %v", host, err)
		}
		_ = conn.Close()
		if dc.count() != 1 {
			t.Errorf("%s: %d dials, want 1", host, dc.count())
		}
	}
	cfg, err := New(Policy{}, Options{}).TLSConfig("relay.example.test", &TLSOptions{ServerName: "mail.example.test"})
	if err != nil || cfg.MinVersion != tls.VersionTLS12 || cfg.ServerName != "mail.example.test" {
		t.Errorf("TLSConfig = %+v, %v; want TLS 1.2+ and the configured server name", cfg, err)
	}
	if cfg, err := New(Policy{}, Options{}).TLSConfig("relay.example.test", nil); err != nil || cfg.ServerName != "relay.example.test" {
		t.Errorf("TLSConfig without options: %+v, %v; want the host as the server name", cfg, err)
	}
}

// TestPeek (#574): Peek keeps the first bytes of the body; Length still counts every byte drained.
func TestPeek(t *testing.T) {
	a := org(t)
	srv := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(strings.Repeat("p", 64) + strings.Repeat("x", 1<<20-64)))
	})
	c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
	resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL, Timeout: 5 * time.Second, Peek: 64})
	if err != nil {
		t.Fatal(err)
	}
	if string(resp.Peek) != strings.Repeat("p", 64) || resp.Length != 1<<20 || resp.Truncated {
		t.Errorf("peek %d bytes, length %d, truncated %v; want 64 bytes of p and 1 MiB", len(resp.Peek), resp.Length, resp.Truncated)
	}
	resp, err = c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL, Timeout: 5 * time.Second})
	if err != nil || resp.Peek != nil || resp.Length != 1<<20 {
		t.Errorf("no peek: %v, %d bytes kept, length %d", err, len(resp.Peek), resp.Length)
	}
}

// testCA is a certificate authority issuing client certificates for the tests.
type testCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func newTestCA(t *testing.T) *testCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test-ca"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &testCA{cert: cert, key: key}
}

// client issues a client certificate with the common name cn.
func (ca *testCA) client(t *testing.T, cn string) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, tpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	kd, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	pair, err := tls.X509KeyPair(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kd}))
	if err != nil {
		t.Fatal(err)
	}
	return pair
}

// TestDoClientCert (#602, T18-021): a TLS 1.2 receiver requiring a client certificate sees the
// certificate of each request (A, then B); a request without one fails the handshake (class tls);
// none of the three transports enters the LRU.
func TestDoClientCert(t *testing.T) {
	ca := newTestCA(t)
	pool := x509.NewCertPool()
	pool.AddCert(ca.cert)
	var mu sync.Mutex
	var peers []string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
			peers = append(peers, r.TLS.PeerCertificates[0].Subject.CommonName)
		}
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	// TLS 1.2: a missing client certificate fails the handshake itself (plan #602 §8 risk 5).
	srv.TLS = &tls.Config{ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: pool, MaxVersion: tls.VersionTLS12} // #nosec G402 -- pinned for the test
	srv.StartTLS()
	t.Cleanup(srv.Close)
	serverPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	a := org(t)
	c := New(Policy{Mode: ModeOpen, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
	certA, certB := ca.client(t, "pulsus-a"), ca.client(t, "pulsus-b")
	for _, cc := range []*tls.Certificate{&certA, &certB} {
		resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL + "/hook", Timeout: 5 * time.Second,
			TLS: &TLSOptions{RootCAsPEM: serverPEM, ClientCert: cc}})
		if err != nil || resp.Status != http.StatusOK {
			t.Fatalf("with a client certificate: %v, %v; want 200", resp, err)
		}
	}
	_, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL + "/hook", Timeout: 5 * time.Second,
		TLS: &TLSOptions{RootCAsPEM: serverPEM}})
	if err == nil {
		t.Fatal("a request without a client certificate succeeded")
	}
	var se *secrets.SendError
	if !errors.As(secrets.UseAll(nil, func([][]byte) error { return err }), &se) || se.Class != secrets.ClassTLS {
		t.Errorf("error %v classified %+v, want class tls", err, se)
	}
	mu.Lock()
	got := strings.Join(peers, ",")
	mu.Unlock()
	if got != "pulsus-a,pulsus-b" {
		t.Errorf("peers %q, want pulsus-a,pulsus-b", got)
	}
	// Only the request without a client certificate made a pooled transport.
	c.mu.Lock()
	n := c.lru.Len()
	c.mu.Unlock()
	if n != 1 {
		t.Errorf("%d pooled transports, want 1 (the client-certificate requests are never pooled)", n)
	}
}

// TestDoKeep (#602): Keep keeps the first body bytes and reports an overflow; Peek and Keep
// together are refused.
func TestDoKeep(t *testing.T) {
	a := org(t)
	srv := newCountingServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(strings.Repeat("k", 100)))
	})
	c := New(Policy{Mode: ModeOpen, AllowHTTP: true, Exceptions: map[core.OrgID][]netip.Prefix{a: {netip.MustParsePrefix("127.0.0.0/8")}}}, Options{})
	resp, err := c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL, Timeout: 5 * time.Second, Keep: 64})
	if err != nil || string(resp.Body) != strings.Repeat("k", 64) || !resp.Overflow || resp.Length != 100 {
		t.Fatalf("Keep 64: %v; body %d bytes, overflow %v, length %v; want 64 bytes, overflow and length 100", err, len(bodyOf(resp)), overflowOf(resp), lengthOf(resp))
	}
	resp, err = c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL, Timeout: 5 * time.Second, Keep: 200})
	if err != nil || string(resp.Body) != strings.Repeat("k", 100) || resp.Overflow {
		t.Fatalf("Keep 200: %v; body %d bytes, overflow %v; want 100 bytes", err, len(bodyOf(resp)), overflowOf(resp))
	}
	before := srv.reqs.Load()
	if _, err = c.Do(ctx(t), Request{Org: a, Method: http.MethodPost, URL: srv.URL, Timeout: 5 * time.Second, Keep: 64, Peek: 8}); err == nil {
		t.Error("Peek with Keep was not refused")
	}
	if srv.reqs.Load() != before {
		t.Error("Peek with Keep reached the server")
	}
}

func bodyOf(r *Response) []byte {
	if r == nil {
		return nil
	}
	return r.Body
}

func overflowOf(r *Response) bool { return r != nil && r.Overflow }

func lengthOf(r *Response) int64 {
	if r == nil {
		return -1
	}
	return r.Length
}
