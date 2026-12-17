// Package oauth2cc is the webhook's OAuth2 client-credentials token source (#602, ALR-055,
// ADR-0085): a token request is a credential request sent through the egress client, and tokens
// are kept in a per-process cache with their absolute expiry, never stored or logged.
package oauth2cc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
)

// Config is a token request's settings: the token endpoint, the client id, the audience, how the
// client authenticates (basic or body), the scopes and the extra trusted CAs (PEM).
type Config struct {
	TokenURL, ClientID, Audience, ClientAuth string
	Scopes                                   []string
	RootCAsPEM                               []byte
}

type cacheKey struct {
	org core.OrgID
	h   [32]byte
}

// Token is an access token with its absolute expiry. It prints "[redacted]" in every form.
type Token struct {
	v         string
	key       cacheKey
	gen       uint64
	expiresAt time.Time
	cached    bool
}

const redacted = "[redacted]"

// Authorization is the request header's value: "Bearer " and the token.
func (t Token) Authorization() string { return "Bearer " + t.v }

// ExpiresAt is the token's absolute expiry on the cache's clock.
func (t Token) ExpiresAt() time.Time { return t.expiresAt }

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

// CacheOptions are the cache's capacity (default 1024 tokens), clock (default time.Now), metrics
// registerer (nil: unregistered) and the version the token requests' User-Agent names.
type CacheOptions struct {
	Cap     int
	Now     func() time.Time
	Reg     prometheus.Registerer
	Version string
}

// Cache keeps access tokens per organisation and token identity. It is safe for concurrent use.
type Cache struct{}

// NewCache returns an empty cache.
func NewCache(o CacheOptions) (*Cache, error) { return &Cache{}, nil }

// Get returns a usable cached token unless fresh; otherwise this caller requests one.
func (c *Cache) Get(ctx context.Context, eg *egress.Client, org core.OrgID, cfg Config, secret []byte, fresh bool) (Token, error) {
	return Token{}, errors.New("oauth2cc: not built")
}

// Invalidate drops t's entry while it is still the entry t came from.
func (c *Cache) Invalidate(t Token) {}

// Len is the number of tokens kept.
func (c *Cache) Len() int { return 0 }

// Now is the cache's clock.
func (c *Cache) Now() time.Time { return time.Now() }
