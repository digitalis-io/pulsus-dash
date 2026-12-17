// Package oauth2cc is the webhook's OAuth2 client-credentials token source (#602, ALR-055,
// RFC 6749 §4.4, ADR-0085): a token request is a credential request, sent through the egress
// client with the webhook's CAs, and its access token is kept in a per-process cache with its
// absolute expiry. Tokens are never stored, logged or answered; they print "[redacted]".
package oauth2cc

import (
	"bytes"
	"container/list"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// Config is a token request's settings: the token endpoint, the client id, the audience, how the
// client authenticates (basic, the default, or body), the scopes and the extra trusted CAs (PEM).
type Config struct {
	TokenURL, ClientID, Audience, ClientAuth string
	Scopes                                   []string
	RootCAsPEM                               []byte
}

// cacheKey is a token's identity: the organisation and an HMAC of the configuration and the
// client secret under the cache's own random key (so the key reveals nothing of the secret).
type cacheKey struct {
	org core.OrgID
	h   [32]byte
}

// Token is an access token with its absolute expiry on the cache's clock. It prints
// "[redacted]" in every form; only Authorization returns its value.
type Token struct {
	v         string
	key       cacheKey
	gen       uint64
	expiresAt time.Time
	cached    bool
	now       func() time.Time // the cache's clock (time.Now for a test token)
}

const redacted = "[redacted]"

// Authorization is the request header's value: "Bearer " and the token.
func (t Token) Authorization() string { return "Bearer " + t.v }

// ExpiresAt is the token's absolute expiry on the cache's clock.
func (t Token) ExpiresAt() time.Time { return t.expiresAt }

// UsableAtMark reports whether at least the acquire margin is left on the cache's clock
// (notify.TokenUsability: rechecked immediately before the receiver mark).
func (t Token) UsableAtMark() bool {
	now := time.Now
	if t.now != nil {
		now = t.now
	}
	return t.expiresAt.Sub(now()) >= AcquireMargin
}

// Cached reports whether the token came from the cache rather than a request made for this call.
func (t Token) Cached() bool { return t.cached }

// String is "[redacted]".
func (Token) String() string { return redacted }

// GoString is "[redacted]".
func (Token) GoString() string { return redacted }

// Format writes "[redacted]" for every verb.
func (Token) Format(f fmt.State, _ rune) { _, _ = io.WriteString(f, redacted) }

// LogValue is "[redacted]".
func (Token) LogValue() slog.Value { return slog.StringValue(redacted) }

// MarshalJSON is the JSON string "[redacted]".
func (Token) MarshalJSON() ([]byte, error) { return []byte(`"` + redacted + `"`), nil }

// MarshalText is "[redacted]".
func (Token) MarshalText() ([]byte, error) { return []byte(redacted), nil }

// NewTestToken is a token of value v expiring at expiresAt, not from any cache: for tests only
// (oauth2cctest.Token).
func NewTestToken(v string, expiresAt time.Time) Token { return Token{v: v, expiresAt: expiresAt} }

// The token rules (#602 §3).
const (
	// AcquireMargin is the least lifetime a token is handed out with.
	AcquireMargin = 30 * time.Second
	// WireMargin is the least lifetime a token is sent with.
	WireMargin = 10 * time.Second
	// DefaultCap is the cache's default capacity.
	DefaultCap = 1024
	// defaultLifetime is the lifetime of an answer without expires_in.
	defaultLifetime = 300 * time.Second
	// maxLifetime caps expires_in.
	maxLifetime = 24 * time.Hour
	// refreshLead is how long before its end a token is refreshed: min(60 s, L/2).
	refreshLead = 60 * time.Second
	// requestTimeout bounds a token request.
	requestTimeout = 10 * time.Second
	// maxTokenLen bounds an access token.
	maxTokenLen = 8192
)

// rfc6749Errors are the token endpoint's error codes a failure keeps (RFC 6749 §5.2).
var rfc6749Errors = map[string]bool{"invalid_request": true, "invalid_client": true, "invalid_grant": true, "unauthorized_client": true,
	"unsupported_grant_type": true, "invalid_scope": true}

// CacheOptions are the cache's capacity (default 1024 tokens), clock (default time.Now), metrics
// registerer (nil: unregistered) and the version the token requests' User-Agent names.
type CacheOptions struct {
	Cap     int
	Now     func() time.Time
	Reg     prometheus.Registerer
	Version string
}

// entry is one cached token: its value and when it stops being usable.
type entry struct {
	key       cacheKey
	v         string
	gen       uint64
	expiresAt time.Time
	refreshAt time.Time // start + L − min(60 s, L/2)
}

// Cache keeps access tokens per organisation and token identity, at most Cap of them (least
// recently used first out). One request per identity is in flight: concurrent callers wait for
// it. Entries never hold the client secret. It is safe for concurrent use.
type Cache struct {
	o        CacheOptions
	hkey     []byte
	requests *prometheus.CounterVec
	hits     prometheus.Counter

	mu       sync.Mutex
	gen      uint64
	lru      *list.List // of *entry, most recent first
	entries  map[cacheKey]*list.Element
	inflight map[cacheKey]chan struct{}
}

// NewCache returns an empty cache and registers its two counters with o.Reg.
func NewCache(o CacheOptions) (*Cache, error) {
	if o.Cap <= 0 {
		o.Cap = DefaultCap
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	k := make([]byte, 32)
	if _, err := rand.Read(k); err != nil {
		return nil, fmt.Errorf("oauth2cc: cache key: %w", err)
	}
	c := &Cache{o: o, hkey: k, lru: list.New(), entries: map[cacheKey]*list.Element{}, inflight: map[cacheKey]chan struct{}{},
		requests: prometheus.NewCounterVec(prometheus.CounterOpts{Name: "dash_alerting_oauth2_token_requests_total",
			Help: "OAuth2 token requests of webhooks by outcome: ok, token_expired, refused (egress policy) or failed"}, []string{"outcome"}),
		hits: prometheus.NewCounter(prometheus.CounterOpts{Name: "dash_alerting_oauth2_token_cache_hits_total",
			Help: "OAuth2 access tokens of webhooks served from the cache"})}
	if o.Reg != nil {
		for _, m := range []prometheus.Collector{c.requests, c.hits} {
			if err := o.Reg.Register(m); err != nil {
				return nil, fmt.Errorf("oauth2cc: metrics: %w", err)
			}
		}
	}
	return c, nil
}

// Now is the cache's clock: every token's expiry is on it.
func (c *Cache) Now() time.Time { return c.o.Now() }

// Len is the number of tokens kept.
func (c *Cache) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lru.Len()
}

// keyOf is the identity of (org, cfg, secret): HMAC-SHA256 under the cache's key of the
// length-prefixed URL, client id, audience, client auth, sorted scopes and the CAs' SHA-256, a 0
// byte and the secret.
func (c *Cache) keyOf(org core.OrgID, cfg Config, secret []byte) cacheKey {
	m := hmac.New(sha256.New, c.hkey)
	var n [8]byte
	put := func(s string) {
		binary.BigEndian.PutUint64(n[:], uint64(len(s)))
		m.Write(n[:])
		m.Write([]byte(s))
	}
	put(cfg.TokenURL)
	put(cfg.ClientID)
	put(cfg.Audience)
	put(clientAuth(cfg))
	scopes := slices.Clone(cfg.Scopes)
	slices.Sort(scopes)
	binary.BigEndian.PutUint64(n[:], uint64(len(scopes)))
	m.Write(n[:])
	for _, s := range scopes {
		put(s)
	}
	ca := sha256.Sum256(cfg.RootCAsPEM)
	m.Write(ca[:])
	m.Write([]byte{0})
	m.Write(secret)
	k := cacheKey{org: org}
	copy(k.h[:], m.Sum(nil))
	return k
}

func clientAuth(cfg Config) string {
	if cfg.ClientAuth == "body" {
		return "body"
	}
	return "basic"
}

// usable reports whether a token may be handed out at now: at least the acquire margin left,
// and not yet due for its refresh.
func usable(expiresAt, refreshAt, now time.Time) bool {
	return expiresAt.Sub(now) >= AcquireMargin && now.Before(refreshAt)
}

// Get returns a usable cached token of (org, cfg, secret) unless fresh. Otherwise this caller
// requests one as the identity's leader while later callers wait for it; a waiter whose leader
// failed requests itself. A fresh Get (a test send) always requests, and its token replaces the
// cached one. Errors: a *secrets.TokenEndpoint, an *egress.DeniedError, or ctx's error.
func (c *Cache) Get(ctx context.Context, eg *egress.Client, org core.OrgID, cfg Config, secret []byte, fresh bool) (Token, error) {
	key := c.keyOf(org, cfg, secret)
	if fresh {
		return c.fetch(ctx, eg, key, cfg, secret)
	}
	for {
		c.mu.Lock()
		if el, ok := c.entries[key]; ok {
			e := el.Value.(*entry)
			if usable(e.expiresAt, e.refreshAt, c.o.Now()) {
				c.lru.MoveToFront(el)
				c.mu.Unlock()
				c.hits.Inc()
				return Token{v: e.v, key: key, gen: e.gen, expiresAt: e.expiresAt, cached: true, now: c.o.Now}, nil
			}
		}
		if ch, ok := c.inflight[key]; ok {
			c.mu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return Token{}, ctx.Err()
			}
		}
		ch := make(chan struct{})
		c.inflight[key] = ch
		c.mu.Unlock()
		tok, err := c.fetch(ctx, eg, key, cfg, secret)
		c.mu.Lock()
		delete(c.inflight, key)
		close(ch)
		c.mu.Unlock()
		return tok, err
	}
}

