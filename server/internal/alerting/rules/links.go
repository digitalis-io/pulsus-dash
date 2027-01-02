package rules

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strconv"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/alertlinks"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/linkstate"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The link routes (#579, ALR-096, ALR-101, T16 §4.17): pin a rule to a board panel or to a new
// panel, read a link's drift, and re-sync a link from its board head. Each write runs in one
// transaction: the rule's row lock, (a new panel: the board's row lock,) then the link locks of
// the head's boards and the target, once, before any board read (#579 §4).

// The new panel of a pin (#579 §4): its id prefix, random characters and attempts, its size, the
// panel limit of a board (internal/spec's maxPanels) and the link limit of a rule.
const (
	newPanelPrefix   = "al-"
	newPanelChars    = "abcdefghijklmnopqrstuvwxyz0123456789"
	newPanelRandLen  = 8
	newPanelAttempts = 5
	newPanelW        = 12
	newPanelH        = 8
	boardPanelsMax   = 200
	pinLinksMax      = 8
)

// langExpression is a query over other refs; defaultScrapeMs is the data interval of a query without one
// (ADR-0092, the planner's prom.DefaultScrapeMs).
const (
	langExpression  = "expression"
	defaultScrapeMs = 15_000
)

// errNoFreePanelID is a new panel whose newPanelAttempts ids were all taken.
var errNoFreePanelID = errors.New("rules: no free panel id")

// linkBoards are the distinct boards of links, the link locks of a rule write (#579 §4).
func linkBoards(links ...[]rulespec.Link) []string {
	var out []string
	for _, ls := range links {
		for _, l := range ls {
			if !slices.Contains(out, l.Board) {
				out = append(out, l.Board)
			}
		}
	}
	return out
}

// lockLinks takes the link locks of the boards of links (once per transaction, #579 §4) and then
// runs the tests' AfterLinkLock hook.
func (s *Service) lockLinks(ctx context.Context, tx *store.OrgTx, links ...[]rulespec.Link) (store.LinkLocks, error) {
	locks, err := tx.LockLinkBoards(ctx, linkBoards(links...))
	if err != nil {
		return store.LinkLocks{}, err
	}
	if s.afterLinkLock != nil {
		s.afterLinkLock()
	}
	return locks, nil
}

// restoreAs is whether writeVersion brings a deleted rule back, and how.
type restoreAs int8

const (
	restoreNone restoreAs = iota
	restorePaused
	restoreLive
)

// writeVersion writes next as version n+1 of the rule after old (n): the version by rc.Actor with
// source ("" is 'ui'), the head, the link rows (their states against the boards of locks, #579),
// one audit event of action with the diff, and a notification at commit. A restore (#682) brings
// the deleted rule back with the version instead of moving its head (RestoreRule: its evaluation epoch
// moved; a rule no longer deleted is core.ErrImportChanged), paused with an open pause span unless live, and the diff tells which. told is what the diff
// tells besides.
func (s *Service) writeVersion(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, id uuid.UUID, uid string, n int64,
	old, next rulespec.Rule, action string, locks store.LinkLocks, source string, restore restoreAs, told ...map[string]any) error {
	canon, err := rulespec.Canonical(next)
	if err != nil {
		return err
	}
	oldCanon, err := rulespec.Canonical(old)
	if err != nil {
		return err
	}
	diff, err := spec.Diff(oldCanon, canon)
	if err != nil {
		return err
	}
	if restore != restoreNone {
		told = append(told, map[string]any{"op": "replace", "path": "/paused", "value": restore == restorePaused})
	}
	if diff, err = spec.PatchWith(diff, told...); err != nil {
		return err
	}
	rows, err := linkstate.RuleRows(ctx, tx, locks, id, next)
	if err != nil {
		return err
	}
	hash := rulespec.ContentHash(canon)
	if err := tx.InsertRuleVersion(ctx, store.NewRuleVersion{RuleID: id, Version: n + 1, SchemaVersion: rulespec.SchemaVersionOf(next),
		Spec: canon, ContentHash: hash[:], Author: rc.Actor, Source: source}); err != nil {
		return err
	}
	if restore != restoreNone {
		ok, err := tx.RestoreRule(ctx, id, n+1, next.Title, next.Kind, restore == restorePaused)
		if err != nil {
			return err
		}
		if !ok {
			return core.ErrImportChanged
		}
		if restore == restorePaused {
			if err := tx.OpenPauseSpan(ctx, id); err != nil {
				return err
			}
		}
	} else if err := tx.MoveRuleHead(ctx, id, n+1, next.Title, next.Kind); err != nil {
		return err
	}
	if err := tx.ReplaceRuleLinks(ctx, id, rows); err != nil {
		return err
	}
	ev, err := s.event(rc, action, uid, diff)
	if err != nil {
		return err
	}
	if _, err := tx.AppendAudit(ctx, ev); err != nil {
		return err
	}
	return tx.NotifyRules(ctx, id)
}

// pinField is a pin's 400 field error rule.pin.<key> at pointer.
func pinField(pointer, key string) error {
	return &rulespec.ValidationError{Fields: []rulespec.FieldError{{Pointer: pointer, MessageKey: "rule.pin." + key}}}
}

