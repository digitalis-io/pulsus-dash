package gateway

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/auth"
	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// Who may call a route (#60, T06-023, ADR-0089). Every route is registered through a guard, which wraps the handler
// itself with the check of the route's declared access: so the decision is about the route that really runs, however
// its path was spelled. A route without a declaration panics in New, and the server doesn't start.

// access is who may call a route: everyone, everyone who is signed in, or who holds the permissions. The zero value
// lets nobody in.
type access struct {
	public, session bool
	all, either     []core.Permission
	token           tokenAccess
}

// handAccess is the access of the routes that are no operations of api/openapi.yaml; "*" is every method.
var handAccess = map[string]access{
	"* /assets/*": {public: true},                                               // the client build, no data
	"* /a/*":      {all: []core.Permission{core.PermRuleRead}, token: tokenAny}, // a malformed push link: 404
}

// missing is the permission that rc lacks for a, "" when it may pass.
func (a access) missing(ctx context.Context, az core.Authorizer, rc *core.RequestCtx) (core.Permission, error) {
	names := make([]string, 0, len(a.either))
	for _, p := range a.either {
		if ok, err := az.Holds(ctx, rc, p); ok || err != nil {
			return "", err
		}
		names = append(names, string(p))
	}
	for _, p := range a.all {
		if ok, err := az.Holds(ctx, rc, p); err != nil || !ok {
			return p, err
		}
	}
	if len(a.all) == 0 && len(a.either) == 0 && !a.session {
		return "undeclared", nil
	}
	return core.Permission(strings.Join(names, "|")), nil
}

// role is the least role that may pass, for the refusal.
func (a access) role() string {
	if len(a.either) == 0 {
		return authz.LeastRole(a.all...)
	}
	for _, r := range core.Roles {
		for _, p := range a.either {
			if authz.RoleHolds(r, p) {
				return r
			}
		}
	}
	return ""
}

// versionHeader names the build's commit in every answer to a caller who is known (#423). The client is built from the
// same commit, so a page that has been open since before an update sees that it is older. Nobody hears it before
// sign-in, and it says no more than GET /version.
const versionHeader = "X-Pulsus-Version"

// guard registers routes on r and wraps each in authorise. It implements every method of chi.Router itself, so that
// a new way to register a route doesn't compile until it is guarded here.
type guard struct {
	r       chi.Router
	d       Deps
	refused *prometheus.CounterVec
	prefix  string                            // of a Route
	inner   []func(http.Handler) http.Handler // run after the check
}

var _ chi.Router = (*guard)(nil)

func newGuard(r chi.Router, d Deps, inner ...func(http.Handler) http.Handler) *guard {
	g := &guard{r: r, d: d, inner: inner, refused: prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "dash_permission_denied_total", Help: "Requests refused because the user's role lacks the permission."}, []string{"permission"})}
	if d.Registerer != nil {
		d.Registerer.MustRegister(g.refused)
	}
	return g
}

// on is g over another router of the same tree.
func (g *guard) on(r chi.Router, prefix string, inner ...func(http.Handler) http.Handler) *guard {
	out := *g
	out.r, out.prefix, out.inner = r, prefix, append(g.inner[:len(g.inner):len(g.inner)], inner...)
	return &out
}

// wrap is h behind the check of its route's access. It panics when the route declares none.
func (g *guard) wrap(method, pattern string, h http.Handler) http.Handler {
	route := method + " " + g.prefix + pattern
	a, ok := operationAccess[route]
	if !ok {
		a, ok = handAccess[route]
	}
	if !ok {
		panic("gateway: the route " + route + " declares no access: add x-permission or x-access in api/openapi.yaml, then make api-gen")
	}
	for i := len(g.inner) - 1; i >= 0; i-- {
		h = g.inner[i](h)
	}
	return g.authorise(route, a, h)
}

