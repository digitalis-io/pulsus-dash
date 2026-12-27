package core

import (
	"errors"

	"github.com/google/uuid"
)

// Priority is the scheduling class of a request (T06 §4.10, T16-010): every class has its own
// per-binding lane and retry budget in the PulsusDB client.
type Priority uint8

// The priority classes: Interactive (boards, Explore, metric types) and Alerting (rule ticks and
// the alert source's metric types). Any other value is served as Interactive.
const (
	PriorityInteractive Priority = 1
	PriorityAlerting    Priority = 2
	// PriorityBacktest is a backtest's reads (#578): served in the interactive lane and budget,
	// never the alerting one (T16-010).
	PriorityBacktest Priority = 3
	// PriorityAlertingProbe is the alerting leader's PulsusDB probe (#593, ADR-0073 §8): served in
	// the reserved probe slot of the binding's alerting lane (capacity 1, runtimeinfo only), on the
	// alerting transport and retry budget; it never takes a rule query's slot (T16-010).
	PriorityAlertingProbe Priority = 4
)

// ErrScopeDenied is returned, before any statement, for an unset or uncompilable data scope
// (T12-018, fail closed; 403 scope_denied).
var ErrScopeDenied = errors.New("data scope denied")

// ScopeClause is one clause of a data scope (T24 §5.9); the clauses of a scope are OR-ed.
// Bindings nil allows any binding, and a non-nil empty Bindings allows none; Attrs maps an
// attribute key to its allowed values.
type ScopeClause struct {
	Bindings []uuid.UUID
	Attrs    map[string][]string
}

// DataScope is the principal's data scope (T06-002). The zero value is "unset" and is refused by
// every data call (fail closed); FullTenantScope is the only value the gateway sets until T10
// (M-UI6). ScopedTenant builds a scope of clauses (tests, T10).
type DataScope struct {
	full, set bool
	clauses   []ScopeClause
}

// FullTenantScope is the scope that sees the whole tenant.
func FullTenantScope() DataScope { return DataScope{full: true, set: true} }

// ScopedTenant is the scope of the given clauses, OR-ed; it is never the full tenant.
func ScopedTenant(clauses ...ScopeClause) DataScope {
	return DataScope{set: true, clauses: clauses}
}

// IsFullTenant reports whether the scope is the full tenant.
func (s DataScope) IsFullTenant() bool { return s.full }

// Fingerprint is the scope as a cache key part (#684 §3.3): "full" for the full tenant, "none"
// for an unset scope or one of no clauses (it grants nothing), else the canonical clauses. Two
// scopes with one fingerprint grant the same data.
func (s DataScope) Fingerprint() string {
	switch {
	case !s.set, !s.full && len(s.clauses) == 0:
		return "none"
	case s.full:
		return "full"
	}
	return s.Canonical()
}

// AnnotationScope returns the scope for the annotations paths: full, or the clauses. An unset
// scope is ErrScopeDenied.
func (s DataScope) AnnotationScope() (full bool, clauses []ScopeClause, err error) {
	if !s.set {
		return false, nil, ErrScopeDenied
	}
	return s.full, s.clauses, nil
}

// Principal is the caller: a signed-in user (ID is the user's id), LocalPrincipal while sign-in is off, or
// SystemPrincipal for the server's own work. The zero value is nobody, who holds no permission.
type Principal struct{ ID, Name, Email, Role string }

// LocalPrincipal is the fixed principal of every request while sign-in is off (D12, #60).
var LocalPrincipal = Principal{ID: "local", Name: "Local user", Role: "admin"}

// SystemPrincipal is the server in the requests it makes for itself: the evaluation of alert rules and the probe of
// PulsusDB. They depend on nobody's role (#60).
var SystemPrincipal = Principal{ID: "system", Name: "System"}

// TenantCtx is the organisation and the tenant binding resolved for the request (T06 §4.7).
type TenantCtx struct {
	Org     OrgID
	Binding TenantBinding
}

// RequestCtx is carried, by pointer, by every service and data call (T06-002): the organisation
// and the actor of writes (#61), and for PulsusDB calls the resolved tenant binding, the principal,
// a non-optional data scope and the priority (#62).
type RequestCtx struct {
	Org       OrgID
	Actor     Actor
	Tenant    TenantCtx
	Principal Principal
	Scope     DataScope
	Priority  Priority
	RequestID string // the gateway's X-Request-Id
}