// boardAllowed asks permission p on board; a refusal is a *core.ForbiddenError with pointer.
func (s *Service) boardAllowed(ctx context.Context, rc *core.RequestCtx, p core.Permission, board, pointer string) error {
	ok, err := s.authz.BoardAllowed(ctx, rc, p, board)
	if err != nil {
		return authzFailed(err)
	}
	if !ok {
		return &core.ForbiddenError{Permission: p, Board: board, Pointer: pointer}
	}
	return nil
}

// lockedHead is the start of a link write (PinLink's steps 1, 2 and 4, #579 §4): the rule's row
// lock and head, read (else core.ErrNotFound) and write on it; boardChecks (step 3); then its
// ETag (0: core.ErrPreconditionRequired; another: a *core.RuleConflictError) and managed_by.
func (s *Service) lockedHead(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, uid string, ifMatch int64,
	boardChecks func() error) (store.LockedRule, store.RuleHead, rulespec.Rule, error) {
	var none rulespec.Rule
	locked, err := tx.LockRule(ctx, uid)
	if err != nil {
		return locked, store.RuleHead{}, none, err
	}
	head, err := tx.RuleHead(ctx, uid)
	if err != nil {
		return locked, head, none, err
	}
	old, err := rulespec.Decode(head.Spec, head.SchemaVersion)
	if err != nil {
		return locked, head, none, err
	}
	if err := s.checkWrite(ctx, rc, core.RuleAuthzRef{ID: locked.ID, UID: uid, OwnerTeam: old.OwnerTeam}); err != nil {
		return locked, head, none, err
	}
	if err := boardChecks(); err != nil {
		return locked, head, none, err
	}
	if ifMatch == 0 {
		return locked, head, none, core.ErrPreconditionRequired
	}
	if locked.ETag != ifMatch {
		cur, err := readBack(ctx, tx, uid)
		if err != nil {
			return locked, head, none, err
		}
		return locked, head, none, &core.RuleConflictError{Current: cur}
	}
	if locked.ManagedBy != "" {
		return locked, head, none, core.ErrRuleManaged
	}
	return locked, head, old, nil
}

// ruleQueries are a rule's queries as the link hash reads them.
func ruleQueries(r rulespec.Rule) []alertlinks.Query {
	qs := make([]alertlinks.Query, 0, len(r.Queries))
	for _, q := range r.Queries {
		qs = append(qs, alertlinks.Query{Ref: q.Ref, Lang: q.Lang, Text: q.Text})
	}
	return qs
}

// firstDataLang is the language of the first query of qs that is not an expression ("" none).
func firstDataLang(qs []alertlinks.Query) string {
	for _, q := range qs {
		if q.Lang != langExpression {
			return q.Lang
		}
	}
	return ""
}

// checkPinBody checks the pin against the rule's head (#579 §3.6, in order): its target, a ref the
// rule lacks, 8 links already, a link to the same panel already, and a new panel for a condition
// whose closure is one query of a ref other than A.
func checkPinBody(old rulespec.Rule, p core.RulePin) error {
	if err := rulespec.CheckPinTarget(rulespec.Pin{Board: p.Board, Panel: p.Panel, Refs: p.Refs, NewPanel: p.NewPanel}, len(p.Refs) > 0); err != nil {
		return err
	}
	for j, r := range p.Refs {
		if !slices.ContainsFunc(old.Queries, func(q rulespec.Query) bool { return q.Ref == r }) {
			return pinField("/refs/"+strconv.Itoa(j), "ref.unknown")
		}
	}
	if len(old.Links) >= pinLinksMax {
		return pinField("", "links.tooMany")
	}
	if !p.NewPanel && slices.ContainsFunc(old.Links, func(l rulespec.Link) bool { return l.Board == p.Board && l.Panel == p.Panel }) {
		return pinField("/panel", "duplicate")
	}
	if p.NewPanel && old.Condition.Ref != nil {
		// A new panel shows one query as its query, which reads as ref A (alertlinks.PanelQueries),
		// and a panel holds 2 to 4 queries otherwise: a single-query closure of another ref could
		// never be linked in sync, so the pin is refused (#579).
		if c, err := alertlinks.Closure(ruleQueries(old), []string{*old.Condition.Ref}); err == nil && len(c) == 1 && c[0].Ref != "A" {
			return pinField("/newPanel", "newPanel.ref")
		}
	}
	return nil
}