// authorise answers a caller who may not call the route before anything of the request is read. The refusal is the
// same whatever the request names, so it tells nothing about what exists. It goes to the log and a counter. The audit
// log gets a sum of them now and then (Deps.Refused): a caller without permission must not hold its lock.
func (g *guard) authorise(route string, a access, h http.Handler) http.Handler {
	if a.public {
		return h
	}
	az := authz.Or(g.d.Authz)
	commit := g.d.Build.Commit
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		rc := rcFrom(ctx)
		if rc.Principal.ID == "" {
			writeReqError(w, errSignedOut)
			return
		}
		if commit != "" && commit != core.NoCommit {
			w.Header().Set(versionHeader, commit)
		}
		if a.closed(rc.Actor) {
			g.log(r, route, "x-token")
			writeReqError(w, errTokenClosed)
			return
		}
		p, err := a.missing(ctx, az, rc)
		switch {
		case err != nil:
			g.d.Logger.ErrorContext(ctx, "permission_check", "route", route, "error", err.Error(), "request_id", rc.RequestID)
			WriteError(w, http.StatusServiceUnavailable, api.Unavailable, msgUnavailable)
		case p != "":
			g.deny(w, r, route, p, a.role())
		default:
			h.ServeHTTP(w, r)
		}
	})
}

// deny refuses rc's caller, who lacks p, and says so in the log and the counter. role is the least one that has it.
func (g *guard) deny(w http.ResponseWriter, r *http.Request, route string, p core.Permission, role string) {
	g.log(r, route, string(p))
	writeReqError(w, errRole(p, role))
}

// denied is the refusal of a caller by a service that asks for a permission itself, in the form of the route's own check.
type denied struct {
	errResponse
	lacks core.Permission
}

func deniedFor(p core.Permission) denied {
	return denied{errResponse{status: http.StatusForbidden, body: api.ErrorEnvelope{Error: errRole(p, authz.LeastRole(p)).body}}, p}
}

// noteDenied says in the log and the counter which generated operations answered denied.
func (g *guard) noteDenied(next api.StrictHandlerFunc, _ string) api.StrictHandlerFunc {
	return func(ctx context.Context, w http.ResponseWriter, r *http.Request, req any) (any, error) {
		resp, err := next(ctx, w, r, req)
		if d, ok := resp.(denied); ok {
			g.log(r, r.Method+" "+chi.RouteContext(ctx).RoutePattern(), string(d.lacks))
		}
		return resp, err
	}
}

// log says in the log and the counter who was refused, and what they lack; "x-token" is a route closed to tokens.
func (g *guard) log(r *http.Request, route, lacks string) {
	rc := rcFrom(r.Context())
	g.refused.WithLabelValues(lacks).Inc()
	if g.d.Refused != nil {
		why := lacks
		if why == "x-token" {
			why = "token.not_allowed" // as the answer has it
		}
		g.d.Refused(core.Refusal{Action: "access.refused", Reason: why, Actor: rc.Actor, Address: rc.Actor.Address})
	}
	kv := []any{"user_id", rc.Principal.ID, "role", rc.Principal.Role, "permission", lacks, "route", route, "address", clientAddress(g.d, r), "request_id", rc.RequestID}
	if rc.Actor.Token != uuid.Nil {
		kv = append(kv, "token_id", rc.Actor.Token.String())
	}
	g.d.Logger.WarnContext(r.Context(), "permission_denied", kv...)
}

// clientAddress is the address sign_in_refused has too, for the log; without sign-in the peer's.
func clientAddress(d Deps, r *http.Request) string {
	var p auth.Proxies
	if d.Auth != nil {
		p = d.Auth.Proxies()
	}
	return p.Client(r).String()
}

// errRole refuses a caller whose role lacks p, and names the least role that has it.
func errRole(p core.Permission, role string) *reqError {
	return &reqError{status: http.StatusForbidden, body: api.ErrorBody{Code: api.Forbidden, Message: "this needs the role " + authz.RoleName(role),
		Hint: hint("reason", string(p), "request_access", map[string]any{"role": role})}}
}