// Invalidate drops t's entry while it is still the entry t came from (a later token is kept).
func (c *Cache) Invalidate(t Token) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[t.key]; ok && el.Value.(*entry).gen == t.gen {
		c.lru.Remove(el)
		delete(c.entries, t.key)
	}
}

// put inserts the token of key, evicting the least recently used past Cap.
func (c *Cache) put(key cacheKey, v string, expiresAt, refreshAt time.Time) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gen++
	e := &entry{key: key, v: v, gen: c.gen, expiresAt: expiresAt, refreshAt: refreshAt}
	if el, ok := c.entries[key]; ok {
		el.Value = e
		c.lru.MoveToFront(el)
		return e.gen
	}
	c.entries[key] = c.lru.PushFront(e)
	for c.lru.Len() > c.o.Cap {
		old := c.lru.Back()
		c.lru.Remove(old)
		delete(c.entries, old.Value.(*entry).key)
	}
	return e.gen
}

// drop removes key's entry.
func (c *Cache) drop(key cacheKey) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[key]; ok {
		c.lru.Remove(el)
		delete(c.entries, key)
	}
}

// fetch requests a token (RFC 6749 §4.4) and caches it. The lifetime starts before the request.
func (c *Cache) fetch(ctx context.Context, eg *egress.Client, key cacheKey, cfg Config, secret []byte) (Token, error) {
	start := c.o.Now()
	body, hdr := request(cfg, secret, c.o.Version)
	resp, err := eg.Do(ctx, egress.Request{Org: key.org, Method: http.MethodPost, URL: cfg.TokenURL, Header: hdr, Body: body,
		Timeout: requestTimeout, Keep: egress.MaxKeep, TLS: tlsOf(cfg)})
	clear(body)
	if err != nil {
		var de *egress.DeniedError
		switch {
		case errors.As(err, &de):
			c.requests.WithLabelValues("refused").Inc()
			return Token{}, err
		case ctx.Err() != nil:
			return Token{}, ctx.Err()
		}
		c.requests.WithLabelValues("failed").Inc()
		return Token{}, &secrets.TokenEndpoint{Cause: err}
	}
	defer clear(resp.Body)
	v, life, err := parse(resp, c.o.Now())
	if err != nil {
		c.requests.WithLabelValues("failed").Inc()
		return Token{}, err
	}
	expiresAt := start.Add(life)
	refreshAt := expiresAt.Add(-min(refreshLead, life/2))
	if life <= 0 || !usable(expiresAt, refreshAt, c.o.Now()) {
		// Never cached, and an older entry of the identity goes too.
		c.drop(key)
		c.requests.WithLabelValues("token_expired").Inc()
		return Token{}, &secrets.TokenEndpoint{Code: resp.Status, Reason: "token_expired"}
	}
	c.requests.WithLabelValues("ok").Inc()
	gen := c.put(key, v, expiresAt, refreshAt)
	return Token{v: v, key: key, gen: gen, expiresAt: expiresAt, now: c.o.Now}, nil
}

