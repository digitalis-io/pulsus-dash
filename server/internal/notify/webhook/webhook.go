// Package webhook is the generic webhook integration (kind "webhook", T16 §4.9, ALR-055): a
// v4-compatible JSON body rendered once per job, custom and secret headers, basic, bearer or
// OAuth2 client-credentials authentication (#602), a client certificate (#602), an HMAC-SHA256
// signature, and the job's Idempotency-Key.
package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/oauth2cc"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Kind is the integration kind.
const Kind = "webhook"

// Options configure the notifier: AllowHTTP accepts http URLs (egress.allow_http); Tokens is the
// OAuth2 token cache (#602; nil: OAuth2 webhooks fail with an internal error).
type Options struct {
	AllowHTTP bool
	Tokens    *oauth2cc.Cache
}

// Notifier is the webhook integration.
type Notifier struct {
	o Options
}

// New returns the notifier.
func New(o Options) *Notifier { return &Notifier{o: o} }

// WithTokens is a copy of the notifier using the token cache c (#602).
func (n *Notifier) WithTokens(c *oauth2cc.Cache) *Notifier {
	o := n.o
	o.Tokens = c
	return &Notifier{o: o}
}

// TokenKeys are the secrets the token step opens (notify.TokenSource): url and
// auth.client_secret for an OAuth2 webhook, none otherwise.
func (n *Notifier) TokenKeys(raw json.RawMessage) []string {
	s, err := parse(raw)
	if err != nil || s.Auth == nil || s.Auth.Kind != "oauth2" {
		return nil
	}
	return []string{"url", "auth.client_secret"}
}

// now is the token cache's clock (time.Now without a cache): a token's expiry is on it.
func (n *Notifier) now() time.Time {
	if n.o.Tokens != nil {
		return n.o.Tokens.Now()
	}
	return time.Now()
}

// errNoTokens: an OAuth2 webhook on a notifier without a token cache.
var errNoTokens = errors.New("webhook: no OAuth2 token cache")

// AcquireToken returns the OAuth2 access token of the settings (notify.TokenSource, #602 §4): the
// client secret must still be bound to the token endpoint, and the receiver must be https (else a
// scheme refusal, before any request). A test send's token is always requested anew. A token is
// handed out only with the acquire margin left; dc.Secrets holds url and auth.client_secret.
func (n *Notifier) AcquireToken(ctx context.Context, dc *notify.DeliveryCtx) (any, error) {
	s, err := parse(dc.Settings)
	if err != nil {
		return nil, err
	}
	if s.Auth == nil || s.Auth.Kind != "oauth2" || !bound(s) {
		return nil, errBadSecret
	}
	u, ok := dc.Secrets["url"]
	if !ok || !form.CheckStoredURL(string(u), n.o.AllowHTTP) {
		return nil, form.StoredURLError(dc.Egress, string(u), errBadURL)
	}
	if !strings.HasPrefix(strings.ToLower(string(u)), "https://") {
		return nil, dc.Egress.RefuseScheme()
	}
	secret, ok := dc.Secrets["auth.client_secret"]
	if !ok {
		return nil, errBadSecret
	}
	if n.o.Tokens == nil {
		return nil, errNoTokens
	}
	cfg := oauth2cc.Config{TokenURL: s.Auth.TokenURL, ClientID: s.Auth.ClientID, Audience: s.Auth.Audience, ClientAuth: s.Auth.ClientAuth,
		Scopes: s.Auth.Scopes}
	if s.TLS != nil && s.TLS.CACertPEM != "" {
		cfg.RootCAsPEM = []byte(s.TLS.CACertPEM)
	}
	tok, err := n.o.Tokens.Get(ctx, dc.Egress, dc.Org, cfg, secret, dc.Test)
	if err != nil {
		return nil, err
	}
	if tok.ExpiresAt().Sub(n.now()) < oauth2cc.AcquireMargin {
		n.o.Tokens.Invalidate(tok)
		return nil, &secrets.TokenEndpoint{Code: http.StatusOK, Reason: "token_expired"}
	}
	return tok, nil
}

// Kind is "webhook".
func (n *Notifier) Kind() string { return Kind }

// Caps: the webhook sends resolved notifications; it has no images, buttons or in-place updates.
func (n *Notifier) Caps() notify.Caps { return notify.Caps{Resolve: true} }

// errBadURL and errBadSecret are fixed errors of a stored value that fails the checks at send
// time; UseAll turns them into class internal with fixed text.
var (
	errBadURL    = errors.New("webhook: the stored URL is not acceptable")
	errBadSecret = errors.New("webhook: a stored secret is missing")
	errBadStatus = errors.New("webhook: the receiver answered a status outside 100-599")
)