// PinLink pins a live rule to a board (ALR-101, #579 §4) as version n+1 when ifMatch equals its
// ETag, in one transaction. In order: the rule's row lock (a rule the caller cannot read is
// core.ErrNotFound), alert.rule.write on its team, board.read on p.Board (and board.write for a
// new panel), the ETag and managed_by, the pin's own rules, then (a new panel: the board's row
// lock) the link locks and the board's rules. An existing panel is linked with p.Refs; a new panel
// showing the closure of the condition ref is added to the board as its version n+1 (audit
// board.update) and linked with that ref. The rule's queries, team and folder are unchanged: the
// version's diff is /links only, and evaluation keeps its state (T16-030). Audit alert_rule.pin
// and a notification at commit.
func (s *Service) PinLink(ctx context.Context, rc *core.RequestCtx, uid string, ifMatch int64, p core.RulePin) (core.RuleSaveResult, error) {
	var res core.RuleSaveResult
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		locked, head, old, err := s.lockedHead(ctx, rc, tx, uid, ifMatch, func() error {
			if err := s.boardAllowed(ctx, rc, core.PermBoardRead, p.Board, "/board"); err != nil {
				return err
			}
			if p.NewPanel {
				return s.boardAllowed(ctx, rc, core.PermBoardWrite, p.Board, "/board")
			}
			return nil
		})
		if err != nil {
			return err
		}
		if err := checkPinBody(old, p); err != nil {
			return err
		}
		var boardID uuid.UUID
		if p.NewPanel {
			// The board's row lock comes before the link locks (#579 §4).
			boardID, err = tx.LockSharedBoard(ctx, p.Board)
			if errors.Is(err, core.ErrNotFound) {
				return pinField("/board", "board.unknown")
			}
			if err != nil {
				return err
			}
		}
		locks, err := s.lockLinks(ctx, tx, old.Links, []rulespec.Link{{Board: p.Board}})
		if err != nil {
			return err
		}
		lb, err := tx.LinkBoard(ctx, p.Board)
		if err != nil {
			return err
		}
		if lb.Status != store.BoardLive {
			return pinField("/board", "board.unknown")
		}
		b, err := linkstate.View(lb)
		if err != nil {
			return err
		}
		if b.TooNew {
			return fmt.Errorf("rules: pin to board %s: %w", p.Board, spec.ErrSchemaTooNew)
		}
		var link rulespec.Link
		if p.NewPanel {
			link, err = s.addPanel(ctx, rc, tx, uid, old, p.Board, boardID, lb)
		} else {
			link, err = existingPanelLink(b, old, p, lb.Version)
		}
		if err != nil {
			return err
		}
		next := old
		next.Links = append(slices.Clone(old.Links), link)
		if err := s.writeVersion(ctx, rc, tx, locked.ID, uid, head.Version, old, next, "alert_rule.pin", locks, "", restoreNone); err != nil {
			return err
		}
		if p.NewPanel {
			// The board moved: its other links are recomputed against its new head.
			if err := linkstate.RecomputeLocked(ctx, tx, locks, p.Board); err != nil {
				return err
			}
		}
		res.Rule, err = readBack(ctx, tx, uid)
		res.Changed = true
		return err
	})
	if err != nil {
		return core.RuleSaveResult{}, err
	}
	s.logger.InfoContext(ctx, "alert rule pinned", "op", "pin", "rule", uid, "board", p.Board, "panel", p.Panel,
		"new_panel", p.NewPanel, "version", res.Rule.Version, "request_id", rc.RequestID)
	return res, nil
}

// existingPanelLink is the link of a pin to an existing panel of b (#579 §3.6, in order): the
// panel exists, has a data query, its first data language is the rule's, and its closure has
// every ref; the source is the board head and the panel's hash.
func existingPanelLink(b linkstate.Board, old rulespec.Rule, p core.RulePin, version int64) (rulespec.Link, error) {
	panel, ok := b.Panel(p.Panel)
	if !ok {
		return rulespec.Link{}, pinField("/panel", "panel.unknown")
	}
	pq := alertlinks.PanelQueries(panel)
	lang := firstDataLang(pq)
	if lang != "promql" && lang != "logql" {
		return rulespec.Link{}, pinField("/panel", "panel.notData")
	}
	if lang != firstDataLang(ruleQueries(old)) {
		return rulespec.Link{}, pinField("/panel", "lang.mismatch")
	}
	for j, r := range p.Refs {
		if _, err := alertlinks.Closure(pq, []string{r}); err != nil {
			return rulespec.Link{}, pinField("/refs/"+strconv.Itoa(j), "panel.refMissing")
		}
	}
	h, err := alertlinks.QueryHash(pq, p.Refs)
	if err != nil {
		return rulespec.Link{}, fmt.Errorf("rules: panel hash: %w", err)
	}
	return rulespec.Link{Board: p.Board, Panel: p.Panel, Refs: slices.Clone(p.Refs), Origin: false,
		Source: rulespec.LinkSource{BoardVersion: version, QueryHash: h}}, nil
}

// newPanelID is "al-" and 8 random characters of [a-z0-9].
func newPanelID() (string, error) {
	var buf [newPanelRandLen]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("rules: new panel id: %w", err)
	}
	out := []byte(newPanelPrefix)
	for _, c := range buf {
		out = append(out, newPanelChars[int(c)%len(newPanelChars)])
	}
	return string(out), nil
}

// panelIDs are the ids of every panel of b, top-level and in its sections.
func panelIDs(b spec.Board) map[string]bool {
	out := map[string]bool{}
	for _, p := range b.Panels {
		out[p.ID] = true
	}
	for _, sec := range b.Sections {
		for _, p := range sec.Panels {
			out[p.ID] = true
		}
	}
	return out
}

