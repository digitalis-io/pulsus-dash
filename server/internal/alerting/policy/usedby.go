package policy

// The blast radius of a contact point (#635 §3.4, ALR-063): the routes that place alerts under it
// and the rules that use it.

// UsedBy is a contact point's routes and rules (§3.4). Rules are listed by uid, at most
// MaxUsedRules; Groups is nil unless Scope is "all".
type UsedBy struct {
	ContactPoint  string      `json:"contactPoint"`
	Routes        []UsedRoute `json:"routes"`
	Rules         []UsedRule  `json:"rules"`
	Scope         string      `json:"scope"`
	RulesTotal    int         `json:"rulesTotal"`
	PossibleRules int         `json:"possibleRules"`
	Groups        *int        `json:"groups,omitempty"`
	// Complete is false when Scope is "readable", PossibleRules > 0 or RulesTotal > MaxUsedRules.
	Complete bool `json:"complete"`
	// Deletable: no policy version or group names it.
	Deletable bool   `json:"deletable"`
	Digest    string `json:"digest"`
}

// UsedRoute is a node whose placement reference is the contact point.
type UsedRoute struct {
	RouteID    string   `json:"routeId"`
	Name       string   `json:"name"`
	Path       []string `json:"path"`
	Versions   []string `json:"versions"`
	Explicit   bool     `json:"explicit"`
	ViaDefault bool     `json:"viaDefault"`
}

// UsedRule is a rule that uses the contact point: Basis observed, predicted or possible.
type UsedRule struct {
	UID      string   `json:"uid"`
	Title    string   `json:"title"`
	Basis    string   `json:"basis"`
	RouteIDs []string `json:"routeIds"`
}

// The bases of a used rule.
const (
	BasisObserved  = "observed"
	BasisPredicted = "predicted"
	BasisPossible  = "possible"
)

// MaxUsedRules is the most rules a used-by answer lists.
const MaxUsedRules = 2000

// The reasons a contact point delete is refused (§3.3).
const (
	ReasonOrgWide = "org_wide_required"
	ReasonConfirm = "confirm_required"
	ReasonChanged = "used_by_changed"
)

// UsedByRefusal is a refused contact point delete: Reason, and the used-by answer it was judged by.
type UsedByRefusal struct {
	Reason string
	UsedBy UsedBy
}

func (e *UsedByRefusal) Error() string { return "policy: the contact point delete was refused: " + e.Reason }