// tlsOf is the token request's TLS settings: the webhook's CAs, no server name, no client
// certificate.
func tlsOf(cfg Config) *egress.TLSOptions {
	if len(cfg.RootCAsPEM) == 0 {
		return nil
	}
	return &egress.TLSOptions{RootCAsPEM: cfg.RootCAsPEM}
}

// request is the token request's form and headers. With basic client authentication the
// credentials are form-encoded, then joined and base64-encoded (RFC 6749 §2.3.1). The caller
// clears the body.
func request(cfg Config, secret []byte, version string) ([]byte, http.Header) {
	var b bytes.Buffer
	b.WriteString("grant_type=client_credentials")
	if len(cfg.Scopes) > 0 {
		b.WriteString("&scope=" + url.QueryEscape(strings.Join(cfg.Scopes, " ")))
	}
	if cfg.Audience != "" {
		b.WriteString("&audience=" + url.QueryEscape(cfg.Audience))
	}
	h := http.Header{}
	h.Set("Content-Type", "application/x-www-form-urlencoded")
	h.Set("Accept", "application/json")
	h.Set("User-Agent", "pulsus-dash/"+version)
	esc := formEscape(secret)
	defer clear(esc)
	if clientAuth(cfg) == "body" {
		b.WriteString("&client_id=" + url.QueryEscape(cfg.ClientID) + "&client_secret=")
		b.Write(esc)
		return b.Bytes(), h
	}
	id := url.QueryEscape(cfg.ClientID)
	cred := make([]byte, 0, len(id)+1+len(esc))
	cred = append(append(append(cred, id...), ':'), esc...)
	enc := make([]byte, base64.StdEncoding.EncodedLen(len(cred)))
	base64.StdEncoding.Encode(enc, cred)
	h.Set("Authorization", "Basic "+string(enc))
	clear(cred)
	clear(enc)
	return b.Bytes(), h
}

