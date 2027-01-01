package gateway

import (
	"context"
	"net/http"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
)

// An answer that goes on for long asks again whether its caller may have it: the live feed of alerts (alertfeed.go) and the export of the audit log (auditexport.go).

// askAgain is a func that asks once more who sent r, with the session or the token that it brought. page is the id of the user that the page or the program believes to be, or "".
func askAgain(d Deps, r *http.Request) func(ctx context.Context, page string) (caller, *reqError) {
	if c, _ := callerFrom(r.Context()); c.token != nil {
		secret, from := bearerFrom(r.Context()).secret, d.Auth.Proxies().Client(r)
		return func(ctx context.Context, page string) (caller, *reqError) {
			c, _, e := identifyToken(ctx, d.Auth, secret, from, page)
			return c, e
		}
	}
	cookie := cookieToken(r, sessionCookie)
	return func(ctx context.Context, page string) (caller, *reqError) { return identify(ctx, d.Auth, cookie, page) }
}

// stillMay is a func that says whether who sent r is still who they were, in this organisation, and may still call route: nil, the refusal that the request would get now (401 or 403), or a 503 or 429
// when nobody can say. Without sign-in, when nobody was asked for, it is nil.
func stillMay(d Deps, r *http.Request, route string) func(ctx context.Context) *reqError {
	opened, asked := callerFrom(r.Context())
	if !asked {
		return func(context.Context) *reqError { return nil }
	}
	again := askAgain(d, r)
	a := operationAccess[route]
	return func(ctx context.Context) *reqError {
		now, e := again(ctx, "")
		if e != nil {
			return e
		}
		if now.local != opened.local {
			return errSignedOut
		}
		rc := *rcFrom(ctx)
		rc.Principal, rc.Actor = now.who()
		switch p, err := a.missing(ctx, authz.Or(d.Authz), &rc); {
		case err != nil:
			return errTokenAway
		case p != "":
			return errRole(p, a.role())
		}
		return nil
	}
}
