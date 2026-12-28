package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// Access tokens on the wire (#60, T06-022, docs/server/authentication.md). A token is always checked, whether sign-in is on
// or off: a request that comes with one, in whatever form, is never taken for the local administrator's.

// bearer is what the request's Authorization says: a token, or that there is none (BearerNone), or a mistake (BearerMalformed).
type bearer struct {
	secret auth.Secret
	kind   auth.BearerKind
	why    string // of a mistake, for the log
}

type bearerKey struct{}

func bearerFrom(ctx context.Context) bearer {
	b, _ := ctx.Value(bearerKey{}).(bearer)
	return b
}

// readBearer reads Authorization once, for the check of the origin and for the session behind it. A public path reads none.
func readBearer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if publicPaths[r.URL.EscapedPath()] {
			next.ServeHTTP(w, r)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), bearerKey{}, bearerOf(r))))
	})
}

func bearerOf(r *http.Request) bearer {
	secret, kind := auth.ParseBearer(r.Header.Values("Authorization"))
	switch {
	case kind == auth.BearerOurs:
		return bearer{secret: secret, kind: kind}
	case kind == auth.BearerTooLong:
		return bearer{kind: kind, why: "authorization.too_long"}
	case kind == auth.BearerMalformed:
		return bearer{kind: kind, why: "token.malformed"}
	case ofBrowser(r): // what a proxy adds to a page's requests, or text that somebody typed there
		return bearer{}
	case kind == auth.BearerOpaque:
		return bearer{kind: auth.BearerMalformed, why: "bearer.unknown"}
	case misplaced(r):
		return bearer{kind: auth.BearerMalformed, why: "token.misplaced"}
	}
	return bearer{}
}

// ofBrowser reports a request that a page of ours makes: browsers send Sec-Fetch-Site over https and to localhost; with the opening of a
// WebSocket not all do, but always Origin.
func ofBrowser(r *http.Request) bool {
	if r.Header.Get("Sec-Fetch-Site") != "" || r.URL.EscapedPath() == feedRoute && r.Header.Get("Origin") != "" {
		return true
	}
	c, err := r.Cookie(sessionCookie)
	return err == nil && c.Value != ""
}

// misplaced reports a real token in the query or in another header, where it isn't read.
func misplaced(r *http.Request) bool {
	if auth.Misplaced(r.URL.RawQuery) {
		return true
	}
	for name, vs := range r.Header {
		for _, v := range vs {
			if name != "Authorization" && auth.Misplaced(v) {
				return true
			}
		}
	}
	return false
}

// The refusals of a token. All are JSON, also for what looks like a browser.
var (
	errTokenInvalid      = tokenRefusal(http.StatusUnauthorized, api.Unauthenticated, "the access token is unknown, or not sent as \"Authorization: Bearer …\"", "token.invalid", 0)
	errAuthorizationLong = tokenRefusal(http.StatusRequestHeaderFieldsTooLarge, api.Invalid, "the header Authorization is too long", "authorization.too_long", 0)
	errTokenExpired      = tokenRefusal(http.StatusUnauthorized, api.Unauthenticated, "the access token has expired", "token.expired", 0)
	errTokenRevoked      = tokenRefusal(http.StatusUnauthorized, api.Unauthenticated, "the access token was revoked", "token.revoked", 0)
	errTokenClosed       = tokenRefusal(http.StatusForbidden, api.Forbidden, "this can't be done with an access token", "token.not_allowed", 0)
	errTokenBusy         = tokenRefusal(http.StatusTooManyRequests, api.Unavailable, "too many requests with this access token at once", "token.busy", time.Second)
	errTokenFeeds        = tokenRefusal(http.StatusTooManyRequests, api.Unavailable, "too many live feeds are open with this access token", "token.feeds", 10*time.Second)
	errTokenAway         = &reqError{status: http.StatusServiceUnavailable, body: api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable}, retryAfter: "1"}
)