// formEscape is url.QueryEscape into a byte slice the caller can clear.
func formEscape(s []byte) []byte {
	const hexDigits = "0123456789ABCDEF"
	out := make([]byte, 0, len(s)*3)
	for _, c := range s {
		switch {
		case 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z', '0' <= c && c <= '9', c == '-', c == '_', c == '.', c == '~':
			out = append(out, c)
		case c == ' ':
			out = append(out, '+')
		default:
			out = append(out, '%', hexDigits[c>>4], hexDigits[c&15])
		}
	}
	return out
}

// answer is a token answer's members (RFC 6749 §5.1, §5.2).
type answer struct {
	AccessToken *string         `json:"access_token"`
	TokenType   *string         `json:"token_type"`
	ExpiresIn   json.RawMessage `json:"expires_in"`
	Error       string          `json:"error"`
}

// parse reads a token answer: the token and its lifetime (≤ 0 when expires_in is not positive),
// or a *secrets.TokenEndpoint.
func parse(resp *egress.Response, now time.Time) (string, time.Duration, error) {
	if resp.Status < 200 || resp.Status > 299 {
		ra, _ := notify.ParseRetryAfter(resp.Header.Get("Retry-After"), resp.Header.Get("Date"), now)
		reason := secrets.ReceiverReason("other")
		var a answer
		if !resp.Overflow && json.Unmarshal(resp.Body, &a) == nil && rfc6749Errors[a.Error] {
			reason = secrets.ReceiverReason(a.Error)
		}
		return "", 0, &secrets.TokenEndpoint{Code: resp.Status, RetryAfter: ra, Reason: reason}
	}
	invalid := &secrets.TokenEndpoint{Code: resp.Status, Reason: "token_response_invalid"}
	var a answer
	if resp.Overflow || resp.Truncated || json.Unmarshal(resp.Body, &a) != nil || a.AccessToken == nil || !tokenOK(*a.AccessToken) ||
		(a.TokenType != nil && !strings.EqualFold(*a.TokenType, "bearer")) {
		return "", 0, invalid
	}
	life, ok := lifetime(a.ExpiresIn)
	if !ok {
		return "", 0, invalid
	}
	return *a.AccessToken, life, nil
}

// tokenOK reports whether v is 1 to 8192 bytes of visible ASCII (0x21 to 0x7E).
func tokenOK(v string) bool {
	if v == "" || len(v) > maxTokenLen {
		return false
	}
	for i := 0; i < len(v); i++ {
		if v[i] < 0x21 || v[i] > 0x7e {
			return false
		}
	}
	return true
}

// lifetime is expires_in: absent (or null) 300 s; an integer or a decimal string; at most 24 h.
func lifetime(raw json.RawMessage) (time.Duration, bool) {
	s := strings.TrimSpace(string(raw))
	if s == "" || s == "null" {
		return defaultLifetime, true
	}
	if strings.HasPrefix(s, `"`) {
		if err := json.Unmarshal(raw, &s); err != nil {
			return 0, false
		}
	}
	// Classified before any duration arithmetic (a large negative value would overflow into a
	// positive lifetime): non-positive and negative-overflowing values are 0 (token_expired), and
	// values beyond the cap, overflowing ones included, are the cap.
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		var ne *strconv.NumError
		if !errors.As(err, &ne) || !errors.Is(ne.Err, strconv.ErrRange) {
			return 0, false
		}
		if strings.HasPrefix(s, "-") {
			return 0, true
		}
		return maxLifetime, true
	}
	switch {
	case n <= 0:
		return 0, true
	case n > int64(maxLifetime/time.Second):
		return maxLifetime, true
	}
	return time.Duration(n) * time.Second, true
}