// chartInterval is the data interval of r's query ref as a board panel has it, or nil: an expression has
// none there.
func chartInterval(r rulespec.Rule, ref string) *string {
	i := slices.IndexFunc(r.Queries, func(q rulespec.Query) bool { return q.Ref == ref })
	if i < 0 || r.Queries[i].ScrapeMs == nil || r.Queries[i].Lang == langExpression {
		return nil
	}
	s := spec.StepIntervalText(*r.Queries[i].ScrapeMs)
	return &s
}

// panelInterval is the data interval of p's query ref (ADR-0092): as the panel has it, "" for none, and
// what it is for r, nil at 15 s, which is every query's without one. A variable is read where r binds it,
// and sets nothing without one duration as its value, as on the panel; one that r doesn't bind is unbound.
func panelInterval(p spec.Panel, ref string, r rulespec.Rule) (text string, ms *int64, unbound bool) {
	set := (*string)(nil)
	if p.Query != nil && ref == "A" {
		set = p.Query.DataInterval
	}
	for _, q := range p.Queries {
		if q.Ref == ref {
			set = q.DataInterval
		}
	}
	if set == nil {
		return "", nil, false
	}
	n, name := spec.StepInterval(*set)
	if name != "" {
		values, bound := r.Vars[name]
		if !bound {
			return *set, nil, true
		}
		if len(values) == 1 {
			n, _ = spec.StepInterval(values[0])
		}
	}
	if n <= defaultScrapeMs {
		return *set, nil, false
	}
	return *set, &n, false
}

// addPanel adds the rule's new panel to the board (#579 §4), under its row lock and link lock: a
// line panel titled as the rule, showing the closure of the condition ref (one query as query,
// more as queries) with the queries' data intervals (ADR-0092), 12 × 8 at x 0 below the last panel of the first section (else of the
// top-level panels), with an id new to the board and to its link rows. The board, checked again by
// spec.ParseBoard (a failure is not the caller's: 503), is saved as version n+1 by the caller
// ("pinned alert rule <uid>") with a board.update audit event; the board's ETag is not asked. It
// returns the rule's link to the panel.
func (s *Service) addPanel(ctx context.Context, rc *core.RequestCtx, tx *store.OrgTx, uid string, old rulespec.Rule, board string,
	boardID uuid.UUID, lb store.LinkBoard) (rulespec.Link, error) {
	var none rulespec.Link
	bs, err := spec.DecodeBoardUpTo(lb.Spec, lb.SchemaVersion, spec.BoardSchemaVersion)
	if err != nil {
		return none, err
	}
	taken := panelIDs(bs)
	if len(taken) >= boardPanelsMax {
		return none, pinField("/board", "board.full")
	}
	if old.Condition.Ref == nil {
		return none, errors.New("rules: pin a new panel: the rule's condition has no ref")
	}
	ref := *old.Condition.Ref
	closure, err := alertlinks.Closure(ruleQueries(old), []string{ref})
	if err != nil {
		return none, fmt.Errorf("rules: pin a new panel: %w", err)
	}
	links, err := tx.BoardLinkRows(ctx, board)
	if err != nil {
		return none, err
	}
	for _, l := range links {
		taken[l.PanelID] = true
	}
	id := ""
	for range newPanelAttempts {
		c, err := newPanelID()
		if err != nil {
			return none, err
		}
		if !taken[c] {
			id = c
			break
		}
	}
	if id == "" {
		return none, errNoFreePanelID
	}
	panel := spec.Panel{ID: id, Title: old.Title, Vis: spec.Vis{Kind: "line"}}
	if len(closure) == 1 {
		panel.Query = &spec.Query{Lang: closure[0].Lang, Text: closure[0].Text, DataInterval: chartInterval(old, closure[0].Ref)}
	} else {
		for _, q := range closure {
			panel.Queries = append(panel.Queries, spec.PanelQueryRef{Ref: q.Ref, Lang: q.Lang, Text: q.Text, DataInterval: chartInterval(old, q.Ref)})
		}
	}
	oldCanon, err := spec.Canonical(bs)
	if err != nil {
		return none, err
	}
	container := &bs.Panels
	if len(bs.Sections) > 0 {
		container = &bs.Sections[0].Panels
	}
	y := 0
	for _, p := range *container {
		y = max(y, p.Grid.Y+p.Grid.H)
	}
	panel.Grid = spec.Grid{X: 0, Y: y, W: newPanelW, H: newPanelH}
	*container = append(*container, panel)
	canon, err := spec.Canonical(bs)
	if err != nil {
		return none, err
	}
	if _, err := spec.ParseBoard(canon); err != nil {
		return none, fmt.Errorf("rules: the board with the new panel is invalid: %w", err)
	}
	diff, err := spec.Diff(oldCanon, canon)
	if err != nil {
		return none, err
	}
	// bs has the panel by now.
	before, err := spec.DecodeBoardUpTo(lb.Spec, lb.SchemaVersion, spec.BoardSchemaVersion)
	if err != nil {
		return none, err
	}
	changes, err := spec.Changes(before, bs).Encode()
	if err != nil {
		return none, err
	}
	n := lb.Version + 1
	hash := spec.ContentHash(canon)
	if err := tx.InsertBoardVersion(ctx, store.NewBoardVersion{BoardID: boardID, Version: n, SchemaVersion: spec.BoardSchemaVersion,
		Spec: canon, ContentHash: hash[:], Author: rc.Actor, Message: "pinned alert rule " + uid, Changes: changes}); err != nil {
		return none, err
	}
	if err := tx.MoveBoardHead(ctx, boardID, n, bs.Title, bs.Tags); err != nil {
		return none, err
	}
	evID, err := core.NewID()
	if err != nil {
		return none, fmt.Errorf("rules: new audit id: %w", err)
	}
	if _, err := tx.AppendAudit(ctx, core.AuditEvent{ID: evID, At: s.now(), Actor: rc.Actor, Action: "board.update", ResourceKind: "board",
		ResourceID: board, RequestID: rc.RequestID, Diff: diff, Subject: boardID, Version: n}); err != nil {
		return none, err
	}
	h, err := alertlinks.QueryHash(alertlinks.PanelQueries(panel), []string{ref})
	if err != nil {
		return none, fmt.Errorf("rules: new panel hash: %w", err)
	}
	return rulespec.Link{Board: board, Panel: id, Refs: []string{ref}, Origin: false,
		Source: rulespec.LinkSource{BoardVersion: n, QueryHash: h}}, nil
}