// Use adds middlewares that run after the check of the routes registered from now on.
func (g *guard) Use(m ...func(http.Handler) http.Handler) {
	g.inner = append(g.inner[:len(g.inner):len(g.inner)], m...)
}

// With is g with middlewares, which run after the check.
func (g *guard) With(m ...func(http.Handler) http.Handler) chi.Router {
	return g.on(g.r, g.prefix, m...)
}

// Group calls fn with a guard of its own.
func (g *guard) Group(fn func(chi.Router)) chi.Router {
	out := g.on(g.r, g.prefix)
	if fn != nil {
		fn(out)
	}
	return out
}

// Route calls fn with a guard for the routes below pattern.
func (g *guard) Route(pattern string, fn func(chi.Router)) chi.Router {
	if fn == nil {
		panic("gateway: a Route without a function")
	}
	var out *guard
	g.r.Route(pattern, func(r chi.Router) {
		out = g.on(r, g.prefix+pattern)
		fn(out)
	})
	return out
}

// Mount panics: what a mounted handler serves declares no access.
func (g *guard) Mount(pattern string, _ http.Handler) {
	panic("gateway: the routes mounted at " + g.prefix + pattern + " declare no access")
}

// Handle needs an entry for all methods.
func (g *guard) Handle(pattern string, h http.Handler) { g.r.Handle(pattern, g.wrap("*", pattern, h)) }

// HandleFunc is Handle.
func (g *guard) HandleFunc(pattern string, h http.HandlerFunc) { g.Handle(pattern, h) }

// Method registers one route.
func (g *guard) Method(method, pattern string, h http.Handler) {
	g.r.Method(method, pattern, g.wrap(strings.ToUpper(method), pattern, h))
}

// MethodFunc is Method.
func (g *guard) MethodFunc(method, pattern string, h http.HandlerFunc) { g.Method(method, pattern, h) }

// Connect and the methods below are Method.
func (g *guard) Connect(p string, h http.HandlerFunc) { g.Method(http.MethodConnect, p, h) }
func (g *guard) Delete(p string, h http.HandlerFunc)  { g.Method(http.MethodDelete, p, h) }
func (g *guard) Get(p string, h http.HandlerFunc)     { g.Method(http.MethodGet, p, h) }
func (g *guard) Head(p string, h http.HandlerFunc)    { g.Method(http.MethodHead, p, h) }
func (g *guard) Options(p string, h http.HandlerFunc) { g.Method(http.MethodOptions, p, h) }
func (g *guard) Patch(p string, h http.HandlerFunc)   { g.Method(http.MethodPatch, p, h) }
func (g *guard) Post(p string, h http.HandlerFunc)    { g.Method(http.MethodPost, p, h) }
func (g *guard) Put(p string, h http.HandlerFunc)     { g.Method(http.MethodPut, p, h) }
func (g *guard) Query(p string, h http.HandlerFunc)   { g.Method("QUERY", p, h) }
func (g *guard) Trace(p string, h http.HandlerFunc)   { g.Method(http.MethodTrace, p, h) }

// NotFound and MethodNotAllowed panic: a handler here has no access to check. New sets them on the router itself.
func (g *guard) NotFound(http.HandlerFunc)         { panic("gateway: NotFound on a guard") }
func (g *guard) MethodNotAllowed(http.HandlerFunc) { panic("gateway: MethodNotAllowed on a guard") }

func (g *guard) ServeHTTP(w http.ResponseWriter, r *http.Request) { g.r.ServeHTTP(w, r) }
func (g *guard) Routes() []chi.Route                              { return g.r.Routes() }
func (g *guard) Middlewares() chi.Middlewares                     { return g.r.Middlewares() }
func (g *guard) Match(rctx *chi.Context, method, path string) bool {
	return g.r.Match(rctx, method, path)
}
func (g *guard) Find(rctx *chi.Context, method, path string) string {
	return g.r.Find(rctx, method, path)
}
