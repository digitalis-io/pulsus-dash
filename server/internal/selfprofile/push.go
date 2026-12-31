package selfprofile

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ingestPath takes one pprof profile a request, as a form.
const ingestPath = "/api/profiles/v1/ingest"

// blockNames tell the source that a profile is of blocking: its values have the names of a lock profile's.
const blockNames = `{"contentions":{"display-name":"block_count"},"delay":{"display-name":"block_duration"}}`

// pusher sends profiles over a connection of its own, past the client of the queries and its limits (T06-018).
type pusher struct {
	o      Options
	to     string
	client *http.Client
}

func newPusher(o Options) (*pusher, error) {
	u, err := url.Parse(o.URL)
	if err != nil || u.Host == "" {
		return nil, errors.New("self-telemetry: the address isn't a URL") // never with its text
	}
	u = u.JoinPath(ingestPath)
	u.RawQuery = url.Values{"name": {seriesName(o)}, "spyName": {"gospy"}}.Encode()
	return &pusher{o: o, to: u.String(), client: &http.Client{
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			ForceAttemptHTTP2:     true,
			TLSHandshakeTimeout:   5 * time.Second,
			MaxConnsPerHost:       1,
			IdleConnTimeout:       90 * time.Second,
			ResponseHeaderTimeout: maxPush,
		},
		// A redirect could take the credentials elsewhere.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// seriesName is the service with its labels, in the form that the source reads: no quotes, so a sign of the form
// itself becomes "_".
func seriesName(o Options) string {
	clean := func(s string) string {
		s = strings.Map(func(r rune) rune {
			if r <= ' ' || r > '~' || strings.ContainsRune(",{}=\"", r) {
				return '_'
			}
			return r
		}, s)
		return s[:min(len(s), 200)]
	}
	var labels []string
	if o.Node != "" {
		labels = append(labels, "node="+clean(o.Node))
	}
	if o.Version != "" {
		labels = append(labels, "service_version="+clean(o.Version))
	}
	return Service + "{" + strings.Join(labels, ",") + "}"
}

// send sends one zipped profile. Its error names no address.
func (p *pusher) send(ctx context.Context, kind string, zipped []byte) error {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	part := func(name string, data []byte) error {
		w, err := form.CreateFormFile(name, name)
		if err == nil {
			_, err = w.Write(data)
		}
		return err
	}
	if err := part("profile", zipped); err != nil {
		return err
	}
	if kind == "block" {
		if err := part("sample_type_config", []byte(blockNames)); err != nil {
			return err
		}
	}
	if err := form.Close(); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.to, &body)
	if err != nil {
		return errors.New("the request can't be made")
	}
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.Header.Set("User-Agent", Service)
	req.Header.Set("X-Pulsus-Async", "1") // T06-018
	if p.o.Tenant != "" {
		req.Header.Set("X-Scope-OrgID", p.o.Tenant)
	}
	if p.o.Database != "" {
		req.Header.Set("X-Pulsus-Database", p.o.Database)
	}
	if user, password, ok := strings.Cut(p.o.Credentials, ":"); ok {
		req.SetBasicAuth(user, password)
	}
	res, err := p.client.Do(req)
	if err != nil {
		return sendError(err)
	}
	defer func() { _ = res.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10)) // so that the connection is used again
	if res.StatusCode/100 != 2 {
		return fmt.Errorf("the source answers %d", res.StatusCode)
	}
	return nil
}

// sendError says in words of our own why there is no answer: the network's own texts name addresses.
func sendError(err error) error {
	var dns *net.DNSError
	var op *net.OpError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return errors.New("the source doesn't answer in time")
	case errors.Is(err, context.Canceled):
		return context.Canceled
	case errors.As(err, &dns):
		return errors.New("the source's name isn't known")
	case errors.As(err, &op) && op.Op == "dial":
		return errors.New("the source can't be reached")
	default:
		return errors.New("the connection to the source failed")
	}
}