// linkOf is the index of the head's link to (board, panel), or core.ErrNotFound.
func linkOf(r rulespec.Rule, board, panel string) (int, error) {
	at := slices.IndexFunc(r.Links, func(l rulespec.Link) bool { return l.Board == board && l.Panel == panel })
	if at < 0 {
		return 0, core.ErrNotFound
	}
	return at, nil
}

// evaluated is a rule's link evaluated against its board's head.
type evaluated struct {
	board    linkstate.Board
	lb       store.LinkBoard
	res      linkstate.Result
	ruleHash string
}

// evaluateLink evaluates the link l of the rule id against the board head (#579 §3.2).
func evaluateLink(ctx context.Context, tx *store.OrgTx, id uuid.UUID, r rulespec.Rule, l rulespec.Link) (evaluated, error) {
	lb, err := tx.LinkBoard(ctx, l.Board)
	if err != nil {
		return evaluated{}, err
	}
	gone, err := tx.GoneLinks(ctx, id)
	if err != nil {
		return evaluated{}, err
	}
	if lb.Status == store.BoardLive && linkstate.Gone(gone, l) {
		lb = store.LinkBoard{Status: store.BoardDeleted, Version: lb.Version}
	}
	b, err := linkstate.View(lb)
	if err != nil {
		return evaluated{}, err
	}
	rh, err := alertlinks.QueryHash(ruleQueries(r), l.Refs)
	if err != nil {
		return evaluated{}, fmt.Errorf("rules: rule hash: %w", err)
	}
	rb, err := linkstate.HashBytes(rh)
	if err != nil {
		return evaluated{}, err
	}
	sb, err := linkstate.HashBytes(l.Source.QueryHash)
	if err != nil {
		return evaluated{}, err
	}
	return evaluated{board: b, lb: lb, res: linkstate.Evaluate(b, l.Panel, l.Refs, sb, rb), ruleHash: rh}, nil
}

// LinkDrift is the rule's link to (board, panel) evaluated against the board's head (ALR-096,
// #579 §4), read in one READ ONLY snapshot. In order: the rule (a deleted, unknown or unreadable
// one is core.ErrNotFound), the link on its head (else core.ErrNotFound), board.read on board
// (else a *core.ForbiddenError), then the evaluation, and both sides of each ref of the union of
// the rule's and the panel's closures of the link's refs (the panel's side when it has one).
func (s *Service) LinkDrift(ctx context.Context, rc *core.RequestCtx, uid, board, panel string) (core.LinkDrift, error) {
	var out core.LinkDrift
	err := s.db.TxWith(ctx, rc.Org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		ref, err := liveRef(ctx, tx, uid)
		if err != nil {
			return err
		}
		ok, err := s.authz.RuleAllowed(ctx, rc, core.PermRuleRead, ref)
		if err != nil {
			return authzFailed(err)
		}
		if !ok {
			return core.ErrNotFound
		}
		head, err := tx.RuleHead(ctx, uid)
		if err != nil {
			return err
		}
		r, err := rulespec.Decode(head.Spec, head.SchemaVersion)
		if err != nil {
			return err
		}
		at, err := linkOf(r, board, panel)
		if err != nil {
			return err
		}
		if err := s.boardAllowed(ctx, rc, core.PermBoardRead, board, ""); err != nil {
			return err
		}
		l := r.Links[at]
		ev, err := evaluateLink(ctx, tx, ref.ID, r, l)
		if err != nil {
			return err
		}
		out = core.LinkDrift{Status: core.RuleLinkStatus{Board: board, Panel: panel, State: ev.res.State, Drift: ev.res.Drift,
			Reason: ev.res.Reason}, SourceVersion: l.Source.BoardVersion, SourceHash: l.Source.QueryHash, RuleHash: ev.ruleHash,
			ETag: head.ETag}
		if ev.lb.Status == store.BoardLive {
			v, title := ev.lb.Version, ev.lb.Title
			out.BoardVersion, out.Status.BoardTitle = &v, &title
		}
		if ev.res.PanelHash != nil {
			h := "sha256:" + hex.EncodeToString(ev.res.PanelHash)
			out.PanelHash = &h
		}
		out.BoardVars = ev.board.Variables()
		out.Refs, err = driftRefs(r, ev.board, l)
		return err
	})
	if err != nil {
		return core.LinkDrift{}, err
	}
	return out, nil
}

