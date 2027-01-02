// Package pushto sends what the server itself has for a PulsusDB: its own profiles and the copy of the audit log (T19-011). It is past the client of the queries and its limits (T06-018), and past
// egress, since the address is the operator's.
package pushto

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Target is the PulsusDB. An empty Tenant or Database sends no header.
type Target struct {
	URL              string // without a path of a route
	Tenant, Database string
	Credentials      string // user:password, or ""
}

// Client posts to one route of it, over one connection of its own.
type Client struct {
	t    Target
	to   string
	http *http.Client
}

// Answer is what came back. Length is that of the body as the answer says it, -1 if it doesn't.
type Answer struct {
	Status int
	Header http.Header
	Body   []byte
	Length int64
}

// maxAnswer is the longest body that is read.
const maxAnswer = 64 << 10

// New returns a client for a route, which waits for an answer no longer than wait.
func New(t Target, route string, query url.Values, wait time.Duration) (*Client, error) {
	u, err := url.Parse(t.URL)
	if err != nil || u.Host == "" {
		return nil, errors.New("the address isn't a URL") // never with its text
	}
	u = u.JoinPath(route)
	u.RawQuery = query.Encode()
	return &Client{t: t, to: u.String(), http: &http.Client{
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			ForceAttemptHTTP2:     true,
			TLSHandshakeTimeout:   5 * time.Second,
			MaxConnsPerHost:       1,
			IdleConnTimeout:       90 * time.Second,
			ResponseHeaderTimeout: wait,
		},
		// A redirect could take the credentials elsewhere.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Post sends a body. Its error says in words of our own why there is no answer, without the address. If only the answer's body didn't come whole the Answer has all the rest beside the error.
func (c *Client) Post(ctx context.Context, contentType string, body []byte, more http.Header) (Answer, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.to, bytes.NewReader(body))
	if err != nil {
		return Answer{}, errors.New("the request can't be made")
	}
	for k, v := range more {
		req.Header[k] = v
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("User-Agent", "pulsus-dash")
	if c.t.Tenant != "" {
		req.Header.Set("X-Scope-OrgID", c.t.Tenant)
	}
	if c.t.Database != "" {
		req.Header.Set("X-Pulsus-Database", c.t.Database)
	}
	if user, password, ok := strings.Cut(c.t.Credentials, ":"); ok {
		req.SetBasicAuth(user, password)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return Answer{}, Why(err)
	}
	defer func() { _ = res.Body.Close() }()
	a := Answer{Status: res.StatusCode, Header: res.Header, Length: res.ContentLength}
	a.Body, err = io.ReadAll(io.LimitReader(res.Body, maxAnswer+1)) // also so that the connection is used again
	if err != nil {
		return a, Why(err)
	}
	if len(a.Body) > maxAnswer {
		return a, errors.New("the source's answer has no end")
	}
	return a, nil
}

// Why says in words of our own why there is no answer: the network's own texts name addresses.
func Why(err error) error {
	var dns *net.DNSError
	var op *net.OpError
	var cert *tls.CertificateVerificationError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return errors.New("the source doesn't answer in time")
	case errors.Is(err, context.Canceled):
		return context.Canceled
	case errors.As(err, &dns):
		return errors.New("the source's name isn't known")
	case errors.As(err, &op) && op.Op == "dial":
		return errors.New("the source can't be reached")
	case errors.As(err, &cert):
		return errors.New("the source's certificate isn't trusted")
	default:
		return errors.New("the connection to the source failed")
	}
}
