package gateway

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/authz"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// localPrincipal is the fixed principal of every request while sign-in is off (D12, #60), built from
// core.LocalPrincipal so the two cannot drift. It cannot sign out.
var localPrincipal = api.Principal{Id: core.LocalPrincipal.ID, Name: core.LocalPrincipal.Name, Email: "",
	Role: api.PrincipalRole(core.LocalPrincipal.Role)}

// meta implements GET /api/dash/v1/version and GET /api/dash/v1/bootstrap.
type meta struct{ deps Deps }

func (m *meta) GetVersion(context.Context, api.GetVersionRequestObject) (api.GetVersionResponseObject, error) {
	return api.GetVersion200JSONResponse{Version: m.deps.Build.Version, Commit: m.deps.Build.Commit}, nil
}

func unavailable(msg string) api.GetBootstrap503JSONResponse {
	return api.GetBootstrap503JSONResponse{Error: api.ErrorBody{Code: api.Unavailable, Message: msg}}
}

// GetBootstrap returns the principal, the organisation, its tenants (slug, check state and the
// scope epoch and sequence, never a datasource URL, database, scope or credentials reference:
// T06-024; the epoch is a hash, #304 §A.2), the server version and, when configured, the range
// scheduler's HTTP/2 caps (#554).
func (m *meta) GetBootstrap(ctx context.Context, _ api.GetBootstrapRequestObject) (api.GetBootstrapResponseObject, error) {
	if m.deps.Bootstrap == nil {
		return unavailable("configuration store unavailable"), nil
	}
	view, err := m.deps.Bootstrap(ctx)
	if errors.Is(err, core.ErrSignInOn) {
		sawOn(m.deps)
	}
	if err != nil {
		m.deps.Logger.WarnContext(ctx, "bootstrap", "error", err.Error())
		return unavailable("configuration store unavailable"), nil
	}
	if len(view.Bindings) == 0 {
		m.deps.Logger.WarnContext(ctx, "bootstrap", "error", "no tenant binding")
		return unavailable("no tenant binding"), nil
	}
	// The epoch of the request's own principal and scope (requestCtx), as the data routes send it.
	rc := rcFrom(ctx)
	tenants := make([]api.TenantInfo, 0, len(view.Bindings))
	for _, b := range view.Bindings {
		tenants = append(tenants, api.TenantInfo{Slug: b.Slug, Name: b.Slug, Datasource: api.DatasourceStatus{State: api.DatasourceStatusStateNotChecked},
			ScopeEpoch: core.ScopeEpoch(rc.Principal.ID, b, rc.Scope), ScopeSeq: b.ScopeSeq})
	}
	var limits *api.Http2Limits
	if l := m.deps.HTTP2Limits; l != (HTTP2Limits{}) {
		limits = &api.Http2Limits{InFlight: l.InFlight, LowInFlight: l.LowInFlight}
	}
	principal := localPrincipal
	var signIn *bool
	var permissions *[]string
	var token *api.CallerToken
	if c, ok := callerFrom(ctx); ok && (c.session != nil || c.token != nil) {
		p, _ := c.who()
		held := make([]string, 0, len(authz.RolePermissions[p.Role]))
		for _, x := range authz.RolePermissions[p.Role] {
			if c.token == nil || x != core.PermUserManage {
				held = append(held, string(x))
			}
		}
		permissions = &held
		principal = api.Principal{Id: p.ID, Name: p.Name, Email: p.Email, Role: api.PrincipalRole(p.Role)}
		if t := c.token; t != nil { // the same whether sign-in is on or off
			token = &api.CallerToken{Id: t.ID.String(), Name: t.Name, Kind: api.CallerTokenKind(t.Owner.Kind), ExpiresAt: t.Expires.UTC()}
		} else {
			on := true
			signIn = &on
		}
	}
	return api.GetBootstrap200JSONResponse{
		Http2Limits:   limits,
		Principal:     principal,
		SignIn:        signIn,
		Permissions:   permissions,
		Token:         token,
		Org:           api.OrgInfo{Slug: view.Org.Slug, Name: view.Org.Name},
		Tenants:       tenants,
		DefaultTenant: tenants[0].Slug,
		Server:        api.Version{Version: m.deps.Build.Version, Commit: m.deps.Build.Commit},
		CanSignOut:    signIn != nil,
	}, nil
}