// driftRefs is the union, by ref, of the rule's and the panel's closures of the link's refs (the
// panel's side skipped when there is no panel or its closure fails).
func driftRefs(r rulespec.Rule, b linkstate.Board, l rulespec.Link) ([]core.LinkDriftRef, error) {
	ruleSide, err := alertlinks.Closure(ruleQueries(r), l.Refs)
	if err != nil {
		return nil, fmt.Errorf("rules: rule closure: %w", err)
	}
	var panelSide []alertlinks.Query
	var panel spec.Panel
	var after []rulespec.Query // the rule's queries after a re-sync
	if p, ok := b.Panel(l.Panel); ok {
		if c, err := alertlinks.Closure(alertlinks.PanelQueries(p), l.Refs); err == nil {
			panelSide, panel = c, p
			after, _, _ = resyncedQueries(r, p, c)
		}
	}
	byRef := map[string]*core.LinkDriftRef{}
	var order []string
	add := func(q alertlinks.Query, rule bool) {
		d, ok := byRef[q.Ref]
		if !ok {
			d = &core.LinkDriftRef{Ref: q.Ref}
			byRef[q.Ref] = d
			order = append(order, q.Ref)
		}
		lq := &core.LinkQuery{Lang: q.Lang, Text: q.Text}
		if rule {
			if i := slices.IndexFunc(r.Queries, func(x rulespec.Query) bool { return x.Ref == q.Ref }); i >= 0 {
				lq.ScrapeMs = r.Queries[i].ScrapeMs
			}
			d.Rule = lq
		} else {
			lq.DataInterval, _, _ = panelInterval(panel, q.Ref, r)
			// Named when a re-sync gives the rule's query another than its own.
			i := slices.IndexFunc(after, func(x rulespec.Query) bool { return x.Ref == q.Ref })
			if ms := after[i].ScrapeMs; ms != nil && (i >= len(r.Queries) || r.Queries[i].ScrapeMs == nil || *ms != *r.Queries[i].ScrapeMs) {
				lq.ScrapeMs = ms
			}
			d.Panel = lq
		}
	}
	for _, q := range ruleSide {
		add(q, true)
	}
	for _, q := range panelSide {
		add(q, false)
	}
	slices.Sort(order)
	out := make([]core.LinkDriftRef, 0, len(order))
	for _, ref := range order {
		d := byRef[ref]
		d.Same = d.Rule != nil && d.Panel != nil && d.Rule.Lang == d.Panel.Lang && d.Rule.Text == d.Panel.Text
		out = append(out, *d)
	}
	return out, nil
}

// ResyncLink copies the linked refs' queries from the board head into the rule as version n+1
// when ifMatch equals its ETag (ALR-096, #579 §4), in one transaction. The checks are PinLink's
// with board.read only; then the link on the head (else core.ErrNotFound), the link locks and its
// evaluation: unlinked is core.ErrLinkUnlinked, a board of a newer spec spec.ErrSchemaTooNew, in
// sync unchanged (Changed false, nothing written). Else each query of the panel's closure of the
// link's refs replaces the language and text of the rule's query with its ref (its rate
// and planStepMs kept; its scrapeMs, ADR-0092, raised to the panel query's data interval if the text is
// new and that is longer; a ref the rule lacks is appended with the panel's; an expression's own scrapeMs
// is raised to the largest of its inputs') and the link's source becomes the head
// version and panel hash; vars, varAll, fanOut and filters are kept. A board variable the rule
// does not bind used in a changed query is refused (rule.resync.var.unbound), and so is one that is the
// data interval of such a query without one of its own (rule.resync.interval.unbound), and a
// changed query, or one that a changed expression newly names, that uses a variable bound to an All where that watches other series than the panel shows
// (misusesAll; rule.resync.var.every); then the rule
// passes the spec's validation and the data scope (T16-036). Audit alert_rule.resync and a
// notification at commit, so the evaluator re-plans (T16-031). With expect (#674 §3.1), a drifted
// link whose board head version or panel hash is not expect's is core.ErrLinkPanelChanged under
// the link locks, nothing written: the caller compared another board.
func (s *Service) ResyncLink(ctx context.Context, rc *core.RequestCtx, uid, board, panel string, ifMatch int64, expect *core.ResyncExpect) (core.RuleSaveResult, error) {
	var res core.RuleSaveResult
	err := s.db.Tx(ctx, rc.Org, func(ctx context.Context, tx *store.OrgTx) error {
		locked, head, old, err := s.lockedHead(ctx, rc, tx, uid, ifMatch, func() error {
			return s.boardAllowed(ctx, rc, core.PermBoardRead, board, "")
		})
		if err != nil {
			return err
		}
		at, err := linkOf(old, board, panel)
		if err != nil {
			return err
		}
		locks, err := s.lockLinks(ctx, tx, old.Links)
		if err != nil {
			return err
		}
		ev, err := evaluateLink(ctx, tx, locked.ID, old, old.Links[at])
		if err != nil {
			return err
		}
		switch ev.res.State {
		case core.LinkUnlinked:
			return core.ErrLinkUnlinked
		case core.LinkUnverified:
			return fmt.Errorf("rules: re-sync from board %s: %w", board, spec.ErrSchemaTooNew)
		case core.LinkInSync:
			res.Rule, err = readBack(ctx, tx, uid)
			return err
		}
		if expect != nil && (ev.lb.Version != expect.BoardVersion || "sha256:"+hex.EncodeToString(ev.res.PanelHash) != expect.PanelHash) {
			return core.ErrLinkPanelChanged
		}
		next, err := s.resynced(ctx, rc, old, at, ev)
		if err != nil {
			return err
		}
		if err := s.writeVersion(ctx, rc, tx, locked.ID, uid, head.Version, old, next, "alert_rule.resync", locks, "", restoreNone); err != nil {
			return err
		}
		res.Rule, err = readBack(ctx, tx, uid)
		res.Changed = true
		return err
	})
	if err != nil {
		return core.RuleSaveResult{}, err
	}
	if res.Changed {
		s.logger.InfoContext(ctx, "alert rule re-synced", "op", "resync", "rule", uid, "board", board, "panel", panel,
			"version", res.Rule.Version, "conditional", expect != nil, "request_id", rc.RequestID)
	}
	return res, nil
}

