package gateway

import (
	"context"
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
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

// caller is who the session middleware found: session for a signed-in user; neither for nobody, on a public path.
type caller struct {
	local   bool
	session *auth.Session
}

type callerKey struct{}

func callerFrom(ctx context.Context) (caller, bool) {
	c, ok := ctx.Value(callerKey{}).(caller)
	return c, ok
}

// crossOrigin refuses a write that a page of another site makes with the user's cookies: every method but GET,
// HEAD and OPTIONS whose Sec-Fetch-Site, or else Origin against Host, names another origin. The browser itself
// sends CSP reports, without a page's origin.
func crossOrigin(next http.Handler) http.Handler { return next }

// publicPaths are answered without a session, compared exactly with the escaped path: another spelling of one only
// loses access. The two manifest files, the root files and /assets/ hold no data (assets.public).
var publicPaths = map[string]bool{
	"/healthz": true, "/startupz": true, "/readyz": true, cspReportPath: true,
	authOptionsPath: true, authPasswordPath: true, authLogoutPath: true,
	"/asset-manifest.json": true, "/asset-manifest.sig": true,
}

// public reports a path of the client build that isn't a document.
func (a assets) public(path string) bool { return *new(bool) }

// session finds the caller. Sign-in off: everyone is the local principal. On: the user of the cookie, else 401;
// 503 when the database doesn't answer and hasn't confirmed the session in the last minute.
func session(d Deps, a assets) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler { return next }
}

// identify is the caller of a session's token. page is the id of the user the page was loaded for, "" when it
// doesn't say.
func identify(ctx context.Context, a *auth.Service, t auth.Token, page string) (caller, *reqError) {
	return *new(caller), *new(*reqError)
}

var (
	errSignedOut = &reqError{status: http.StatusUnauthorized, body: api.ErrorBody{Code: api.Unauthenticated, Message: "sign in first",
		Hint: hint("reason", "signed_out")}}
	errUserChanged = &reqError{status: http.StatusUnauthorized, body: api.ErrorBody{Code: api.Unauthenticated,
		Message: "this browser is signed in as somebody else", Hint: hint("reason", "user_changed")}}
	errAdminOnly = &reqError{status: http.StatusForbidden, body: api.ErrorBody{Code: api.Forbidden,
		Message: "only administrators can use this server yet", Hint: hint("reason", "admin_only")}}
)

// cookieToken reads a cookie; a missing or malformed one is a token nobody has.
func cookieToken(r *http.Request, name string) auth.Token { return *new(auth.Token) }