// Send sends the stored body (dc.Body) once (§3.6). It keeps only the status, the content type's
// class and the drained length: the response body and every other header are discarded unread.
// A non-2xx answer is *secrets.HTTPStatus with the parsed Retry-After.
func (n *Notifier) Send(ctx context.Context, _ *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	s, err := parse(dc.Settings)
	if err != nil {
		return notify.Receipt{}, err
	}
	u, ok := dc.Secrets["url"]
	if !ok || !form.CheckStoredURL(string(u), n.o.AllowHTTP) {
		return notify.Receipt{}, form.StoredURLError(dc.Egress, string(u), errBadURL)
	}
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+dc.Version)
	h.Set("Idempotency-Key", `"`+hex.EncodeToString(dc.IdemKey[:])+`"`)
	for _, x := range s.Headers {
		switch {
		case x.Value != nil:
			h.Set(x.Name, *x.Value)
		default:
			v, ok := dc.Secrets["header."+strings.ToLower(x.Name)]
			if !ok {
				return notify.Receipt{}, errBadSecret
			}
			h.Set(x.Name, string(v))
		}
	}
	// An OAuth2 webhook (#602): the receiver is https whatever allow_http says, and the token
	// must have the wire margin left, else nothing is sent (notify.ErrNotSent).
	var tok oauth2cc.Token
	var bearer bool
	if a := s.Auth; a != nil && a.Kind == "oauth2" {
		if tok, bearer = dc.Token.(oauth2cc.Token); !bearer {
			return notify.Receipt{}, errBadSecret
		}
		if !strings.HasPrefix(strings.ToLower(string(u)), "https://") {
			return notify.Receipt{}, dc.Egress.RefuseScheme()
		}
		left := tok.ExpiresAt().Sub(n.now())
		if left < oauth2cc.WireMargin {
			return notify.Receipt{}, notify.ErrNotSent
		}
		// The send ends by the token's expiry.
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, time.Now().Add(left))
		defer cancel()
		dc.Timeout = min(dc.Timeout, left)
		h.Set("Authorization", tok.Authorization())
	}
	if a := s.Auth; a != nil {
		switch a.Kind {
		case "basic":
			pw, ok := dc.Secrets["auth.password"]
			if !ok {
				return notify.Receipt{}, errBadSecret
			}
			cred := make([]byte, 0, len(a.Username)+1+len(pw))
			cred = append(append(append(cred, a.Username...), ':'), pw...)
			h.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString(cred))
			clear(cred)
		case "bearer":
			tok, ok := dc.Secrets["auth.token"]
			if !ok {
				return notify.Receipt{}, errBadSecret
			}
			h.Set("Authorization", "Bearer "+string(tok))
		}
	}
	if s.Signing != nil {
		key, ok := dc.Secrets["signing.secret"]
		if !ok {
			return notify.Receipt{}, errBadSecret
		}
		now := time.Now
		if dc.Now != nil {
			now = dc.Now
		}
		ts := strconv.FormatInt(now().Unix(), 10)
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(ts + "."))
		mac.Write(dc.Body)
		sig, tsName := s.Signing.names()
		h.Set(tsName, ts)
		h.Set(sig, "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}
	var tlsOpts *egress.TLSOptions
	if t := s.TLS; t != nil && (t.CACertPEM != "" || t.ServerName != "" || t.ClientCert != nil) {
		tlsOpts = &egress.TLSOptions{RootCAsPEM: []byte(t.CACertPEM), ServerName: t.ServerName}
		if t.ClientCert != nil {
			// The client certificate (#602): parsed inside the send's UseAll, sent on a one-shot
			// transport, never kept past this request.
			cert, okC := dc.Secrets["tls.cert"]
			key, okK := dc.Secrets["tls.key"]
			if !okC || !okK {
				return notify.Receipt{}, errBadSecret
			}
			pair, err := tls.X509KeyPair(cert, key)
			if err != nil {
				return notify.Receipt{}, errBadSecret
			}
			tlsOpts.ClientCert = &pair
		}
	}
	method := s.Method
	if method == "" {
		method = http.MethodPost
	}
	resp, err := dc.Egress.Do(ctx, egress.Request{Org: dc.Org, Method: method, URL: string(u), Header: h, Body: dc.Body,
		Timeout: dc.Timeout, TLS: tlsOpts})
	if err != nil {
		return notify.Receipt{}, err
	}
	if !notify.ValidStatus(resp.Status) {
		// Not an HTTP status (#600 review r4): a failed response, kept without its code.
		return notify.Receipt{Latency: resp.Latency}, errBadStatus
	}
	rc := notify.Receipt{Status: resp.Status, Latency: resp.Latency,
		Resp: notify.ResponseMeta{ContentType: notify.ClassifyContentType(resp.Header.Get("Content-Type")), Length: resp.Length}}
	if resp.Status >= 200 && resp.Status <= 299 {
		return rc, nil
	}
	now := time.Now()
	if dc.Now != nil {
		now = dc.Now()
	}
	ra, _ := notify.ParseRetryAfter(resp.Header.Get("Retry-After"), resp.Header.Get("Date"), now)
	hs := &secrets.HTTPStatus{Code: resp.Status, RetryAfter: ra}
	if bearer && resp.Status == http.StatusUnauthorized {
		// The receiver refused the token: it is dropped from the cache. A cached one may have
		// been revoked, so the attempt is retried with a new one (token_rejected); a token
		// requested for this send makes the 401 the receiver's own answer.
		if n.o.Tokens != nil {
			n.o.Tokens.Invalidate(tok)
		}
		if tok.Cached() {
			hs.Reason = "token_rejected"
		}
	}
	return rc, hs
}

// Update is Send: a webhook cannot update a sent notification in place.
func (n *Notifier) Update(ctx context.Context, _ notify.Receipt, rn *notify.RenderedNotification, dc *notify.DeliveryCtx) (notify.Receipt, error) {
	return n.Send(ctx, rn, dc)
}

// HostOf is the destination host (#633, notify.HostOf): the url secret's host, lowercase, without
// its port; "" without a usable url.
func (n *Notifier) HostOf(_ json.RawMessage, secrets map[string][]byte) string {
	u, ok := secrets["url"]
	if !ok {
		return ""
	}
	return notify.URLHost(string(u))
}