// raisedInterval is what a re-sync makes of the data interval that the expression q has of its own, in the
// rule's queries qs after it (ADR-0092): the largest of its inputs', if that is longer, else nil. The planner
// takes an expression's own first, so one set for the inputs of before would rate a slower one over too short a
// window, and the rule would stay silent.
func raisedInterval(qs []rulespec.Query, q rulespec.Query) *int64 {
	if q.Lang != langExpression || q.ScrapeMs == nil {
		return nil
	}
	if ms := inputsInterval(qs, q); ms > *q.ScrapeMs {
		return &ms
	}
	return nil
}

// inputsInterval is the largest data interval of the inputs that the expression q has among qs.
func inputsInterval(qs []rulespec.Query, q rulespec.Query) int64 {
	q.ScrapeMs = nil
	return rulespec.DataInterval(qs, q)
}

// resyncedQueries are the queries of old with those of closure, panel p's, copied in: the text and language
// of the refs it has, the rest appended. A query whose text is new has the panel's data interval, unless its
// own is longer: else slower data would be rated over too short a window, and the rule would stay silent.
// An expression's own is raised to its inputs', outside closure too if they got slower. brought are the
// indices whose text is new, and those that an expression with a new text names, itself or through others,
// and did not before: the rule starts to depend on them. What an expression now reads faster than before
// (readFaster) takes the panel's interval too. unbound are those of both without a data interval of their
// own where the panel's is a variable that old doesn't bind; one with its own keeps it, which Compare says.
func resyncedQueries(old rulespec.Rule, p spec.Panel, closure []alertlinks.Query) (qs []rulespec.Query, brought, unbound []int) {
	qs = slices.Clone(old.Queries)
	at := func(ref string) int {
		return slices.IndexFunc(qs, func(q rulespec.Query) bool { return q.Ref == ref })
	}
	for _, q := range closure {
		i := at(q.Ref)
		if i < 0 {
			i = len(qs)
			qs = append(qs, rulespec.Query{Ref: q.Ref})
		} else if qs[i].Lang == q.Lang && qs[i].Text == q.Text {
			continue
		}
		qs[i].Lang, qs[i].Text = q.Lang, q.Text
		brought = append(brought, i)
	}
	for _, i := range slices.Clone(brought) {
		before := namedBy(old.Queries, qs[i].Ref)
		for _, ref := range namedBy(qs, qs[i].Ref) {
			if j := at(ref); j >= 0 && !slices.Contains(before, ref) && !slices.Contains(brought, j) {
				brought = append(brought, j)
			}
		}
	}
	slices.Sort(brought)
	lift := func(is []int) {
		for _, i := range is {
			if _, ms, _ := panelInterval(p, qs[i].Ref, old); ms != nil && (qs[i].ScrapeMs == nil || *ms > *qs[i].ScrapeMs) {
				qs[i].ScrapeMs = ms
			}
		}
	}
	lift(brought)
	lift(readFaster(old.Queries, qs))
	for range qs { // an expression may be over another, though a save refuses that
		for i, q := range qs {
			linked := slices.ContainsFunc(closure, func(c alertlinks.Query) bool { return c.Ref == q.Ref })
			if ms := raisedInterval(qs, q); ms != nil && (linked || *ms > inputsInterval(old.Queries, q)) {
				qs[i].ScrapeMs = ms
			}
		}
	}
	for _, i := range append(readFaster(old.Queries, qs), brought...) {
		if _, _, open := panelInterval(p, qs[i].Ref, old); open && qs[i].ScrapeMs == nil && !slices.Contains(unbound, i) {
			unbound = append(unbound, i)
		}
	}
	slices.Sort(unbound)
	return qs, brought, unbound
}