func tokenRefusal(status int, code api.ErrorCode, message, reason string, wait time.Duration) *reqError {
	e := &reqError{status: status, body: api.ErrorBody{Code: code, Message: message, Hint: hint("reason", reason)}}
	if wait > 0 {
		e.retryAfter = strconv.FormatInt(int64((wait+time.Second-1)/time.Second), 10)
	}
	return e
}

// identifyToken is the caller of a token. page is the id that the program believes to be: the token's owner's, or the request
// isn't meant for them.
func identifyToken(ctx context.Context, a *auth.Service, s auth.Secret, from netip.Addr, page string) (caller, string, *reqError) {
	t, err := a.Token(ctx, s, from)
	return tokenAnswer(t, err, page)
}

func tokenAnswer(t *auth.APIToken, err error, page string) (caller, string, *reqError) {
	var throttled *auth.ThrottledError
	switch {
	case err == nil && page != "" && !strings.EqualFold(page, t.Owner.ID.String()):
		return caller{token: t}, "user_changed", errUserChanged
	case err == nil:
		return caller{token: t}, "ok", nil
	case errors.Is(err, auth.ErrTokenInvalid):
		return caller{}, "token.invalid", errTokenInvalid
	case errors.Is(err, auth.ErrTokenExpired):
		return caller{token: t}, "token.expired", errTokenExpired
	case errors.Is(err, auth.ErrTokenRevoked):
		return caller{token: t}, "token.revoked", errTokenRevoked
	case errors.As(err, &throttled):
		return caller{}, "token.throttled", tokenRefusal(http.StatusTooManyRequests, api.Unavailable, "too many unknown access tokens from this address", "token.throttled", throttled.RetryAfter)
	}
	return caller{}, "unavailable", errTokenAway // no answer, or no turn to ask: never 401
}

// withToken serves a request that came with a token, or refuses it. Cookies beside it aren't looked at.
func withToken(d Deps, b bearer, w http.ResponseWriter, r *http.Request, as func(caller)) {
	ctx := r.Context()
	from := d.Auth.Proxies().Client(r)
	id, _ := ctx.Value(requestIDKey{}).(string)
	refuse := func(e *reqError) {
		if e.status == http.StatusUnauthorized {
			w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		}
		writeReqError(w, e)
	}
	if b.kind != auth.BearerOurs {
		d.Auth.TokenResult(ctx, b.why, uuid.Nil, from, id)
		if b.kind == auth.BearerTooLong {
			refuse(errAuthorizationLong)
		} else {
			refuse(errTokenInvalid)
		}
		return
	}
	c, result, e := identifyToken(ctx, d.Auth, b.secret, from, r.Header.Get(userHeader))
	token := uuid.Nil
	if c.token != nil {
		token = c.token.ID
		noteToken(ctx, token)
	}
	if e == nil && r.URL.EscapedPath() != feedRoute { // it has places of its own (feedRoutes)
		leave, ok := d.Auth.EnterToken(token)
		if !ok {
			result, e = "token.busy", errTokenBusy
		} else {
			defer leave()
		}
	}
	d.Auth.TokenResult(ctx, result, token, from, id)
	if e != nil {
		refuse(e)
		return
	}
	as(c)
}

// tokenAccess says whether an access token may call a route (x-token). The zero value lets none in.
type tokenAccess int

const (
	tokenNone tokenAccess = iota
	tokenUser             // a person's
	tokenAny
)

// closed reports a caller with a token on a route that is closed to it.
func (a access) closed(by core.Actor) bool {
	return by.Token != uuid.Nil && a.token != tokenAny && (a.token != tokenUser || by.Kind != core.ActorUser)
}

// noted is what the access log takes from the handlers behind it.
type noted struct{ token string }

type notedKey struct{}

func noteToken(ctx context.Context, id uuid.UUID) {
	if n, ok := ctx.Value(notedKey{}).(*noted); ok {
		n.token = id.String()
	}
}
