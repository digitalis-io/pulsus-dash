package core

import (
	"context"
	"time"
)

// The alert rule store (#524 Part A, T16 §4.17, §5.3): rules are versioned documents like boards,
// each with optional links to board panels. Part A stores links as rows whose state is
// LinkUnverified; computing the other states is #579.

// LinkState is the state of one link of a rule to a board panel (T16 Table 4.17a).
type LinkState string

// The link states. Part A writes only LinkUnverified: a link saved, not yet checked against its
// board.
const (
	LinkUnverified LinkState = "unverified"
	LinkInSync     LinkState = "inSync"
	LinkDrifted    LinkState = "drifted"
	LinkUnlinked   LinkState = "unlinked"
)

// LinkFilter is the link filter of the rule list (ALR-102): any rule, rules with at least one
// stored link, or rules with none. The drifted and unlinked filters are #579.
type LinkFilter string

// The link filters of Part A.
const (
	LinkAny        LinkFilter = ""
	LinkLinked     LinkFilter = "linked"
	LinkStandalone LinkFilter = "standalone"
)

// RuleSummary is a rule's head as the list shows it: Severity is the head spec's, Links the number
// of its stored link rows.
type RuleSummary struct {
	UID, Title, Kind, Severity string
	Version                    int64
	UpdatedAt                  time.Time
	UpdatedBy                  Actor
	Links                      int64
}

// RuleLinkStatus is one stored link of a rule (RuleLinkStatus, T16 §5.3): Drift and Reason are
// set by #579 only; BoardTitle is set when a live board of the organisation has the uid.
type RuleLinkStatus struct {
	Board, Panel  string
	State         LinkState
	Drift, Reason string
	BoardTitle    *string
}

// AlertRule is a rule's head with its spec: canonical JSON of AlertRuleSpec at SchemaVersion, and
// its link rows.
type AlertRule struct {
	RuleSummary
	ETag          int64
	SchemaVersion int64
	Spec          []byte
	LinkStatus    []RuleLinkStatus
}

// RuleFacets are the counts of the list's link values over the rules matching q and board,
// ignoring link (ALR-102).
type RuleFacets struct{ Linked, Standalone int64 }

// RuleCursor continues a rule list after the rule with this head time and uid (order: head time
// descending, uid ascending).
type RuleCursor struct {
	At  time.Time
	UID string
}

// RuleFilter is the search of GET /alerting/rules: Q a substring of the title, a query text, a
// label key or a label value (ASCII case-insensitive); Board a linked board uid; "" is absent.
type RuleFilter struct {
	Q, Board string
	Link     LinkFilter
	Limit    int
	After    *RuleCursor
}

// RuleVersionInfo is one immutable version of a rule (ALR-046).
type RuleVersionInfo struct {
	Version   int64
	CreatedAt time.Time
	Author    Actor
	Source    string
}

// RuleVersion is a version with its spec (canonical JSON at SchemaVersion).
type RuleVersion struct {
	RuleVersionInfo
	SchemaVersion int64
	Spec          []byte
}

// RuleSaveResult is the outcome of a rule save. Changed is false when the spec equals the head
// (no version, no audit event, no notification, ETag unchanged).
type RuleSaveResult struct {
	Rule    AlertRule
	Changed bool
}

// RuleConflictError is returned when If-Match does not equal the rule's ETag (T11-005). Current is
// the head the caller must merge with.
type RuleConflictError struct{ Current AlertRule }

func (e *RuleConflictError) Error() string { return "alert rule changed since it was read" }

// AlertRules is the alert rule store (internal/alerting/rules). Every write runs in one
// organisation-bound transaction, appends one audit event and notifies dash_alerting_rules at
// commit (ADR-0073). A rule whose queries the caller's data scope does not cover is refused with
// ErrScopeDenied before any write (T16-036).
type AlertRules interface {
	ListRules(ctx context.Context, rc *RequestCtx, f RuleFilter) ([]RuleSummary, *RuleCursor, RuleFacets, error)
	GetRule(ctx context.Context, rc *RequestCtx, uid string) (AlertRule, error)
	CreateRule(ctx context.Context, rc *RequestCtx, spec []byte) (AlertRule, error)
	SaveRule(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64, spec []byte) (RuleSaveResult, error)
	DeleteRule(ctx context.Context, rc *RequestCtx, uid string, ifMatch int64) error
	// ListVersions returns at most limit versions older than before (0: from the head), newest
	// first.
	ListVersions(ctx context.Context, rc *RequestCtx, uid string, before int64, limit int) ([]RuleVersionInfo, error)
	GetVersion(ctx context.Context, rc *RequestCtx, uid string, n int64) (RuleVersion, error)
}
