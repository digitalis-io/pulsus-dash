// Package linkstate computes the state of the links between alert rules and board panels (#579,
// T16 Table 4.17a, T16-032, ADR-0069): Evaluate, a pure function of a board head and a link's
// hashes; the writers that keep the stored rows current in the transaction of every rule write
// (RuleRows) and board save, delete and create (RecomputeBoard); and the sweeper that fixes the
// rows whose checked head is not their board's committed head (rows of the previous release, and
// boards it saved).
package linkstate

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The drift sides and unlinked reasons of Table 4.17a.
const (
	DriftPanel = "panel"
	DriftRule  = "rule"
	DriftBoth  = "both"

	ReasonBoardMissing = "boardMissing"
	ReasonBoardDeleted = "boardDeleted"
	ReasonPanelRemoved = "panelRemoved"
	ReasonRefRemoved   = "refRemoved"
)

// Board is a board head as the link states read it: its status and head version, TooNew when its
// spec is of a newer schema than this build reads (its links stay unverified), and its panels by
// id, top-level and in every section, collapsed or not.
type Board struct {
	Status  store.BoardStatus
	Version int64
	TooNew  bool
	panels  map[string]spec.Panel
	vars    []core.LinkBoardVar
}

// View decodes a link board: a live board's spec at its schema version (spec.ErrSchemaTooNew sets
// TooNew); a deleted or missing board has no panels.
func View(lb store.LinkBoard) (Board, error) {
	b := Board{Status: lb.Status, Version: lb.Version}
	if lb.Status != store.BoardLive {
		return b, nil
	}
	sp, err := spec.DecodeBoardUpTo(lb.Spec, lb.SchemaVersion, spec.BoardSchemaVersion)
	switch {
	case errors.Is(err, spec.ErrSchemaTooNew):
		b.TooNew = true
		return b, nil
	case err != nil:
		return Board{}, fmt.Errorf("linkstate: board spec: %w", err)
	}
	return viewOf(lb.Version, sp), nil
}

// viewOf is a live board with a spec, stored or not.
func viewOf(version int64, sp spec.Board) Board {
	b := Board{Status: store.BoardLive, Version: version}
	b.panels = make(map[string]spec.Panel, len(sp.Panels))
	for _, p := range sp.Panels {
		b.panels[p.ID] = p
	}
	for _, s := range sp.Sections {
		for _, p := range s.Panels {
			b.panels[p.ID] = p
		}
	}
	for _, v := range sp.Variables {
		x := core.LinkBoardVar{Name: v.Name, Typed: v.Kind == "text" && v.Pattern != nil && *v.Pattern}
		if v.IncludeAll != nil && *v.IncludeAll && v.AllMode == nil {
			all := defaultAll
			if v.AllValue != nil {
				all = *v.AllValue
			}
			x.All = &all
		}
		b.vars = append(b.vars, x)
	}
	return b
}

// Effect is a link of a live rule whose state a board that isn't saved would change for the worse. PanelTitle is the title of the panel on the live board.
type Effect struct {
	store.RuleLink
	PanelTitle string
	After      Result
}

// Preview is what saving next as the board uid would do to the rules linked to it: the links that would become unlinked or drifted and aren't that now. It
// writes nothing and takes no lock. A board that is in a Personal area, deleted or of a newer schema has none.
func Preview(ctx context.Context, tx *store.OrgTx, uid string, next spec.Board) ([]Effect, error) {
	lb, err := tx.LinkBoard(ctx, uid)
	if err != nil || lb.Status != store.BoardLive {
		return nil, err
	}
	links, err := tx.BoardRuleLinks(ctx, uid)
	if err != nil || len(links) == 0 {
		return nil, err
	}
	now, err := View(lb)
	if err != nil || now.TooNew {
		return nil, err
	}
	then := viewOf(lb.Version+1, next)
	var out []Effect
	for _, l := range links {
		before := Evaluate(now.For(l.Gone), l.PanelID, l.Refs, l.SourceHash, l.RuleHash)
		after := Evaluate(then.For(l.Gone), l.PanelID, l.Refs, l.SourceHash, l.RuleHash)
		if after.State == before.State || after.State != core.LinkUnlinked && after.State != core.LinkDrifted {
			continue
		}
		e := Effect{RuleLink: l, After: after}
		if p, ok := now.Panel(l.PanelID); ok {
			e.PanelTitle = p.Title
		}
		out = append(out, e)
	}
	return out, nil
}

// For is the board as a link sees it that may be gone: the uid's board is live, but the link was made for a deleted one
// that had the uid before it.
func (b Board) For(gone bool) Board {
	if gone && b.Status == store.BoardLive {
		return Board{Status: store.BoardDeleted, Version: b.Version}
	}
	return b
}

