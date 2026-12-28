package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// Who a request comes from (#60, T06-022, ADR-0089). Both middlewares run before any body is read.

const (
	// sessionCookie holds a session's id, deviceCookie that of a browser somebody has signed in on.
	sessionCookie = "__Host-dash_session"
	deviceCookie  = "__Host-dash_device"
	// userHeader is the id of the user the page was loaded for.
	userHeader = "X-Pulsus-User"
)

// caller is who the session middleware found: session for a signed-in user, token for a program; none of them for nobody, on
// a public path.
type caller struct {
	local   bool
	session *auth.Session
	token   *auth.APIToken
}

// who is the caller as the principal and the author of writes; for nobody both are zero.
func (c caller) who() (core.Principal, core.Actor) {
	switch {
	case c.token != nil:
		return c.token.Principal(), c.token.Actor()
	case c.session != nil:
		return c.session.Principal(), c.session.Actor()
	case c.local:
		return core.LocalPrincipal, core.LocalActor()
	}
	return core.Principal{}, core.Actor{}
}

type callerKey struct{}

func callerFrom(ctx context.Context) (caller, bool) {
	c, ok := ctx.Value(callerKey{}).(caller)
	return c, ok
}

// crossOrigin refuses a write that a page of another site makes with the user's cookies: every method but GET,
// HEAD and OPTIONS whose Sec-Fetch-Site names another origin. Browsers send that header only to HTTPS and
// localhost; without it Origin is compared with Host. When those differ, a proxy that doesn't pass on Host is the
// likely cause, and the refusal would empty every board: so while sign-in is off the request is served. Both are
// logged. The browser itself sends CSP reports, without a page's origin. A request with a well-formed access token needs no
// check: a page of another site can't send one without asking first, which nothing here answers, and cookies beside it are
// ignored.
func crossOrigin(d Deps) func(http.Handler) http.Handler {
	check := http.NewCrossOriginProtection()
	mismatch := hostMismatch(d)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.EscapedPath() != cspReportPath && bearerFrom(r.Context()).kind != auth.BearerOurs && check.Check(r) != nil {
				serve := false
				if r.Header.Get("Sec-Fetch-Site") == "" {
					serve = d.Auth == nil || !d.Auth.On()
					mismatch(r, !serve)
				}
				if !serve {
					WriteErrorBody(w, http.StatusForbidden, api.ErrorBody{Code: api.Forbidden, Message: "the request comes from another site",
						Hint: hint("reason", "cross_origin")})
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// hostMismatch notes a request whose Origin isn't its Host, for sign-in status, and logs it at most once a minute.
func hostMismatch(d Deps) func(r *http.Request, refused bool) {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	var mu sync.Mutex
	var last time.Time
	return func(r *http.Request, refused bool) {
		at := now()
		if d.Auth != nil {
			d.Auth.SawHostMismatch(at)
		}
		mu.Lock()
		due := last.IsZero() || at.Sub(last) >= time.Minute
		if due {
			last = at
		}
		mu.Unlock()
		if !due {
			return
		}
		origin := "none" // "null", or no URL
		if u, err := url.Parse(r.Header.Get("Origin")); err == nil && u.Host != "" {
			origin = u.Host
		}
		d.Logger.WarnContext(r.Context(), "origin_host_mismatch", "origin_host", shorten(origin), "host", shorten(r.Host), "refused", refused,
			"help", "the reverse proxy must pass on the Host that the browser sent; without it, writes and board queries are refused once sign-in is on")
	}
}

// forwarding notes a request that doesn't fit server.trusted_proxies, for sign-in status and sign-in on, and logs each kind at
// most once an hour. Behind such a proxy all clients count as one address, and one of them can keep out the others.
func forwarding(d Deps) func(r *http.Request) {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	var mu sync.Mutex
	last := map[string]time.Time{}
	log := func(r *http.Request, at time.Time, what, help string) {
		mu.Lock()
		due := last[what].IsZero() || at.Sub(last[what]) >= time.Hour
		if due {
			last[what] = at
		}
		mu.Unlock()
		if due {
			d.Logger.WarnContext(r.Context(), what, "peer", shorten(r.RemoteAddr), "help", help)
		}
	}
	return func(r *http.Request) {
		missing, unlisted := d.Auth.Proxies().Forwarding(r)
		if !missing && !unlisted {
			return
		}
		at := now()
		d.Auth.SawForwarding(at, missing, unlisted)
		if missing {
			log(r, at, "forwarded_for_missing", "an address in server.trusted_proxies sent a request without X-Forwarded-For; if it is a proxy, it must add the client's address")
		} else {
			log(r, at, "forwarded_for_unlisted", "X-Forwarded-For came from an address that isn't in server.trusted_proxies; if it is your proxy, list it")
		}
	}
}

// shorten bounds what a client wrote, for the log.
func shorten(s string) string { return s[:min(len(s), 255)] }

// publicPaths are answered without a session, compared exactly with the escaped path: another spelling of one only
// loses access. The two manifest files, the root files and /assets/ hold no data (assets.public).
var publicPaths = map[string]bool{
	"/healthz": true, "/startupz": true, "/readyz": true, cspReportPath: true,
	authOptionsPath: true, authPasswordPath: true, authLogoutPath: true,
	"/asset-manifest.json": true, "/asset-manifest.sig": true,
}

// probes are asked by load balancers for themselves, for no client.
var probes = map[string]bool{"/healthz": true, "/startupz": true, "/readyz": true}

// public reports a path of the client build that isn't a document.
func (a assets) public(path string) bool {
	if strings.HasPrefix(path, "/assets/") {
		return true
	}
	name := strings.TrimPrefix(path, "/")
	if a.set == nil || name == "" || strings.HasSuffix(name, ".html") || strings.Contains(name, "/") {
		return false
	}
	_, ok := a.set.Lookup(name)
	return ok
}

// instead answers a browser that opens a page without a session: with the sign-in page, at the address asked for, so
// that a reload after signing in opens it. When the database is away it is the application, which holds no data and
// says so itself. A build without that page has the application show the form.
func (a assets) instead(w http.ResponseWriter, r *http.Request, e *reqError) bool {
	if p := r.URL.Path; p == "/api" || strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/auth/") {
		return false
	}
	doc, ok := a.document(r)
	if !ok {
		return false
	}
	if e.status == http.StatusUnauthorized {
		if f, ok := a.set.Lookup(signInDocument); ok {
			doc = f
		}
	}
	setDocumentHeaders(w.Header())
	w.Header().Set("Cache-Control", "no-store")
	writeRep(w, r, doc)
	return true
}

// session finds the caller. An access token, or what looks like one, decides alone: its owner, or a refusal. Without one, sign-in off: everyone is the local principal. On: the user of the cookie, else 401,
// or the sign-in page for a navigation; 503 when the database doesn't answer and hasn't confirmed the session in the last minute.
func session(d Deps, a assets) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if d.Auth == nil {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if bearerFrom(r.Context()).kind != auth.BearerNone {
					writeReqError(w, errTokenInvalid)
					return
				}
				next.ServeHTTP(w, r)
			})
		}
		note := forwarding(d)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			as := func(c caller) { next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, c))) }
			p := r.URL.EscapedPath()
			if !probes[p] {
				note(r)
			}
			if publicPaths[p] || a.public(p) {
				as(caller{})
				return
			}
			if b := bearerFrom(r.Context()); b.kind != auth.BearerNone {
				withToken(d, b, w, r, as)
				return
			}
			c, e := identify(r.Context(), d.Auth, cookieToken(r, sessionCookie), r.Header.Get(userHeader))
			switch {
			case e == nil:
				as(c)
			case !a.instead(w, r, e):
				writeReqError(w, e)
			}
		})
	}
}

