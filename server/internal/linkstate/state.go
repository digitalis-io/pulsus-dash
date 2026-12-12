// Package linkstate computes the state of the links between alert rules and board panels
// (#579, T16 Table 4.17a).
package linkstate

import (
	"context"
	"errors"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// Board is a board head as the link states read it.
type Board struct {
	Status  store.BoardStatus
	Version int64
	TooNew  bool
	panels  map[string]spec.Panel
}

// View is the board of a link.
func View(lb store.LinkBoard) (Board, error) { return Board{Status: lb.Status, Version: lb.Version}, nil }

// Result is a link's state.
type Result struct {
	State         core.LinkState
	Drift, Reason string
	PanelHash     []byte
}

// Evaluate is a link's state on b.
func Evaluate(b Board, panel string, refs []string, sourceHash, ruleHash []byte) Result {
	return Result{State: core.LinkUnverified}
}

var errNotImplemented = errors.New("linkstate: not implemented")

// RuleRows are a rule's link rows.
func RuleRows(ctx context.Context, tx *store.OrgTx, locks store.LinkLocks, next rulespec.Rule) ([]store.RuleLinkRow, error) {
	return nil, errNotImplemented
}

// RecomputeLocked recomputes a board's link rows.
func RecomputeLocked(ctx context.Context, tx *store.OrgTx, locks store.LinkLocks, uid string) error { return nil }

// RecomputeBoard recomputes a board's link rows.
func RecomputeBoard(ctx context.Context, tx *store.OrgTx, uid string) error { return nil }