// Panel returns the panel id of a live board.
func (b Board) Panel(id string) (spec.Panel, bool) {
	p, ok := b.panels[id]
	return p, ok
}

// Variables are a live board's variables, with the pattern that the All of each sends.
func (b Board) Variables() []core.LinkBoardVar { return b.vars }

// The All of a variable without a pattern of its own, and that of a listed All as a rule stores it (ALR-098):
// each is every value of a label.
const (
	defaultAll = ".*"
	everyValue = ".+"
)

// Sends reports whether a live board's variable name can still send pattern, which a rule has for it: its All
// is that pattern, or it is a pattern that people type, of which the rule has one. Every value is an All.
func (b Board) Sends(name, pattern string) bool {
	for _, v := range b.vars {
		if v.Name == name {
			return (v.All != nil && *v.All == pattern) || (v.Typed && pattern != defaultAll && pattern != everyValue)
		}
	}
	return false
}

// Result is a link's state (Table 4.17a): Drift for drifted, Reason for unlinked, and PanelHash,
// the raw SHA-256 of the panel side, for inSync and drifted.
type Result struct {
	State         core.LinkState
	Drift, Reason string
	PanelHash     []byte
}

// Evaluate is the state of the link of a rule (its refs, source and rule hashes, raw) to panel on
// b. The first match wins: a missing board, a deleted board, a board of a newer spec
// (unverified), no panel with the id, a linked ref the panel's closure lacks (a widget too), then
// the comparison of the panel hash p, the source hash s and the rule hash r: p = s = r in sync;
// p ≠ s, r = s drifted panel; p = s, r ≠ s drifted rule; else drifted both.
func Evaluate(b Board, panel string, refs []string, sourceHash, ruleHash []byte) Result {
	switch {
	case b.Status == store.BoardMissing:
		return Result{State: core.LinkUnlinked, Reason: ReasonBoardMissing}
	case b.Status == store.BoardDeleted:
		return Result{State: core.LinkUnlinked, Reason: ReasonBoardDeleted}
	case b.TooNew:
		return Result{State: core.LinkUnverified}
	}
	p, ok := b.panels[panel]
	if !ok {
		return Result{State: core.LinkUnlinked, Reason: ReasonPanelRemoved}
	}
	ph, err := hashBytes(alertlinks.QueryHash(alertlinks.PanelQueries(p), refs))
	if err != nil {
		// Closure's only error is a ref the panel lacks (*MissingRefError).
		return Result{State: core.LinkUnlinked, Reason: ReasonRefRemoved}
	}
	panelSame, ruleSame := string(ph) == string(sourceHash), string(ruleHash) == string(sourceHash)
	switch {
	case panelSame && ruleSame:
		return Result{State: core.LinkInSync, PanelHash: ph}
	case ruleSame:
		return Result{State: core.LinkDrifted, Drift: DriftPanel, PanelHash: ph}
	case panelSame:
		return Result{State: core.LinkDrifted, Drift: DriftRule, PanelHash: ph}
	}
	return Result{State: core.LinkDrifted, Drift: DriftBoth, PanelHash: ph}
}

// Checked is the checked head of a result on b: nil while unverified.
func Checked(b Board, r Result) *store.CheckedHead {
	if r.State == core.LinkUnverified {
		return nil
	}
	return &store.CheckedHead{Version: b.Version, Deleted: b.Status == store.BoardDeleted}
}

// hashBytes decodes a "sha256:…" query hash into its 32 raw bytes.
func hashBytes(h string, err error) ([]byte, error) {
	if err != nil {
		return nil, err
	}
	b, err := hex.DecodeString(strings.TrimPrefix(h, "sha256:"))
	if err != nil {
		return nil, fmt.Errorf("linkstate: query hash: %w", err)
	}
	return b, nil
}

// HashBytes decodes a "sha256:…" query hash into its 32 raw bytes.
func HashBytes(h string) ([]byte, error) { return hashBytes(h, nil) }

// errNotLocked is a board read for a link state whose link lock the transaction does not hold:
// a defect of the caller's lock order.
var errNotLocked = errors.New("linkstate: the board's link lock is not held")

// Gone reports whether l is one of the rule's links whose board is gone: the same panel and the same source. A link that
// is made anew, or with another source, is meant for the board that has the uid now.
func Gone(links []store.GoneLink, l rulespec.Link) bool {
	_, gone := goneFor(links, l)
	return gone
}

// goneFor is Gone, with the deleted board that l was made for, uuid.Nil when nobody knows.
func goneFor(links []store.GoneLink, l rulespec.Link) (uuid.UUID, bool) {
	for _, g := range links {
		if g.Board == l.Board && g.Panel == l.Panel && g.SourceVersion == l.Source.BoardVersion {
			sh, err := hashBytes(l.Source.QueryHash, nil)
			if err != nil || string(sh) != string(g.SourceHash) {
				return uuid.Nil, false
			}
			return g.For, true
		}
	}
	return uuid.Nil, false
}