// identify is the caller of a session's token. page is the id of the user the page was loaded for, "" when it
// doesn't say.
func identify(ctx context.Context, a *auth.Service, t auth.Token, page string) (caller, *reqError) {
	if !a.On() {
		if page != "" && page != core.LocalPrincipal.ID {
			return caller{}, errUserChanged
		}
		return caller{local: true}, nil
	}
	s, err := a.Session(ctx, t)
	switch {
	case errors.Is(err, auth.ErrNoSession):
		return caller{}, errSignedOut
	case err != nil:
		return caller{}, &reqError{status: http.StatusServiceUnavailable, body: api.ErrorBody{Code: api.Unavailable, Message: msgUnavailable}, retryAfter: "1"}
	case page != "" && !strings.EqualFold(page, s.User.String()):
		return caller{}, errUserChanged
	}
	return caller{session: s}, nil
}

var (
	errSignedOut = &reqError{status: http.StatusUnauthorized, body: api.ErrorBody{Code: api.Unauthenticated, Message: "sign in first",
		Hint: hint("reason", "signed_out")}}
	errUserChanged = &reqError{status: http.StatusUnauthorized, body: api.ErrorBody{Code: api.Unauthenticated,
		Message: "this browser is signed in as somebody else", Hint: hint("reason", "user_changed")}}
)

// sawOn passes on that the database refused the local principal.
func sawOn(d Deps) {
	if d.Auth != nil {
		d.Auth.SawOn()
	}
}

// deviceOf reads the cookie of a known browser; without one, or with a malformed one, it is a browser nobody knows.
func deviceOf(r *http.Request) auth.Device {
	c, err := r.Cookie(deviceCookie)
	if err != nil {
		return auth.Device{}
	}
	return auth.ParseDevice(c.Value)
}

// cookieToken reads a cookie; a missing or malformed one is a token nobody has.
func cookieToken(r *http.Request, name string) auth.Token {
	c, err := r.Cookie(name)
	if err != nil {
		return auth.Token{}
	}
	return auth.ParseToken(c.Value)
}