// readFaster are the indices of the queries that an expression of qs reads with a shorter data interval than
// before, since it lost the input whose interval was the longest: they may have relied on that one.
func readFaster(before, qs []rulespec.Query) (out []int) {
	for _, x := range qs {
		i := slices.IndexFunc(before, func(q rulespec.Query) bool { return q.Ref == x.Ref })
		if x.Lang != langExpression || i < 0 || rulespec.DataInterval(qs, x) >= rulespec.DataInterval(before, before[i]) {
			continue
		}
		for _, ref := range namedBy(qs, x.Ref) {
			if j := slices.IndexFunc(qs, func(q rulespec.Query) bool { return q.Ref == ref }); j >= 0 && !slices.Contains(out, j) {
				out = append(out, j)
			}
		}
	}
	return out
}

// namedBy are the refs that the expression ref of qs names, itself or through other expressions; none for a
// data query or a ref that qs lacks.
func namedBy(qs []rulespec.Query, ref string) (out []string) {
	for todo := []string{ref}; len(todo) > 0; todo = todo[1:] {
		i := slices.IndexFunc(qs, func(q rulespec.Query) bool { return q.Ref == todo[0] })
		if i < 0 || qs[i].Lang != langExpression {
			continue
		}
		for _, r := range alertlinks.ReferencedRefs(qs[i].Text) {
			if !slices.Contains(out, r) {
				out, todo = append(out, r), append(todo, r)
			}
		}
	}
	return out
}

// misusesAll reports whether q, on which r depends anew after a re-sync, uses a variable that r binds to an All where
// that watches other series than the panel of b shows: not as the whole value of a =~ matcher, there it is
// only more or fewer of them. Where the board still sends that pattern, panel and rule send the same. An
// expression's own text counts, in the language of the rule's data. The fan-out's variable has a rule of its
// own (T16-034).
func misusesAll(r rulespec.Rule, q rulespec.Query, b linkstate.Board) bool {
	if q.Lang == langExpression {
		q.Lang = firstDataLang(ruleQueries(r))
	}
	for name, pattern := range r.VarAll {
		if b.Sends(name, pattern) || (r.FanOut != nil && r.FanOut.Variable == name) {
			continue
		}
		if slices.ContainsFunc(rulespec.VarUses(q, name), func(u vars.Use) bool { return !u.EveryValue() }) {
			return true
		}
	}
	return false
}

// resyncedRule is old with its link at re-synced from the evaluated board (ResyncLink's steps 2 to 3c), and
// what refuses it, in the order that the answer has. The client's resyncedSpec and resyncRefusals do the
// same: wire/fixtures/json/alert-resync.json holds both to it.
func resyncedRule(old rulespec.Rule, at int, ev evaluated) (next rulespec.Rule, refused []rulespec.FieldError, err error) {
	l := old.Links[at]
	p, ok := ev.board.Panel(l.Panel)
	if !ok {
		return rulespec.Rule{}, nil, core.ErrLinkUnlinked
	}
	closure, err := alertlinks.Closure(alertlinks.PanelQueries(p), l.Refs)
	if err != nil {
		return rulespec.Rule{}, nil, core.ErrLinkUnlinked
	}
	next = old
	next.Links = slices.Clone(old.Links)
	next.Links[at].Source = rulespec.LinkSource{BoardVersion: ev.lb.Version, QueryHash: "sha256:" + hex.EncodeToString(ev.res.PanelHash)}
	var brought, open []int
	next.Queries, brought, open = resyncedQueries(old, p, closure)
	refuse := func(i int, member, key string) {
		refused = append(refused, rulespec.FieldError{Pointer: "/queries/" + strconv.Itoa(i) + "/" + member, MessageKey: key})
	}
	for _, i := range open {
		refuse(i, "scrapeMs", "rule.resync.interval.unbound")
	}
	for _, i := range brought {
		if slices.ContainsFunc(ev.board.Variables(), func(v core.LinkBoardVar) bool {
			_, bound := next.Vars[v.Name]
			return !bound && len(rulespec.VarUses(next.Queries[i], v.Name)) > 0
		}) {
			refuse(i, "text", "rule.resync.var.unbound")
		}
	}
	for _, i := range brought {
		if misusesAll(next, next.Queries[i], ev.board) {
			refuse(i, "text", "rule.resync.var.every")
		}
	}
	return next, refused, nil
}

// resynced is resyncedRule's rule, checked as a save is (ResyncLink's steps 3 and 4).
func (s *Service) resynced(ctx context.Context, rc *core.RequestCtx, old rulespec.Rule, at int, ev evaluated) (rulespec.Rule, error) {
	next, refused, err := resyncedRule(old, at, ev)
	if err != nil {
		return rulespec.Rule{}, err
	}
	if len(refused) > 0 {
		return rulespec.Rule{}, &rulespec.ValidationError{Fields: refused}
	}
	canon, err := rulespec.Canonical(next)
	if err != nil {
		return rulespec.Rule{}, err
	}
	if _, err := rulespec.Parse(canon); err != nil {
		return rulespec.Rule{}, err
	}
	tenant := ""
	if next.Tenant != nil {
		tenant = *next.Tenant
	}
	if err := s.scope.Cover(ctx, rc, tenant, next.Queries); err != nil {
		return rulespec.Rule{}, err
	}
	return next, nil
}