// RuleRows are the link rows of next, the rule's next version (none for nil links): each with the rule-side hash of its
// refs, the source it was made with and its state against its board's head, read once per board.
// It takes no lock: every board of next's links must be in locks (else an error).
func RuleRows(ctx context.Context, tx *store.OrgTx, locks store.LinkLocks, rule uuid.UUID, next rulespec.Rule) ([]store.RuleLinkRow, error) {
	gone, err := tx.GoneLinks(ctx, rule)
	if err != nil {
		return nil, err
	}
	qs := make([]alertlinks.Query, 0, len(next.Queries))
	for _, q := range next.Queries {
		qs = append(qs, alertlinks.Query{Ref: q.Ref, Lang: q.Lang, Text: q.Text})
	}
	views := map[string]Board{}
	rows := make([]store.RuleLinkRow, 0, len(next.Links))
	for _, l := range next.Links {
		if !locks.Has(l.Board) {
			return nil, fmt.Errorf("%w: %s", errNotLocked, l.Board)
		}
		rh, err := hashBytes(alertlinks.QueryHash(qs, l.Refs))
		if err != nil {
			return nil, fmt.Errorf("linkstate: link %s/%s: %w", l.Board, l.Panel, err)
		}
		sh, err := hashBytes(l.Source.QueryHash, nil)
		if err != nil {
			return nil, err
		}
		b, ok := views[l.Board]
		if !ok {
			lb, err := tx.LinkBoard(ctx, l.Board)
			if err != nil {
				return nil, err
			}
			if b, err = View(lb); err != nil {
				return nil, err
			}
			views[l.Board] = b
		}
		made, isGone := goneFor(gone, l)
		res := Evaluate(b.For(isGone), l.Panel, l.Refs, sh, rh)
		rows = append(rows, store.RuleLinkRow{BoardUID: l.Board, PanelID: l.Panel, Refs: l.Refs, Origin: l.Origin,
			SourceBoardVersion: l.Source.BoardVersion, SourceHash: sh, RuleHash: rh, State: res.State, Drift: res.Drift,
			Reason: res.Reason, PanelHash: res.PanelHash, Checked: Checked(b, res), Gone: isGone, GoneFor: made})
	}
	return rows, nil
}

// RecomputeLocked recomputes the state of every link row of the board uid against its committed
// head, whose link lock the transaction holds (in locks, else an error). It writes no audit event
// and sends no notification: no rule changes (T16-030).
func RecomputeLocked(ctx context.Context, tx *store.OrgTx, locks store.LinkLocks, uid string) error {
	_, err := recompute(ctx, tx, locks, uid)
	return err
}

// recompute is RecomputeLocked; it returns how many rows it left unverified.
func recompute(ctx context.Context, tx *store.OrgTx, locks store.LinkLocks, uid string) (int, error) {
	if !locks.Has(uid) {
		return 0, fmt.Errorf("%w: %s", errNotLocked, uid)
	}
	links, err := tx.BoardLinkRows(ctx, uid)
	if err != nil || len(links) == 0 {
		return 0, err
	}
	lb, err := tx.LinkBoard(ctx, uid)
	if err != nil {
		return 0, err
	}
	b, err := View(lb)
	if err != nil {
		return 0, err
	}
	rows := make([]store.LinkStateRow, 0, len(links))
	unverified := 0
	for _, l := range links {
		res := Evaluate(b.For(l.Gone), l.PanelID, l.Refs, l.SourceHash, l.RuleHash)
		if res.State == core.LinkUnverified {
			unverified++
		}
		rows = append(rows, store.LinkStateRow{RuleID: l.RuleID, PanelID: l.PanelID, State: res.State, Drift: res.Drift,
			Reason: res.Reason, PanelHash: res.PanelHash, Checked: Checked(b, res)})
	}
	return unverified, tx.SetLinkStates(ctx, uid, rows)
}

// RecomputeBoard takes the board uid's link lock and recomputes its rows (RecomputeLocked): the
// board save, delete and create run it after their head moved, and the sweeper per stale board.
func RecomputeBoard(ctx context.Context, tx *store.OrgTx, uid string) error {
	_, err := recomputeBoard(ctx, tx, uid)
	return err
}

func recomputeBoard(ctx context.Context, tx *store.OrgTx, uid string) (int, error) {
	locks, err := tx.LockLinkBoards(ctx, []string{uid})
	if err != nil {
		return 0, err
	}
	return recompute(ctx, tx, locks, uid)
}
